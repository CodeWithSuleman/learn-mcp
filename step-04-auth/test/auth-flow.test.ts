import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://learn-mcp-step-04.codewithsuleman.workers.dev";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

function fetchWorker(path: string, init: RequestInit = {}) {
  return exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });
}

function base64Url(bytes: ArrayBuffer | Uint8Array) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// The signed query the consent page sends back, built like src/pages.ts does.
function signedQuery(url: URL) {
  const signed = new Set(url.searchParams.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (key === "sig" || key === "ba_param" || signed.has(key)) out.append(key, value);
  }
  return out.toString();
}

describe("OAuth sign-in flow", () => {
  it("signs up, creates a personal company with the user as admin, and issues a token for /mcp with that company", async () => {
    // 1. Sign up with email and password.
    const signUp = await fetchWorker("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name: "Ayesha", email: "ayesha@example.com", password: "correct horse battery" }),
    });
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const { user } = (await signUp.json()) as { user: { id: string } };

    // 2. The first sign-up made a personal company with the user as admin.
    const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ?")
      .bind(user.id)
      .first<{ organizationId: string; role: string }>();
    expect(member?.role).toBe("admin");

    // 3. A client registers itself with DCR (the fallback), as a public client.
    const register = await fetchWorker("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
    });
    expect(register.status).toBe(201);
    const { client_id } = (await register.json()) as { client_id: string };

    // 4. The client starts the authorization request with PKCE.
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT_URI,
      scope: "openid offline_access",
      state: "xyz",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    }).toString();
    const toConsent = await fetchWorker(authorize.pathname + authorize.search, { headers: { Cookie: cookie } });
    expect(toConsent.status).toBe(302);
    const consentUrl = new URL(toConsent.headers.get("Location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");

    // 5. The user clicks Allow on the consent page.
    const consent = await fetchWorker("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({ accept: true, oauth_query: signedQuery(consentUrl) }),
    });
    expect(consent.status).toBe(200);
    const { url } = (await consent.json()) as { url: string };
    const code = new URL(url).searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 6. The client swaps the code for tokens.
    const token = await fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    expect(token.status).toBe(200);
    const tokens = (await token.json()) as { access_token: string; refresh_token?: string };
    expect(tokens.refresh_token).toBeTruthy();

    // 7. The access token is a JWT for /mcp that names the user and the company.
    const payload = JSON.parse(atob(tokens.access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(payload.aud).toContain(`${ORIGIN}/mcp`);
    expect(payload.sub).toBe(user.id);
    expect(payload.org_id).toBe(member!.organizationId);
  });
});
