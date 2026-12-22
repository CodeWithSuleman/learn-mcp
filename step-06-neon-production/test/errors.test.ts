import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

// The notes tools and their error tests left with the KV notes in step 05.
// The sales tools bring their own error tests once the schema exists.
describe("error paths", () => {
  it("answers a call to a tool that no longer exists with an error, not a crash", async () => {
    const body = await callTool("list_notes", {});
    const failed = body.error !== undefined || body.result?.isError === true;
    expect(failed).toBe(true);
  });

  it("returns 404 for a path other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
