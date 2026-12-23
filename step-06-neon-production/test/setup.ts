import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { TEST_DATABASE_URL } from "./db-url.ts";

// Safety catch: the tests must only ever reach the test run's own Postgres
// (PGlite), never a Neon branch whose URL sits in .env. Stop before any test
// runs if the Worker was given another database.
// Hyperdrive's local binding hides the real host, so compare the sign-in
// details: only the test database uses postgres for all three.
const expected = new URL(TEST_DATABASE_URL);
const { user, password, database } = env.HYPERDRIVE;
if (user !== expected.username || password !== expected.password || `/${database}` !== expected.pathname) {
  throw new Error("The tests were given a database other than the test run's own PGlite. Check vitest.config.ts.");
}

// Creates Better Auth's tables in this test run's local D1 before any test.
// applyD1Migrations skips migrations that were already applied.
await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
