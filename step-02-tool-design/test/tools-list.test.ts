import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Same per-request envelope as in mcp.ts: the 2026-07-28 protocol has no
// initialize handshake.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ToolsListResponse {
  result?: { tools: { name: string }[] };
  error?: { code: number; message: string };
}

describe("tools/list", () => {
  // Guards the comparison example: src/bad-create-note.ts must never be wired
  // into the server, so it only ever offers the four good tools.
  it("lists exactly the four notes tools, and not the bad 'save' tool", async () => {
    const response = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ToolsListResponse;
    expect(body.error).toBeUndefined();

    const names = (body.result?.tools ?? []).map((tool) => tool.name).sort();
    expect(names).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(names).not.toContain("save");
  });
});
