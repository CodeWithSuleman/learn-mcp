import { bindings, defineConfig } from "cf/config";
// "cf-worker" imports a description of the Worker, not its code, so the
// generated types know what it exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-06",
    entrypoint,
    // The day this step was created, in UTC. No nodejs_compat flag is needed,
    // because Node.js compatibility is on by default from 2026-08-04.
    compatibilityDate: "2026-12-22",
    observability: { enabled: true },
    env: {
      // Not a secret: the Worker's public origin. Better Auth builds its issuer
      // (/api/auth) and the MCP resource (/mcp) from it. .dev.vars sets it to
      // http://localhost:8787 for `npm run dev`.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.codewithsuleman.workers.dev"),

      // Secrets. Locally they come from .dev.vars, in production from
      // `npx cf workers secrets update <NAME>`. Never write a value here.
      // - BETTER_AUTH_SECRET: signs auth cookies and tokens.
      // - DATABASE_URL: the Neon connection string (pooled) for the business
      //   database, until a Hyperdrive binding replaces it later in this step.
      BETTER_AUTH_SECRET: bindings.secret(),
      DATABASE_URL: bindings.secret(),

      // Step 06's own sign-in database: users, sessions, OAuth clients and
      // companies. Its migrations are in migrations/, the default folder of
      // `cf d1 migrations apply <database-id>` (remote unless you add --local).
      // The ID is a placeholder until the database is created.
      DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        id: "00000000-0000-0000-0000-000000000000",
      }),
    },
  },
});
