import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MCP_URL, ORIGIN, signUp } from "./auth";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function register(redirectUris: string[]) {
  return exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: redirectUris, token_endpoint_auth_method: "none" }),
  });
}

function authorize(clientId: string, redirectUri: string, cookie: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid",
    state: "xyz",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    resource: MCP_URL,
    ...extra,
  });
  return exports.default.fetch(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, {
    headers: { Cookie: cookie },
    redirect: "manual",
  });
}

describe("redirect URIs", () => {
  for (const uri of ["http://evil.example/callback", "https://claude.ai/callback#frag", "javascript:alert(1)"]) {
    it(`refuses to register ${uri}`, async () => {
      expect((await register([uri])).status).toBe(400);
    });
  }

  it("only sends the code back to a redirect URI the client registered, exactly", async () => {
    const { cookie } = await signUp("redirects@example.com");
    const { client_id } = (await (await register([CALLBACK])).json()) as { client_id: string };

    // The registered URI goes ahead to the consent page.
    const ok = await authorize(client_id, CALLBACK, cookie);
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get("Location")!, ORIGIN).pathname).toBe("/consent");

    // Anything else is refused, and the browser goes to our own error page,
    // never to the unregistered address.
    for (const other of [`${CALLBACK}/extra`, `${CALLBACK}?x=1`, "https://evil.example/api/mcp/auth_callback"]) {
      const response = await authorize(client_id, other, cookie);
      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("Location")!);
      expect(location.origin + location.pathname).toBe(`${ORIGIN}/api/auth/error`);
      expect(location.searchParams.get("error")).toBe("invalid_redirect");
    }
  });

  it("requires PKCE with S256", async () => {
    const { cookie } = await signUp("pkce@example.com");
    const { client_id } = (await (await register([CALLBACK])).json()) as { client_id: string };
    const errorOf = (response: Response) => new URL(response.headers.get("Location")!).searchParams.get("error_description");

    const plain = await authorize(client_id, CALLBACK, cookie, { code_challenge_method: "plain", code_challenge: "a".repeat(43) });
    expect(errorOf(plain)).toContain("S256");

    const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "openid", state: "s", resource: MCP_URL });
    const none = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, { headers: { Cookie: cookie }, redirect: "manual" });
    expect(errorOf(none)).toContain("pkce is required");
  });
});
