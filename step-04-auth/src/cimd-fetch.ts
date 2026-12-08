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
// - Never follow a redirect: 301, 302, 303, 307 and 308 come back to the plugin,
//   which treats them as a failure. 304 Not Modified also comes back as is, so
//   the plugin can revalidate a cached document with If-None-Match.
// Workers fetch() goes out through Cloudflare's network, which cannot reach
// this Worker's own private network, so DNS rebinding to an internal address
// has nothing to reach. The plugin itself adds the 5-second timeout and the
// 5 KB size limit.
const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".test", ".invalid"];

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:") throw new TypeError("client metadata must be fetched over HTTPS");
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("client metadata can only be fetched with GET or HEAD");
  }
  if (url.username || url.password) throw new TypeError("client metadata URL must not contain credentials");

  // classifyHost knows every special-use address range and name (RFC 6890 and
  // RFC 6761), including cloud metadata names such as metadata.google.internal.
  const host = url.hostname.toLowerCase();
  const isPrivateName = !host.includes(".") || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (classifyHost(host).kind !== "public" || isPrivateName) {
    throw new TypeError("client metadata host must be a public address or name");
  }

  return fetch(request, { redirect: "manual" });
};
