import { env } from "cloudflare:workers";
import { Client } from "pg";
import { logFailure } from "./log";

// The business database: Neon Postgres, reached with node-postgres (pg).
//
// One Client per request, closed when the request is done. A Worker may not
// keep anything in memory between requests (the next one may run in another
// copy), so there is no pool here. Hyperdrive is the pool: it keeps open
// connections to Neon and lends one to each transaction, so this short
// connection only goes as far as Hyperdrive. It signs in to Neon as the
// connector role, which can't change the schema.
//
// Hyperdrive hands the same connection to the next request, perhaps another
// company's. So any setting must be made inside a transaction, for that
// transaction only: set_config(name, value, true).

// How long one SQL statement may run before Postgres cancels it, and how long
// we wait to connect. Tools must answer quickly, and a stuck query must not
// hold a request open.
const STATEMENT_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 5_000;

// A database failure a tool can turn into a clear, recoverable message. The
// cause goes to the log without any row data (src/log.ts), never to the model.
export class DatabaseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseError";
  }
}

// The connection failed while saving, so we can't know if the write was kept.
export class UnknownOutcomeError extends DatabaseError {}

// Opens a connection, runs fn with it, and always closes it again.
//
// The error listener matters: if Neon drops the connection (an idle
// timeout, a restart), pg emits an "error" event on the Client. An
// EventEmitter "error" with no listener throws, which would crash the
// request as an unhandled error. With the listener we log it instead, and
// the query that was running fails normally, so the tool can answer.
export async function withDatabase<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // Once we close the connection ourselves, a "socket closed" event is
  // expected (Hyperdrive's end hangs up first), so it isn't logged as an error.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) logFailure("Postgres connection error", error);
  });

  try {
    await client.connect();
  } catch (error) {
    logFailure("Could not connect to Postgres", error);
    throw new DatabaseError("Could not connect to the database", { cause: error });
  }

  try {
    return await fn(client);
  } finally {
    // Close even when fn failed, so no connection is left open.
    closing = true;
    await client.end().catch((error: unknown) => logFailure("Closing the Postgres connection failed", error));
  }
}

// How each kind of transaction starts.
const BEGIN = {
  // For read-only tools. READ ONLY: Postgres refuses any write, so even a
  // mistake in our own SQL can't change data. REPEATABLE READ: every query in
  // the tool sees the same moment, so a total and its rows agree even if an
  // order is added between the two queries.
  read: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  // For tools that write. READ COMMITTED on purpose: each statement sees what
  // was saved before it began. create_order waits for its lock and must then
  // see the order the previous caller just saved, to pick the next number.
  write: "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE",
};

// Runs fn in one transaction: everything it does is saved together when it
// returns, and nothing is saved if it throws.
//
// Tools don't call this. They call forTenant (src/tenant.ts), which also sets
// the company. Without a company, the business tables look empty.
export async function inTransaction<T>(mode: keyof typeof BEGIN, fn: (client: Client) => Promise<T>): Promise<T> {
  return withDatabase(async (client) => {
    await client.query(BEGIN[mode]);
    try {
      // For this transaction only (true), so the shared connection is not changed.
      await client.query("SELECT set_config('statement_timeout', $1, true)", [String(STATEMENT_TIMEOUT_MS)]);
      const result = await fn(client);
      await client.query("COMMIT").catch((error: unknown) => {
        throw new UnknownOutcomeError("The commit failed", { cause: error });
      });
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((rollbackError: unknown) => logFailure("Rollback failed", rollbackError));
      throw error;
    }
  });
}
