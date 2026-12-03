import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Same per-request envelope as in concurrency.test.ts: the 2026-07-28
// protocol has no initialize handshake.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ToolCallResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: unknown;
  };
  error?: { code: number; message: string };
}

describe("error paths", () => {
  it("get_time with an invalid time zone returns a recoverable isError result", async () => {
    const response = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "get_time",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_time", arguments: { timezone: "Karachi" }, _meta: META },
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ToolCallResponse;

    // A tool result marked isError, not a JSON-RPC error or a crash, so the
    // model can read the hint and retry with a valid name.
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.structuredContent).toBeUndefined();
    const text = body.result?.content[0]?.text ?? "";
    expect(text).toContain('"Karachi" is not a valid IANA time zone');
    expect(text).toContain("Asia/Karachi");
  });

  it("returns 404 for a path other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
