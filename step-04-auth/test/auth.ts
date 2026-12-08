import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

// The deployed origin from wrangler.jsonc. Tokens are issued for ORIGIN/mcp.
export const ORIGIN = "https://learn-mcp-step-04.codewithsuleman.workers.dev";
export const MCP_URL = `${ORIGIN}/mcp`;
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

export function decodeJwt(token: string): Record<string, unknown> {
  const part = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part));
}

export interface Connection {
  userId: string;
  orgId: string;
  accessToken: string;
  refreshToken?: string;
}

// Runs the whole sign-in a connector runs, exactly as Claude would over HTTP:
// sign up, register a client with DCR, authorize with PKCE, consent, and
// swap the code for tokens. Returns the new user's ids and access token.
export async function signUpAndConnect(email: string, resource = MCP_URL): Promise<Connection> {
  const signUp = await fetchWorker("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: email.split("@")[0], email, password: "correct horse battery" }),
  });
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const { user } = (await signUp.json()) as { user: { id: string } };
  const member = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(user.id)
    .first<{ organizationId: string }>();

  const register = await fetchWorker("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  expect(register.status).toBe(201);
  const { client_id } = (await register.json()) as { client_id: string };

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });
  const toConsent = await fetchWorker(`/api/auth/oauth2/authorize?${query}`, { headers: { Cookie: cookie } });
  expect(toConsent.status).toBe(302);
  const consentUrl = new URL(toConsent.headers.get("Location")!, ORIGIN);
  expect(consentUrl.pathname).toBe("/consent");

  const consent = await fetchWorker("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ accept: true, oauth_query: signedQuery(consentUrl) }),
  });
  expect(consent.status).toBe(200);
  const { url } = (await consent.json()) as { url: string };
  const code = new URL(url).searchParams.get("code")!;

  const token = await fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id,
      code_verifier: verifier,
      resource,
    }),
  });
  expect(token.status).toBe(200);
  const tokens = (await token.json()) as { access_token: string; refresh_token?: string };
  return { userId: user.id, orgId: member!.organizationId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

// One signed-in user per test file (each file has its own D1 and KV), made on
// first use and shared by the rpc helpers in test/mcp.ts.
let defaultConnection: Promise<Connection> | undefined;
export function defaultUser(): Promise<Connection> {
  defaultConnection ??= signUpAndConnect(`tester-${crypto.randomUUID()}@example.com`);
  return defaultConnection;
}
