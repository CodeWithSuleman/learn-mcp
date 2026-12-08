import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev`, so the test sees exactly what we deploy.
// A throwaway secret for tests only (the real one lives in .dev.vars). Set
// here, because the test runner reads required secrets from the environment.
process.env.BETTER_AUTH_SECRET ??= "test-only-secret-not-used-anywhere-else-0123456789";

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
            BETTER_AUTH_URL: "https://learn-mcp-step-04.codewithsuleman.workers.dev",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
