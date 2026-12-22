import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { defaultUser } from "./auth";

// The 2026-07-28 protocol has no initialize handshake: every request carries
// its own protocol version, client info and capabilities in _meta.
export const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The part of a tools/call response the tests read.
export interface ToolCallResponse<T = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: T;
  };
  error?: { code: number; message: string };
}

// The parts of any JSON-RPC response the tests read.
export interface RpcResponse<T = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

// Sends any MCP request through the Worker's real fetch handler. name is the
// Mcp-Name header, which methods such as resources/read must send (it mirrors
// params.uri there).
export async function rpc<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  accessToken?: string,
): Promise<RpcResponse<T>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  // The file's default signed-in user, unless a test passes another user's token.
  headers.Authorization = `Bearer ${accessToken ?? (await defaultUser()).accessToken}`;
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as RpcResponse<T>;
}

// Sends one tools/call request through the Worker's real fetch handler,
// exactly as Claude or ChatGPT would send it over HTTP.
export async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
  id = 1,
  accessToken?: string,
): Promise<ToolCallResponse<T>> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${accessToken ?? (await defaultUser()).accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args, _meta: META },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as ToolCallResponse<T>;
}
