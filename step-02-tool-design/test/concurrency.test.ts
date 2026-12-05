import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The 2026-07-28 protocol has no initialize handshake: every request carries
// its own protocol version, client info and capabilities in _meta.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The shape of the part of a tools/call response this test reads.
interface GreetResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: { greeting: string };
  };
  error?: { code: number; message: string };
}

// Sends one tools/call request for greet through the Worker's real fetch
// handler, exactly as Claude or ChatGPT would send it over HTTP.
async function callGreet(id: number, name: string): Promise<GreetResponse> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name }, _meta: META },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as GreetResponse;
}

describe("greet under concurrent load", () => {
  it("answers 20 parallel calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner-${i + 1}`);

    // Start all 20 requests before awaiting any of them, so they overlap.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    responses.forEach((body, i) => {
      const name = names[i];
      // Each response matches its own request id ...
      expect(body.id).toBe(i + 1);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);

      // ... and greets its own name, in both the text and the structured data.
      const greeting = body.result?.structuredContent?.greeting ?? "";
      expect(greeting).toBe(`Hello, ${name}! Welcome to your first remote MCP server.`);
      expect(body.result?.content[0]?.text).toBe(greeting);

      // No other learner's name leaked into this response. (Learner-1 is a
      // prefix of Learner-10..19, so match the name followed by "!".)
      for (const other of names) {
        if (other !== name) expect(greeting).not.toContain(`${other}!`);
      }
    });
  });
});
