// Runs once in Node.js before any test, and once after the last one.
//
// It gives the test run its own real Postgres: PGlite (Postgres compiled to
// WebAssembly, so nothing to install) behind a small TCP server that speaks
// the Postgres wire protocol. The Worker under test connects to it with pg,
// exactly as it connects to Neon, so a wrong SQL statement fails here too. A
// mock could not catch that. The database lives in memory and disappears
// when the run ends: no Neon branch, no API key, no cost.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { applyMigrations, MIGRATION_NAME } from "../scripts/migrations.ts";
import { TEST_DB_HOST, TEST_DB_PORT, TEST_DATABASE_URL } from "./db-url.ts";

let db: PGlite | undefined;
let server: PGLiteSocketServer | undefined;

export async function setup() {
  db = await PGlite.create();
  // maxConnections defaults to 1, and a request's new connection can arrive
  // while the previous one is still closing, which the server would refuse
  // ("Connection terminated unexpectedly"). Queries still run one at a time.
  server = new PGLiteSocketServer({ db, host: TEST_DB_HOST, port: TEST_DB_PORT, maxConnections: 10 });
  await server.start();

  // Apply every migration in db/migrations/, with the same runner as
  // `npm run db:migrate`, so the tests always run on the real schema.
  const dir = join(import.meta.dirname, "..", "db", "migrations");
  const files = (await readdir(dir)).filter((f) => MIGRATION_NAME.test(f));
  const migrations = await Promise.all(files.map(async (name) => ({ name, sql: await readFile(join(dir, name), "utf8") })));

  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  client.on("error", (error) => console.error("Test Postgres error:", error.message));
  await client.connect();
  try {
    await applyMigrations(client, migrations);
    // From here on, act as the connector role, like the deployed Worker.
    // PGlite ignores the user name in a connection string and always signs in
    // as its superuser, which skips every permission check and policy. But all
    // its connections share one session, so this SET ROLE holds for the whole
    // run. test/owner.ts switches back for a moment when a test needs it.
    await client.query("SET ROLE stockroom_connector");
  } finally {
    await client.end();
  }
}

export async function teardown() {
  await server?.stop();
  await db?.close();
}
