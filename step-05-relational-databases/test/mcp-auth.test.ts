import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { MCP_URL, ORIGIN, decodeJwt, signUpAndConnect } from "./auth";
import { META } from "./mcp";

// A tools/list call to /mcp with the given Authorization header (or none).
function listTools(authorization?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": "tools/list",
    // Real requests always carry Host. The MCP handler checks it on
    // *.workers.dev, and a test fetch doesn't add one by itself.
    Host: new URL(MCP_URL).host,
  };
  if (authorization) headers.Authorization = authorization;
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
  });
}

describe("/mcp requires a valid token", () => {
  it("answers a call with no token with 401 and a pointer to the discovery metadata", async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBeTruthy();

    // The pointer leads to the protected resource metadata, which names our
    // authorization server. This is how Claude and ChatGPT start sign-in.
    const metadata = await exports.default.fetch(metadataUrl!);
    expect(metadata.status).toBe(200);
    const body = (await metadata.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(MCP_URL);
    expect(body.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("refuses a token that is not a valid JWT from this server", async () => {
    const response = await listTools("Bearer not-a-real-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a token whose signature does not match", async () => {
    const { accessToken } = await signUpAndConnect("tamper@example.com");
    const [header, payload] = accessToken.split(".");
    const response = await listTools(`Bearer ${header}.${payload}.AAAA`);
    expect(response.status).toBe(401);
  });

  it("refuses a token signed by our own key but issued for a different server", async () => {
    // Same signing key, issuer, user and company as a real token. Only the
    // audience differs: it names step 03's server instead of this one.
    const real = decodeJwt((await signUpAndConnect("audience@example.com")).accessToken);
    const { token } = await auth.api.signJWT({
      body: { payload: { ...real, aud: "https://learn-mcp-step-03.codewithsuleman.workers.dev/mcp" } },
    });
    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses an expired token signed by our own key", async () => {
    const real = decodeJwt((await signUpAndConnect("expired@example.com")).accessToken);
    const now = Math.floor(Date.now() / 1000);
    const { token } = await auth.api.signJWT({ body: { payload: { ...real, iat: now - 7200, exp: now - 3600 } } });
    expect(decodeJwt(token).exp).toBe(now - 3600);
    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a token signed by our own key but naming another issuer", async () => {
    const real = decodeJwt((await signUpAndConnect("issuer@example.com")).accessToken);
    const { token } = await auth.api.signJWT({
      body: { payload: { ...real, iss: "https://learn-mcp-step-03.codewithsuleman.workers.dev/api/auth" } },
    });
    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(401);
  });

  it("refuses an unsigned token (alg none)", async () => {
    const real = decodeJwt((await signUpAndConnect("unsigned@example.com")).accessToken);
    const encode = (part: object) => btoa(JSON.stringify(part)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const response = await listTools(`Bearer ${encode({ alg: "none", typ: "JWT" })}.${encode(real)}.`);
    expect(response.status).toBe(401);
  });

  it("refuses a token with no company in it", async () => {
    const { org_id: _dropped, ...real } = decodeJwt((await signUpAndConnect("no-company@example.com")).accessToken);
    const { token } = await auth.api.signJWT({ body: { payload: real } });
    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("accepts a valid token", async () => {
    const { accessToken } = await signUpAndConnect("valid@example.com");
    const response = await listTools(`Bearer ${accessToken}`);
    expect(response.status).toBe(200);
  });

  it("looks the role up on every request, so a removed member is refused on the next call", async () => {
    const { accessToken, userId, orgId } = await signUpAndConnect("removed@example.com");
    expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);

    // A demotion to member still works...
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();
    expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);

    // ...but once they leave the company, the same unexpired token is refused.
    await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();
    const response = await listTools(`Bearer ${accessToken}`);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("no longer a member");
  });
});

// Browser-based MCP clients (such as the MCP Inspector) need CORS. Claude and
// ChatGPT connect from their servers and don't.
describe("/mcp CORS", () => {
  it("answers a browser's preflight without a token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: {
        Host: new URL(MCP_URL).host,
        Origin: "http://localhost:6274",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("Access-Control-Allow-Headers")).toMatch(/Authorization/i);
  });

  it("lets a browser read the 401 challenge", async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
  });

  it("still rejects a request from another website's page", async () => {
    const { accessToken } = await signUpAndConnect("cors@example.com");
    const response = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        Host: new URL(MCP_URL).host,
        Origin: "https://evil.example",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
    expect(response.status).toBe(403);
  });
});
