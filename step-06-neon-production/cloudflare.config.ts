import { bindings, defineConfig } from "cf/config";
// "cf-worker" imports a description of the Worker, not its code, so the
// generated types know what it exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// mode is "development" for `cf dev`, "production" for `cf build` and `cf deploy`.
export default defineConfig(({ mode }) => ({
  worker: {
    name: "learn-mcp-step-06",
    entrypoint,
    // The day this step was created, in UTC. No nodejs_compat flag is needed,
    // because Node.js compatibility is on by default from 2026-08-04.
    compatibilityDate: "2026-12-22",
    observability: { enabled: true },
    env: {
      // Not a secret: the Worker's public origin. Better Auth builds its issuer
      // (/api/auth) and the MCP resource (/mcp) from it. Chosen here, because
      // .dev.vars only fills in secrets and doesn't override a text binding.
      BETTER_AUTH_URL: bindings.text(
        mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-06.codewithsuleman.workers.dev",
      ),

      // A secret: signs auth cookies and tokens. Locally it comes from
      // .dev.vars. In production it was sent with the first deploy (see
      // .dev.vars.example), and later deploys keep it. Don't change it: it
      // encrypts the sign-in keys in D1. Never write its value here.
      BETTER_AUTH_SECRET: bindings.secret(),

      // The business database: Hyperdrive in front of the Neon step-06 branch,
      // signed in as the connector role, with query caching off. Hyperdrive
      // holds the password, so the Worker has no database secret of its own.
      // For `npm run dev` the connection string comes from .env (the Neon
      // step-06-dev branch), never from this file.
      HYPERDRIVE: bindings.hyperdrive({ id: "91dfde98549b412fa5bb324f1904d1a7" }),

      // Step 06's own sign-in database: users, sessions, OAuth clients and
      // companies. Its migrations are in migrations/, the default folder of
      // `cf d1 migrations apply <database-id>` (remote unless you add --local).
      DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        id: "601d8855-de69-4718-804b-6516a2736eec",
      }),
    },
  },
}));
