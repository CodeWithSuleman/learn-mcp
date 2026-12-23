// npm run db:migrate                     applies db/migrations/ to the step-06-dev branch
// npm run db:migrate -- --target step-06 applies them to the step-06 branch
//
// Runs in Node.js on your computer, never in the Worker. It reads the Neon
// connection strings from .dev.vars (git-ignored):
// - MIGRATE_URL_DEV:    the step-06-dev branch, direct (unpooled) connection string
// - MIGRATE_URL_STEP06: the step-06 branch, direct connection string
// Direct, because the runner holds a session lock while it works, and a
// pooled connection may hand each statement to a different session.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { applyMigrations, MIGRATION_NAME, type Migration } from "./migrations.ts";

const TARGETS: Record<string, string> = {
  dev: "MIGRATE_URL_DEV",
  "step-06": "MIGRATE_URL_STEP06",
};

const args = process.argv.slice(2);
const targetIndex = args.indexOf("--target");
const target = targetIndex === -1 ? "dev" : (args[targetIndex + 1] ?? "");
const variable = TARGETS[target];
if (!variable) {
  console.error(`Unknown target "${target}". Use one of: ${Object.keys(TARGETS).join(", ")}.`);
  process.exit(1);
}

try {
  process.loadEnvFile(".dev.vars");
} catch {
  console.error("No .dev.vars file found. Copy .dev.vars.example to .dev.vars and fill it in.");
  process.exit(1);
}
const connectionString = process.env[variable];
if (!connectionString) {
  console.error(`${variable} is not set in .dev.vars. Paste the ${target} branch's direct connection string there.`);
  process.exit(1);
}
if (connectionString.includes("-pooler.")) {
  console.error(`${variable} is a pooled connection string. Migrations need the direct one (no "-pooler" in the host).`);
  process.exit(1);
}

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = (await readdir(dir)).filter((f) => MIGRATION_NAME.test(f));
const migrations: Migration[] = await Promise.all(
  files.map(async (name) => ({ name, sql: await readFile(join(dir, name), "utf8") })),
);

const client = new pg.Client({ connectionString });
// Logged, not thrown: a dropped connection then fails the running query
// with a normal error instead of crashing the process.
client.on("error", (error) => console.error("Postgres connection error:", error.message));

// Only the host is printed, never the password in the connection string.
console.log(`Migrating the ${target} branch (${new URL(connectionString).host}), ${migrations.length} file(s) in db/migrations/.`);
try {
  await client.connect();
  const { applied, skipped } = await applyMigrations(client, migrations);
  for (const name of skipped) console.log(`  already ran  ${name}`);
  for (const name of applied) console.log(`  applied      ${name}`);
  console.log(applied.length === 0 ? "Nothing new to apply." : `Applied ${applied.length} migration(s).`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
