import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://learn-mcp-step-04.codewithsuleman.workers.dev";

async function getJson(path: string) {
  const response = await exports.default.fetch(`${ORIGIN}${path}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

describe("OAuth discovery metadata", () => {
  it("names /mcp as the protected resource and Better Auth as its authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const metadata = await getJson(path);
      expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
      expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    }
  });

  it("advertises what Claude and ChatGPT need: CIMD, public clients, PKCE S256 and DCR as a fallback", async () => {
    const metadata = await getJson("/.well-known/oauth-authorization-server/api/auth");
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    // Claude uses CIMD only when both of these are present; otherwise it falls back to DCR.
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.jwks_uri).toBe(`${ORIGIN}/api/auth/jwks`);
  });
});

describe("sign-in pages", () => {
  it("serves the sign-in page with a policy that blocks framing", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/sign-in`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain("Sign in to Stockroom notes");
  });
});
