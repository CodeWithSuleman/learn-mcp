// Used only by `npm run auth:generate`, never by the Worker.
//
// The Better Auth CLI writes the SQL for every table our plugins need by
// comparing the config with a database. It runs in Node.js and can't reach
// D1, so we give it the same config with an empty in-memory SQLite database
// (Node's built-in node:sqlite). The SQL it writes is then applied to D1 with
// `wrangler d1 migrations apply`.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "../src/auth";

export const auth = betterAuth(buildAuthOptions(new DatabaseSync(":memory:")));
