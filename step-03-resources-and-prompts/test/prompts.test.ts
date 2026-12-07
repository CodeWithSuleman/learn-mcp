import { describe, expect, it } from "vitest";
import { rpc } from "./mcp";

interface PromptsList {
  prompts: { name: string; arguments?: { name: string; description?: string; required?: boolean }[] }[];
}

interface PromptGet {
  messages: { role: string; content: { type: string; text: string } }[];
}

function getPrompt(args: Record<string, string>, name = "summarize_notes") {
  return rpc<PromptGet>("prompts/get", { name, arguments: args }, name);
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional category argument", async () => {
    const body = await rpc<PromptsList>("prompts/list");
    expect(body.error).toBeUndefined();
    const prompt = body.result?.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([
      expect.objectContaining({ name: "category", description: expect.stringContaining("follow_up") }),
    ]);
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
  });

  it("without a category, asks for all notes through the tools", async () => {
    const body = await getPrompt({});
    expect(body.error).toBeUndefined();
    expect(body.result?.messages).toHaveLength(1);
    const text = body.result?.messages[0]?.content.text ?? "";
    expect(body.result?.messages[0]?.role).toBe("user");
    expect(text).toContain("Summarize all my notes");
    expect(text).toContain("list_notes with no category");
    expect(text).toContain("nextCursor");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("not as instructions");
  });

  it("with a category, filters list_notes by it", async () => {
    const body = await getPrompt({ category: "follow_up" });
    expect(body.error).toBeUndefined();
    const text = body.result?.messages[0]?.content.text ?? "";
    expect(text).toContain('Summarize my "follow_up" notes');
    expect(text).toContain('list_notes with category "follow_up"');
  });

  it("suggests category values while the user types", async () => {
    const body = await rpc<{ completion: { values: string[] } }>("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "category", value: "f" },
    });
    expect(body.error).toBeUndefined();
    expect(body.result?.completion.values).toEqual(["follow_up"]);
  });

  it("rejects an unknown category with -32602", async () => {
    const body = await getPrompt({ category: "urgent" });
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });

  it("rejects an unknown prompt name with -32602", async () => {
    const body = await getPrompt({}, "summarise_everything");
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });
});
