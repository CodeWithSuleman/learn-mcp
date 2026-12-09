import { classifyHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// The network transport Better Auth's cimd() plugin uses to fetch a client's
// Client ID Metadata Document (for example https://chatgpt.com/oauth/client.json)
// and any jwks_uri that document names.
//
// Better Auth ships only a Node.js transport (@better-auth/cimd/node), which
// resolves DNS itself and pins the connection to a checked public address.
// A Worker has no DNS API and cannot pin a connection, so this transport does
// what a Worker can:
// - HTTPS only, and only GET or HEAD.
// - Refuse IP-literal hosts that are not public, and names that only exist on
//   private networks (localhost, *.local, *.internal and so on).
// - Never follow a redirect. fetch() runs with redirect: "manual", and any
//   redirect it gets back (301, 302, 303, 307 or 308) is refused right here, so
//   the document must be served directly at its client_id URL. Better Auth's
//   plugin would also reject it, but we don't rely on that.
// - Let 304 Not Modified through as is. The plugin revalidates a cached
//   document with If-None-Match (and If-Modified-Since), and a 304 means
//   "your copy is still good".
// The plugin itself adds the 5-second timeout and the 5 KB size limit.
//
// What this can't do: check the address a name resolves to. A public-looking
// name could point at a private address (DNS rebinding). Here that matters
// less than on a normal server, because Workers fetch() goes out through
// Cloudflare's network, not from a machine inside a private network, and this
// Worker has no private network of its own. We rely on that and haven't tested
// it. A stronger fix would send these fetches through an egress proxy that
// resolves and checks the address (deferred, see NOTES.md).
const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".test", ".invalid"];

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:") throw new TypeError("client metadata must be fetched over HTTPS");
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("client metadata can only be fetched with GET or HEAD");
  }
  if (url.username || url.password) throw new TypeError("client metadata URL must not contain credentials");

  // classifyHost knows every special-use IP range (RFC 6890), localhost, and
  // cloud metadata names such as metadata.google.internal. Other private-only
  // names (RFC 6761 and friends) are caught by PRIVATE_NAME_SUFFIXES.
  const host = url.hostname.toLowerCase();
  const isPrivateName = !host.includes(".") || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (classifyHost(host).kind !== "public" || isPrivateName) {
    throw new TypeError("client metadata host must be a public address or name");
  }

  const response = await fetch(request, { redirect: "manual" });
  if (isRedirect(response.status)) {
    await response.body?.cancel();
    throw new TypeError(
      `client metadata must be served directly, but ${url.origin} answered with a redirect (HTTP ${response.status})`,
    );
  }
  return response;
};

// Every 3xx except 304 Not Modified, which is a cache answer, not a redirect.
function isRedirect(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}
