import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

interface Note {
  id: string;
  title: string;
  body: string;
  category: string;
  createdAt: string;
}

describe("notes under concurrent load", () => {
  it("creates 20 notes in parallel, each with its own id, and reads every one back", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Parallel note ${i + 1}`);

    // Start all 20 creates before awaiting any of them, so they overlap.
    const created = await Promise.all(
      titles.map((title, i) => callTool<Note>("create_note", { title, body: `Body of ${title}` }, i + 1)),
    );

    const ids = created.map((body, i) => {
      expect(body.id).toBe(i + 1);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
      const note = body.result?.structuredContent;
      expect(note?.title).toBe(titles[i]);
      expect(note?.category).toBe("general"); // the default
      return note?.id ?? "";
    });

    // No two notes share an id, even when made in the same millisecond.
    expect(new Set(ids).size).toBe(20);

    // Each note is stored under its own id, with its own text.
    const read = await Promise.all(ids.map((id, i) => callTool<Note>("get_note", { id }, 100 + i)));
    read.forEach((body, i) => {
      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.structuredContent?.id).toBe(ids[i]);
      expect(body.result?.structuredContent?.body).toBe(`Body of ${titles[i]}`);
    });
  });
});
