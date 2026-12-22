import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

// The deployed origin from cloudflare.config.ts. Tokens are issued for ORIGIN/mcp.
export const ORIGIN = "https://learn-mcp-step-06.codewithsuleman.workers.dev";
export const MCP_URL = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

// Each call comes from a new made-up address, as if from a different person,
// so the auth rate limits (3 sign-ins per 10 seconds per address) don't slow
// the tests down. test/rate-limit.test.ts checks the limits themselves.
function fetchWorker(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", randomTestIp());
  return exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init, headers });
}

// An address in 198.18.0.0/15, the range set aside for testing (RFC 2544).
export function randomTestIp(): string {
  const [a, b] = crypto.getRandomValues(new Uint8Array(2));
  return `198.18.${a}.${b}`;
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

// Signs up a new user with email and password. Their first sign-up also
// creates their personal company, with them as admin.
export async function signUp(email: string): Promise<{ userId: string; orgId: string; cookie: string }> {
  const response = await fetchWorker("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: email.split("@")[0], email, password: "correct horse battery" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const { user } = (await response.json()) as { user: { id: string } };
  const member = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(user.id)
    .first<{ organizationId: string }>();
  return { userId: user.id, orgId: member!.organizationId, cookie };
}

// Adds an existing user to another company with a role, as an admin's
// invitation will later. Written straight to D1 to keep the tests short.
export async function addMember(userId: string, orgId: string, role: "admin" | "member") {
  await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

// Runs the whole connection a connector runs, exactly as Claude would over
// HTTP: register a client with DCR, authorize with PKCE, pick the company if
// the user is in more than one, consent, and swap the code for tokens.
export async function connect(
  user: { userId: string; cookie: string },
  options: { orgId?: string; resource?: string } = {},
): Promise<Connection> {
  const { cookie } = user;
  const resource = options.resource ?? MCP_URL;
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
  const authorize = await fetchWorker(`/api/auth/oauth2/authorize?${query}`, { headers: { Cookie: cookie } });
  expect(authorize.status).toBe(302);
  let next = new URL(authorize.headers.get("Location")!, ORIGIN);

  // A user in more than one company is sent to /select-company first. Do
  // what that page does: set the chosen company active, then continue.
  if (next.pathname === "/select-company") {
    expect(options.orgId).toBeTruthy();
    const setActive = await fetchWorker("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({ organizationId: options.orgId }),
    });
    expect(setActive.status).toBe(200);
    const proceed = await fetchWorker("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({ postLogin: true, oauth_query: signedQuery(next) }),
    });
    expect(proceed.status).toBe(200);
    next = new URL(((await proceed.json()) as { url: string }).url, ORIGIN);
  }
  expect(next.pathname).toBe("/consent");

  const consent = await fetchWorker("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ accept: true, oauth_query: signedQuery(next) }),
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
  const orgId = decodeJwt(tokens.access_token).org_id as string;
  return { userId: user.userId, orgId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

// A new user connected to their own personal company.
export async function signUpAndConnect(email: string, resource = MCP_URL): Promise<Connection> {
  return connect(await signUp(email), { resource });
}

// One signed-in user per test file (each file has its own D1 and KV), made on
// first use and shared by the rpc helpers in test/mcp.ts.
let defaultConnection: Promise<Connection> | undefined;
export function defaultUser(): Promise<Connection> {
  defaultConnection ??= signUpAndConnect(`tester-${crypto.randomUUID()}@example.com`);
  return defaultConnection;
}
