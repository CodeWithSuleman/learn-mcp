import { describe, expect, it } from "vitest";
import { RESOURCE_LIST_LIMIT } from "../src/resources";
import { callTool, rpc } from "./mcp";

interface Note {
  id: string;
  title: string;
}

interface ResourceEntry {
  uri: string;
  name: string;
  title?: string;
  mimeType?: string;
}

interface ReadResult {
  contents: { uri: string; mimeType?: string; text?: string }[];
}

// A well-formed id that no note will ever have.
const MISSING_ID = "n_0000000000000deadbeef";

async function createNote(title: string, body: string): Promise<string> {
  const created = await callTool<Note>("create_note", { title, body, category: "meeting" });
  return created.result?.structuredContent?.id ?? "";
}

function read(uri: string) {
  return rpc<ReadResult>("resources/read", { uri }, uri);
}

describe("note resources", () => {
  it("offers the note://{id} template", async () => {
    const body = await rpc<{ resourceTemplates: { uriTemplate: string; name: string }[] }>(
      "resources/templates/list",
    );
    expect(body.error).toBeUndefined();
    expect(body.result?.resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note and reads its full text", async () => {
    const id = await createNote("Weekly sync with Sara", "Agreed to send the new price list.");
    const uri = `note://${id}`;

    const listed = await rpc<{ resources: ResourceEntry[] }>("resources/list");
    expect(listed.error).toBeUndefined();
    const entry = listed.result?.resources.find((r) => r.uri === uri);
    expect(entry).toMatchObject({ name: id, title: "Weekly sync with Sara", mimeType: "text/markdown" });
    // The list holds summaries only, never a note's text.
    expect(JSON.stringify(listed.result)).not.toContain("price list");

    const got = await read(uri);
    expect(got.error).toBeUndefined();
    expect(got.result?.contents).toHaveLength(1);
    expect(got.result?.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(got.result?.contents[0]?.text).toContain("# Weekly sync with Sara");
    expect(got.result?.contents[0]?.text).toContain("Agreed to send the new price list.");
  });

  it("drops a deleted note from the list", async () => {
    const id = await createNote("Short-lived note", "Delete me.");
    await callTool("delete_note", { id });
    const listed = await rpc<{ resources: ResourceEntry[] }>("resources/list");
    expect(listed.result?.resources.map((r) => r.uri)).not.toContain(`note://${id}`);
  });

  it(`lists at most ${RESOURCE_LIST_LIMIT} notes, newest first`, async () => {
    const ids = await Promise.all(
      Array.from({ length: RESOURCE_LIST_LIMIT + 1 }, (_, i) => createNote(`Bulk note ${i + 1}`, "Filler.")),
    );
    const newest = await createNote("Newest note", "Made last.");
    const listed = await rpc<{ resources: ResourceEntry[] }>("resources/list");
    expect(listed.result?.resources).toHaveLength(RESOURCE_LIST_LIMIT);
    expect(listed.result?.resources[0]?.uri).toBe(`note://${newest}`);
    expect(ids.every((id) => id.length > 0)).toBe(true);
  });

  // The 2026-07-28 spec: a missing resource is -32602, never empty contents.
  it("answers a missing note with -32602", async () => {
    const body = await read(`note://${MISSING_ID}`);
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });

  it("answers a malformed id with -32602", async () => {
    const body = await read("note://not-a-real-id");
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });
});

// The list-changed notification is checked by hand with two curl commands
// against npm run dev, not here. In the test runner, a
// subscriptions/listen stream opened by the test cannot be written to from a
// second request: workerd refuses with "Cannot perform I/O on behalf of a
// different request".
