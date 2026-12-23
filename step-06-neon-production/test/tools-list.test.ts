import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { defaultUser } from "./auth";
import { META } from "./mcp";

interface ToolsListResponse {
  result?: { tools: { name: string; annotations?: Record<string, boolean> }[] };
  error?: { code: number; message: string };
}

describe("tools/list", () => {
  // Step 05 replaced the KV notes tools with three read-only sales tools.
  // Step 06 adds list_orders, get_sales_summary and create_order.
  // Step 04's admin tool stays, and step 02's bad "save" tool never appears.
  it("lists the six sales tools and the admin tool, and no notes or bad 'save' tool", async () => {
    const response = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        Authorization: `Bearer ${(await defaultUser()).accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ToolsListResponse;
    expect(body.error).toBeUndefined();

    const names = (body.result?.tools ?? []).map((tool) => tool.name).sort();
    expect(names).toEqual(["answer_business_question", "compare_designs", "create_order", "describe_schema", "get_sales_summary", "list_company_members", "list_orders"]);
    expect(names).not.toContain("save");

    // create_order is the only tool that writes. It adds and never deletes,
    // and calling it twice makes two orders.
    for (const tool of body.result?.tools ?? []) {
      const writes = tool.name === "create_order";
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: !writes, destructiveHint: false, idempotentHint: !writes, openWorldHint: false });
    }
  });
});
