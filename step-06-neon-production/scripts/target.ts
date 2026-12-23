// Which Neon branch a database script works on, and how it connects.
//
//   npm run <script>                      the step-06-dev branch
//   npm run <script> -- --target step-06  the step-06 branch (production)
//
// The connection strings are the OWNER role's, from .dev.vars (git-ignored).
// They must be direct ones: a pooled connection may hand each statement to a
// different session, and the migration runner holds a session lock.
import pg from "pg";

const VARIABLES: Record<string, string> = { dev: "MIGRATE_URL_DEV", "step-06": "MIGRATE_URL_STEP06" };

export function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// The value after a flag, such as --target step-06.
export function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : (process.argv[i + 1] ?? "");
}

export function readTarget() {
  const target = flag("--target") ?? "dev";
  const variable = VARIABLES[target];
  if (!variable) stop(`Unknown target "${target}". Use one of: ${Object.keys(VARIABLES).join(", ")}.`);
  try {
    process.loadEnvFile(".dev.vars");
  } catch {
    stop("No .dev.vars file found. Copy .dev.vars.example to .dev.vars and fill it in.");
  }
  const ownerUrl = process.env[variable];
  if (!ownerUrl) stop(`${variable} is not set in .dev.vars. Paste the ${target} branch's direct connection string there.`);
  if (ownerUrl.includes("-pooler.")) stop(`${variable} is a pooled connection string. Use the direct one (no "-pooler" in the host).`);
  // Only the host may be printed, never the password in the connection string.
  return { target, ownerUrl, host: new URL(ownerUrl).hostname };
}

// Connects, runs fn and always closes the connection.
export async function withClient<T>(connectionString: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  // Logged, not thrown: a dropped connection then fails the running query
  // with a normal error instead of crashing the process.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Prints the message, and makes npm report a failure.
export function reportFailure(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
