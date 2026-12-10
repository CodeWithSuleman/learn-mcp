import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./test/db-url.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev`, so the test sees exactly what we deploy.
// Throwaway secrets for tests only (the real ones live in .dev.vars). Set
// here, because the test runner reads required secrets from the environment.
process.env.BETTER_AUTH_SECRET ??= "test-only-secret-not-used-anywhere-else-0123456789";
// Always the test run's own PGlite, never a Neon URL from your shell or .dev.vars.
process.env.DATABASE_URL = TEST_DATABASE_URL;

export default defineConfig(async () => {
  // The auth migrations, applied to the test's own local D1 in test/setup.ts.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests always use the deployed origin, even when your .dev.vars
            // sets http://localhost:8787 for `npm run dev`.
            BETTER_AUTH_URL: "https://learn-mcp-step-05.codewithsuleman.workers.dev",
            DATABASE_URL: TEST_DATABASE_URL,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // Starts the test run's own Postgres (PGlite) and applies db/migrations/.
      globalSetup: ["./test/global-setup.ts"],
      // One test file at a time. PGlite is a single Postgres session shared
      // by every connection, so one file's BEGIN or ROLLBACK would land in
      // another file's work. Neon gives each connection its own session.
      fileParallelism: false,
    },
  };
});
