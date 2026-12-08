import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

interface Note {
  id: string;
  title: string;
  category: string;
}

// A well-formed id that no note will ever have.
const MISSING_ID = "n_0000000000000deadbeef";

describe("notes happy path", () => {
  it("creates, lists by category, gets and deletes a note", async () => {
    const created = await callTool<Note>("create_note", {
      title: "Call with Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
      category: "call",
    });
    const id = created.result?.structuredContent?.id ?? "";
    expect(id).toMatch(/^n_[0-9]{13}[0-9a-f]{8}$/);
    expect(created.result?.content[0]?.text).toContain(id);

    const listed = await callTool<{ notes: Note[] }>("list_notes", { category: "call" });
    expect(listed.result?.structuredContent?.notes.map((n) => n.id)).toContain(id);
    // Summaries only: list_notes never sends the full text.
    expect(JSON.stringify(listed.result?.structuredContent)).not.toContain("price list");

    const other = await callTool<{ notes: Note[] }>("list_notes", { category: "meeting" });
    expect(other.result?.structuredContent?.notes.map((n) => n.id)).not.toContain(id);

    const got = await callTool<Note>("get_note", { id });
    expect(got.result?.structuredContent?.title).toBe("Call with Ali at Karachi Foods");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.isError).not.toBe(true);
    expect(deleted.result?.structuredContent).toEqual({ id, deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.result?.isError).toBe(true);
  });
});

describe("error paths", () => {
  it("get_note with an unknown id returns a recoverable isError result", async () => {
    const body = await callTool("get_note", { id: MISSING_ID });
    // A tool result marked isError, not a JSON-RPC error or a crash, so the
    // model can read the hint and try list_notes.
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.structuredContent).toBeUndefined();
    const text = body.result?.content[0]?.text ?? "";
    expect(text).toContain(`No note has the id "${MISSING_ID}"`);
    expect(text).toContain("list_notes");
  });

  it("delete_note with an unknown id returns the same recoverable error", async () => {
    const body = await callTool("delete_note", { id: MISSING_ID });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain("list_notes");
  });

  // Invalid input must come back as a tool error the model can read and fix,
  // naming the field, not as a protocol error or a crash.
  async function expectInputError(tool: string, args: Record<string, unknown>, expected: string) {
    const body = await callTool(tool, args);
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain(expected);
  }

  it("rejects a badly formed id before touching KV", async () => {
    await expectInputError("get_note", { id: "note-1" }, 'id must look like "n_"');
  });

  it("rejects a title over 100 characters", async () => {
    await expectInputError(
      "create_note",
      { title: "x".repeat(101), body: "Too long a title." },
      "title must be 100 characters or fewer",
    );
  });

  it("rejects an empty body", async () => {
    await expectInputError("create_note", { title: "Empty", body: "   " }, "body must not be empty");
  });

  it("rejects an unknown category", async () => {
    await expectInputError(
      "list_notes",
      { category: "urgent" },
      "category must be one of: call, meeting, follow_up, general",
    );
  });

  it("rejects limit 0", async () => {
    await expectInputError("list_notes", { limit: 0 }, "limit must be a whole number from 1 to 50");
  });

  it("list_notes with a bad cursor tells the model to start again without one", async () => {
    const body = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain("Call list_notes again without a cursor");
  });

  it("list_notes rejects a cursor reused with a different category", async () => {
    for (const title of ["First call", "Second call"]) {
      await callTool("create_note", { title, body: "Cursor test.", category: "call" });
    }
    const first = await callTool<{ nextCursor?: string }>("list_notes", { category: "call", limit: 1 });
    const cursor = first.result?.structuredContent?.nextCursor;
    expect(cursor).toBeDefined();

    // The same cursor works for the list it came from ...
    const next = await callTool("list_notes", { category: "call", limit: 1, cursor });
    expect(next.result?.isError).not.toBe(true);

    // ... but not for a different category.
    const mixed = await callTool("list_notes", { category: "meeting", cursor });
    expect(mixed.result?.isError).toBe(true);
    expect(mixed.result?.content[0]?.text).toContain("Call list_notes again without a cursor");
  });

  // Not tested here: a KV outage ("Notes storage is temporarily unavailable").
  // The local KV in these tests doesn't fail on demand, so faking it would
  // mean mocking KV, which this teaching step keeps out on purpose.

  it("returns 404 for a path other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
