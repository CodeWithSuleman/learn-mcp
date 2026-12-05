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

  it("rejects a badly formed id before touching KV", async () => {
    const body = await callTool("get_note", { id: "note-1" });
    const failed = body.error !== undefined || body.result?.isError === true;
    expect(failed).toBe(true);
  });

  it("rejects a title over 100 characters", async () => {
    const body = await callTool("create_note", { title: "x".repeat(101), body: "Too long a title." });
    const failed = body.error !== undefined || body.result?.isError === true;
    expect(failed).toBe(true);
  });

  it("returns 404 for a path other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
