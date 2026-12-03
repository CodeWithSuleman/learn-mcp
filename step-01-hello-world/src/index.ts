import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Checks a time zone name with the runtime's own list, so we accept exactly
// the IANA names that Intl can format (for example "Asia/Karachi").
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// The factory. The handler calls it once per request, so every request gets
// a brand-new McpServer and nothing from one request can leak into another.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // greet: the smallest useful tool. The description tells the model when to
  // use it, and the schema tells it exactly what to send.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for one person. Use it when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "name must not be empty")
          .max(100, "name must be 100 characters or fewer")
          .describe("The person's name, for example \"Ayesha\"."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // It only builds a string: no reads, no writes, same answer every time.
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to your first remote MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  // get_time: shows an optional input and a recoverable error.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Pass an IANA time zone name such as \"Asia/Karachi\" or \"America/New_York\" to get local time there; leave it out to get UTC. Use it whenever the user asks what time or date it is.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("Optional IANA time zone name, for example \"Europe/London\". Defaults to \"UTC\"."),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        local: z.string(),
      }),
      // Read-only, but not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      // A clear error the model can fix and retry, instead of a thrown exception.
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timeZone}" is not a valid IANA time zone. Try a name like "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const result = { timezone: timeZone, iso: now.toISOString(), local };

      return {
        content: [{ type: "text", text: `It is ${local} in ${timeZone}.` }],
        structuredContent: result,
      };
    },
  );

  return server;
}

// Created once when the Worker starts. It holds no request data: it only
// knows how to call the factory and speak Streamable HTTP at /mcp.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    // Any path other than /mcp gets a 404 from the handler.
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
