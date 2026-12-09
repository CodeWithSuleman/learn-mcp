import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { listeningOwnerCount } from "../src/listen";
import { MCP_URL, addMember, connect, signUp, type Connection } from "./auth";
import { META } from "./mcp";

// These tests call the Worker's fetch handler directly, so the listen stream
// and the tool call that notifies it run in the same test request. (Through
// exports.default.fetch, workerd refuses to write to a stream opened by an
// earlier request: "Cannot perform I/O on behalf of a different request".)
function mcp(method: string, params: Record<string, unknown>, accessToken: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    Host: new URL(MCP_URL).host,
    Authorization: `Bearer ${accessToken}`,
  };
  if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
  const request = new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  return worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, env as Env, {} as ExecutionContext);
}

// An open subscriptions/listen stream for resource list changes.
async function listen(user: Connection) {
  const response = await mcp("subscriptions/listen", { notifications: { resourcesListChanged: true } }, user.accessToken);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  // The next server message, or null if none comes within `ms`. A read that
  // timed out stays pending and is reused, so no message is lost.
  let pending: Promise<string | null> | undefined;
  const next = async (ms = 300): Promise<string | null> => {
    pending ??= reader.read().then(({ value }) => (value ? decoder.decode(value) : null));
    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms));
    const result = await Promise.race([pending, timeout]);
    if (result === "timeout") return null;
    pending = undefined;
    return result;
  };
  // The server first acknowledges the subscription.
  expect(await next(1000)).toContain("notifications/subscriptions/acknowledged");
  return { next, close: () => reader.cancel() };
}

async function createNote(user: Connection, title: string) {
  const response = await mcp("tools/call", { name: "create_note", arguments: { title, body: "Notes text." } }, user.accessToken);
  expect(response.status).toBe(200);
  await response.text();
}

// Ayesha and Bilal share a company; Chen is in another one.
let ayesha: Connection;
let bilal: Connection;
let chen: Connection;

beforeAll(async () => {
  const a = await signUp("ayesha@listen-a.example");
  ayesha = await connect(a);
  const b = await signUp("bilal@listen-a.example");
  await addMember(b.userId, a.orgId, "member");
  bilal = await connect(b, { orgId: a.orgId });
  chen = await connect(await signUp("chen@listen-c.example"));
});

describe("resource list-changed notifications", () => {
  it("reach only the note owner's own listen streams", async () => {
    const ayeshaStream = await listen(ayesha);
    const bilalStream = await listen(bilal);
    const chenStream = await listen(chen);

    await createNote(ayesha, "Call with Karachi Foods");
    expect(await ayeshaStream.next()).toContain("notifications/resources/list_changed");
    // Neither a colleague in the same company nor a user elsewhere hears it.
    expect(await bilalStream.next()).toBeNull();
    expect(await chenStream.next()).toBeNull();

    // Bilal's stream works: his own change reaches him, and only him.
    await createNote(bilal, "Bilal's own note");
    expect(await bilalStream.next()).toContain("notifications/resources/list_changed");
    expect(await ayeshaStream.next()).toBeNull();

    await Promise.all([ayeshaStream.close(), bilalStream.close(), chenStream.close()]);
  });

  it("forgets an owner once their last listen stream closes", async () => {
    const before = listeningOwnerCount();
    const first = await listen(ayesha);
    const second = await listen(ayesha);
    expect(listeningOwnerCount()).toBe(before + 1);

    await first.close();
    expect(listeningOwnerCount()).toBe(before + 1);
    await second.close();
    expect(listeningOwnerCount()).toBe(before);
  });
});
