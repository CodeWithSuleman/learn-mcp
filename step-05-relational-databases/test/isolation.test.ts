import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, connect, signUp, type Connection } from "./auth";
import { callTool } from "./mcp";

// Three people:
// - Ayesha, admin of her own company (Company A).
// - Bilal, a member of Company A (and admin of his own personal company).
// - Chen, in a different company altogether (Company C).
// The cross-company tests for sales rows in Postgres come with the sales schema.
let ayesha: Connection;
let bilal: Connection;
let chen: Connection;

beforeAll(async () => {
  const a = await signUp("ayesha@company-a.example");
  ayesha = await connect(a);

  const b = await signUp("bilal@company-a.example");
  await addMember(b.userId, a.orgId, "member");
  // Bilal is now in two companies, so he picks Company A when he connects.
  bilal = await connect(b, { orgId: a.orgId });

  chen = await connect(await signUp("chen@company-c.example"));
});

describe("company membership", () => {
  it("connects Bilal to Company A and Chen to a different company", () => {
    expect(bilal.orgId).toBe(ayesha.orgId);
    expect(chen.orgId).not.toBe(ayesha.orgId);
  });
});

describe("list_company_members is for admins only", () => {
  it("returns a clear 403-style error to a member", async () => {
    const response = await callTool("list_company_members", {}, 1, bilal.accessToken);
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toMatch(/^403 Forbidden/);
  });

  it("lists the company's people and roles for an admin", async () => {
    const response = await callTool<{ members: { email: string; role: string }[] }>(
      "list_company_members",
      {},
      1,
      ayesha.accessToken,
    );
    expect(response.result?.isError).toBeFalsy();
    expect(response.result?.structuredContent?.members).toEqual([
      { name: "ayesha", email: "ayesha@company-a.example", role: "admin" },
      { name: "bilal", email: "bilal@company-a.example", role: "member" },
    ]);
  });

  it("never shows another company's people", async () => {
    const response = await callTool<{ members: { email: string }[] }>("list_company_members", {}, 1, chen.accessToken);
    const emails = response.result?.structuredContent?.members.map((m) => m.email) ?? [];
    expect(emails).not.toContain("ayesha@company-a.example");
    expect(emails).not.toContain("bilal@company-a.example");
  });

  it("uses the role from D1 on every call, so a promotion works at once", async () => {
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?")
      .bind(bilal.userId, bilal.orgId)
      .run();
    const response = await callTool("list_company_members", {}, 1, bilal.accessToken);
    expect(response.result?.isError).toBeFalsy();
  });
});
