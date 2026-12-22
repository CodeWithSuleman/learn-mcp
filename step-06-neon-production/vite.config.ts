import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds and runs the Worker. The Worker itself is described in
// cloudflare.config.ts, which the plugin reads by itself.
export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    alias: [
      // Carried over from step 05, where it fixed "ZodLazy is not a
      // constructor" at startup: Wrangler's bundler started Zod too late for
      // the MCP SDK, which imports "zod/v4". The exact match leaves other Zod
      // paths alone.
      { find: /^zod\/v4$/, replacement: "zod" },
    ],
  },
  // Sign-in only works on the address in .dev.vars (BETTER_AUTH_URL), so always
  // use port 8787, and stop with an error if something else is using it.
  server: { port: 8787, strictPort: true },
});
