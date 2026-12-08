import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, connect, signUp, type Connection } from "./auth";
import { callTool, rpc, type RpcResponse } from "./mcp";

// Three people:
// - Ayesha, admin of her own company (Company A).
// - Bilal, a member of Company A (and admin of his own personal company).
// - Chen, in a different company altogether (Company C).
let ayesha: Connection;
let bilal: Connection;
let chen: Connection;
let ayeshaNoteId: string;

interface ReadResult {
  contents: { uri: string; text: string }[];
}
interface ListResult {
  resources: { uri: string }[];
}

beforeAll(async () => {
  const a = await signUp("ayesha@company-a.example");
  ayesha = await connect(a);

  const b = await signUp("bilal@company-a.example");
  await addMember(b.userId, a.orgId, "member");
  // Bilal is now in two companies, so he picks Company A when he connects.
  bilal = await connect(b, { orgId: a.orgId });

  chen = await connect(await signUp("chen@company-c.example"));

  const created = await callTool<{ id: string }>(
    "create_note",
    { title: "Call with Karachi Foods", body: "They want 40 cartons by Friday.", category: "call" },
    1,
    ayesha.accessToken,
  );
  ayeshaNoteId = created.result!.structuredContent!.id;
});

describe("each user only sees their own notes", () => {
  it("connects Bilal to Company A and Chen to a different company", () => {
    expect(bilal.orgId).toBe(ayesha.orgId);
    expect(chen.orgId).not.toBe(ayesha.orgId);
  });

  it("stores the note under Ayesha's company and user prefix in KV", async () => {
    const { keys } = await env.NOTES.list({ prefix: `org:${ayesha.orgId}:user:${ayesha.userId}:note:` });
    expect(keys.map((k) => k.name)).toContain(`org:${ayesha.orgId}:user:${ayesha.userId}:note:${ayeshaNoteId}`);
  });

  for (const [who, other] of [
    ["a user in the same company", () => bilal],
    ["a user in a different company", () => chen],
  ] as const) {
    it(`does not let ${who} get, list or delete Ayesha's note`, async () => {
      const token = other().accessToken;

      const get = await callTool("get_note", { id: ayeshaNoteId }, 1, token);
      expect(get.result?.isError).toBe(true);
      expect(get.result?.content[0]?.text).toContain("No note has the id");

      const list = await callTool<{ notes: { id: string }[] }>("list_notes", {}, 1, token);
      expect(list.result?.structuredContent?.notes.map((n) => n.id)).not.toContain(ayeshaNoteId);

      const del = await callTool("delete_note", { id: ayeshaNoteId }, 1, token);
      expect(del.result?.isError).toBe(true);
    });

    it(`does not let ${who} read Ayesha's note through resources/read or see it in resources/list`, async () => {
      const token = other().accessToken;
      const uri = `note://${ayeshaNoteId}`;

      const read = (await rpc<ReadResult>("resources/read", { uri }, uri, token)) as RpcResponse<ReadResult>;
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);

      const list = await rpc<ListResult>("resources/list", {}, undefined, token);
      expect(list.result?.resources.map((r) => r.uri)).not.toContain(uri);
    });
  }

  it("still lets Ayesha read her own note everywhere, after the others tried to delete it", async () => {
    const get = await callTool("get_note", { id: ayeshaNoteId }, 1, ayesha.accessToken);
    expect(get.result?.isError).toBeFalsy();
    const uri = `note://${ayeshaNoteId}`;
    const read = await rpc<ReadResult>("resources/read", { uri }, uri, ayesha.accessToken);
    expect(read.result?.contents[0]?.text).toContain("Call with Karachi Foods");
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

  it("uses the role from D1 on every call, so a promotion works at once", async () => {
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?")
      .bind(bilal.userId, bilal.orgId)
      .run();
    const response = await callTool("list_company_members", {}, 1, bilal.accessToken);
    expect(response.result?.isError).toBeFalsy();
  });
});
