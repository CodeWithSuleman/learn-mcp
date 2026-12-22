import { env } from "cloudflare:workers";
import { Client } from "pg";

// The business database: Neon Postgres, reached with node-postgres (pg).
//
// One Client per request, closed when the request is done. A Worker may not
// keep anything in memory between requests (the next one may run in another
// copy), so there is no pool here. Neon's pooled connection string puts a
// pooler (PgBouncer) in front of Postgres, which makes these short
// connections cheap. Step 06 swaps DATABASE_URL for Hyperdrive, which keeps
// warm connections for us; the code below stays the same.

// How long one SQL statement may run before Postgres cancels it, and how long
// we wait to connect. Tools must answer quickly, and a stuck query must not
// hold a request open.
const STATEMENT_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 5_000;

// A database failure a tool can turn into a clear, recoverable message. The
// details (which may name hosts or SQL) go to the log, never to the model.
export class DatabaseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseError";
  }
}

// Opens a connection, runs fn with it, and always closes it again.
//
// The error listener matters: if Neon drops the connection (an idle
// timeout, a restart), pg emits an "error" event on the Client. An
// EventEmitter "error" with no listener throws, which would crash the
// request as an unhandled error. With the listener we log it instead, and
// the query that was running fails normally, so the tool can answer.
export async function withDatabase<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  client.on("error", (error) => {
    console.error("Postgres connection error", error);
  });

  try {
    await client.connect();
  } catch (error) {
    console.error("Could not connect to Postgres", error);
    throw new DatabaseError("Could not connect to the database", { cause: error });
  }

  try {
    return await fn(client);
  } finally {
    // Close even when fn failed, so no connection is left open on Neon.
    await client.end().catch((error: unknown) => console.error("Closing the Postgres connection failed", error));
  }
}

// For read-only tools: runs fn inside a READ ONLY transaction, so even a
// mistake in our own SQL can't change data. Postgres refuses any write in
// it. (Step 05's Worker still connects as the owner role; step 06 adds a
// limited role, and row-level security, as the real walls.)
export async function withReadOnlyTransaction<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return withDatabase(async (client) => {
    await client.query("BEGIN READ ONLY");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((rollbackError: unknown) => console.error("Rollback failed", rollbackError));
      throw error;
    }
  });
}
