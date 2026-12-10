import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MCP_URL, decodeJwt, signUpAndConnect } from "./auth";

describe("OAuth sign-in flow", () => {
  it("signs up, creates a personal company with the user as admin, and issues a token for /mcp with that company", async () => {
    const connection = await signUpAndConnect("ayesha@example.com");

    // The first sign-up made a personal company with the user as admin.
    const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ?")
      .bind(connection.userId)
      .first<{ organizationId: string; role: string }>();
    expect(member?.role).toBe("admin");

    // A refresh token lets the client stay signed in.
    expect(connection.refreshToken).toBeTruthy();

    // The access token is a JWT for /mcp that names the user and the company.
    const payload = decodeJwt(connection.accessToken);
    expect(payload.aud).toContain(MCP_URL);
    expect(payload.sub).toBe(connection.userId);
    expect(payload.org_id).toBe(member!.organizationId);
  });
});
