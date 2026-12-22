import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds and runs the Worker. The Worker itself is described in
// cloudflare.config.ts, which the plugin reads by itself.
export default defineConfig({
  plugins: [cloudflare()],
  // Sign-in only works on the local address in cloudflare.config.ts
  // (BETTER_AUTH_URL), so always use port 8787, and stop with an error if
  // something else is using it.
  server: { port: 8787, strictPort: true },
});
