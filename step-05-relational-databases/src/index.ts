import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, MCP_RESOURCE } from "./auth";
import { currentRole, identityOf, type Identity } from "./identity";
import { servePage } from "./pages";
import { withReadOnlyTransaction } from "./db";
import {
  answerQuestion,
  compareDesigns,
  COMPARISON_NAMES,
  COMPARISONS,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";

// Step 05 replaces the step 02 to 04 KV notes with sales data in Neon
// Postgres (src/db.ts connects, src/sales.ts holds the fixed queries).
// All three sales tools are read-only, take no SQL, and only ever see the
// caller's own company, taken from the verified token.

// Tool results: small JSON values only.
const cell = z.union([z.string(), z.number(), z.null()]);
const row = z.record(z.string(), cell);

const constraint = z.object({ name: z.string(), definition: z.string() });
const schemaTable = z.object({
  name: z.string(),
  description: z.string(),
  rowsInYourCompany: z.number(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  primaryKey: z.string(),
  foreignKeys: z.array(constraint),
  unique: z.array(constraint),
  checks: z.array(constraint),
});

const DATE_ERROR = "dates must look like 2026-07-31 (year-month-day)";
const LIMIT_ERROR = "limit must be a whole number from 1 to 20";

const questionList = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].description}`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name}: ${COMPARISONS[name].description}`).join("; ");

// A database failure the model can act on. Details were logged in src/db.ts
// or here, and never reach the model.
function databaseError(error: unknown) {
  console.error("Sales query failed", error);
  return toolError("The sales database is temporarily unavailable. Try again in a moment.");
}

const companyMember = z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]) });

// Everyone in one company, admins first, then by name. Reads D1's member and
// user tables (Better Auth's) directly. D1 holds auth data only.
async function listCompanyMembers(orgId: string): Promise<z.infer<typeof companyMember>[]> {
  const { results } = await env.DB.prepare(
    `SELECT u.name AS name, u.email AS email, m.role AS role
       FROM member m JOIN "user" u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY CASE m.role WHEN 'admin' THEN 0 ELSE 1 END, u.name`,
  )
    .bind(orgId)
    .all<z.infer<typeof companyMember>>();
  return results;
}

// A recoverable error: the model reads the text and can try something else.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The factory. The handler calls it once per request, so every request gets
// a brand-new McpServer. Data lives in D1 and Neon, never in this object,
// because the next request may be answered by another copy of the Worker.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.1.0" });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the user's current company with their name, email and role (admin or member). Only company admins may use it; for anyone else it returns a 403 error. Use it when an admin asks who is in their company.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(companyMember) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      // The company and the role both come from identityOf(ctx): the company
      // from the verified token, the role from D1 on this very request.
      const { orgId, role } = identityOf(ctx);
      if (role !== "admin") {
        return toolError(
          "403 Forbidden: list_company_members is only for company admins, and your role in this company is member. Ask an admin of your company if you need the member list.",
        );
      }
      let members;
      try {
        members = await listCompanyMembers(orgId);
      } catch (error) {
        console.error("D1 member list failed", error);
        return toolError("The member list is temporarily unavailable. Try again in a moment.");
      }
      return {
        content: [{ type: "text", text: `${members.length} member(s):\n${JSON.stringify(members, null, 2)}` }],
        structuredContent: { members },
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the company's sales database: its five tables (categories, customers, products, orders, order_items), each table's columns and types, primary key, foreign keys, unique and check constraints, and how many rows the user's company has in each. Use it when the user asks how the sales data is organised, what a table or key means, or before explaining an answer from answer_business_question. It returns structure only, never sales rows.",
      inputSchema: z.object({}),
      outputSchema: z.object({ tables: z.array(schemaTable) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const { orgId } = identityOf(ctx);
      let tables;
      try {
        tables = await withReadOnlyTransaction((db) => describeSchema(db, orgId));
      } catch (error) {
        return databaseError(error);
      }
      const summary = tables.map((t) => `${t.name} (${t.rowsInYourCompany} rows): ${t.primaryKey}`).join("\n");
      return {
        content: [{ type: "text", text: `The sales database has ${tables.length} tables:\n${summary}\n${JSON.stringify(tables, null, 2)}` }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        `Answers one of ten fixed business questions about the user's company's sales, with amounts in Pakistani rupees (PKR). Use it whenever the user asks about revenue, best sellers, customers, categories, cities, order values, price changes or slow-moving products. Pick the closest question; you cannot send SQL. Optionally narrow it to a date range (from and to, inclusive) and, for top lists, a limit. If no question fits, say so instead of guessing. The questions: ${questionList}.`,
      inputSchema: z
        .object({
          question: z.enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}` }),
          from: z.iso.date({ error: DATE_ERROR }).optional().describe("First day to include, for example 2026-01-01. Leave it out for no start date."),
          to: z.iso.date({ error: DATE_ERROR }).optional().describe("Last day to include, for example 2026-06-30. Leave it out for no end date."),
          limit: z
            .number({ error: LIMIT_ERROR })
            .int({ error: LIMIT_ERROR })
            .min(1, { error: LIMIT_ERROR })
            .max(20, { error: LIMIT_ERROR })
            .default(5)
            .describe("How many rows top_products and top_customers return, from 1 to 20. Defaults to 5. Other questions ignore it."),
        })
        .refine((v) => !v.from || !v.to || v.from <= v.to, { error: "from must be on or before to" }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        title: z.string(),
        currency: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(row),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }, ctx) => {
      const { orgId } = identityOf(ctx);
      let answer;
      try {
        answer = await withReadOnlyTransaction((db) => answerQuestion(db, orgId, question, { from, to, limit }));
      } catch (error) {
        return databaseError(error);
      }
      // The range actually applied (inactive_customers ignores a start date).
      const range = answer.from || answer.to ? ` from ${answer.from ?? "the start"} to ${answer.to ?? "the latest order"}` : "";
      const summary =
        answer.rows.length === 0
          ? `${answer.title}${range}: nothing found. The company may have no sales in this range, or no sales data yet.`
          : `${answer.title}${range} (${answer.rows.length} row(s), amounts in PKR).`;
      return {
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(answer.rows, null, 2)}` }],
        structuredContent: { ...answer },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        `Asks one question twice, of Stockroom's old sales spreadsheet (a flat sample table with one row per order line) and of the user's company's normalized tables, and reports where the answers differ and which anomaly (1NF, update, insert or delete) causes it. Use it when the user asks why normalization matters, why the old spreadsheet gave wrong or inconsistent answers, or why a customer had two cities. It only makes sense for a company that holds the sample data. For real business answers use answer_business_question instead. The questions: ${comparisonList}.`,
      inputSchema: z.object({
        question: z.enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}` }),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARISON_NAMES),
        title: z.string(),
        spreadsheetRows: z.number(),
        normalizedRows: z.number(),
        spreadsheetRowsSkipped: z.number(),
        differences: z.array(z.object({ key: z.string(), spreadsheet: cell, normalized: cell })),
        differencesShown: z.number(),
        differencesTotal: z.number(),
        anomaly: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }, ctx) => {
      const { orgId } = identityOf(ctx);
      let result;
      try {
        result = await withReadOnlyTransaction((db) => compareDesigns(db, orgId, question));
      } catch (error) {
        return databaseError(error);
      }
      if (!result) {
        return toolError(
          "Your company has no sales data yet, so there is nothing to compare with the sample spreadsheet. Ask the person who runs this server to load the sample into your company.",
        );
      }
      const skipped = result.spreadsheetRowsSkipped ? ` The spreadsheet total had to skip ${result.spreadsheetRowsSkipped} row(s) with several values in one cell.` : "";
      const summary =
        result.differencesTotal === 0
          ? `${result.title}: the spreadsheet and the normalized tables agree.`
          : `${result.title}: ${result.differencesTotal} difference(s) between the spreadsheet and the normalized tables.${skipped} ${result.anomaly}`;
      return {
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(result.differences, null, 2)}` }],
        structuredContent: { ...result },
      };
    },
  );

  return server;
}

// Created once when the Worker starts. It holds no request data: it only
// knows how to call the factory and speak Streamable HTTP at /mcp.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Where the 401 points clients to find our authorization server.
const RESOURCE_METADATA_URL = `${new URL(MCP_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp`;

// The protected MCP endpoint.
//
// requireMcpAuth reads the Authorization: Bearer token and checks its
// signature against our JWT keys, its issuer, its expiry and its audience,
// which must be exactly MCP_RESOURCE (a token made for any other server is
// refused). With no token, or a bad one, it answers 401 with
//   WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"
// which is how Claude and ChatGPT find our authorization server and start
// the sign-in.
//
// After that we build the caller's identity: user and company from the
// verified token, role from D1 right now. Tools read it with identityOf(ctx).
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = claims.sub;
    const orgId = claims.org_id;
    const clientId = claims.azp;
    if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
      // Every token we issue has these. One without them was not made by this
      // server's sign-in, so the client must sign in again.
      return jsonRpcError(401, "The access token does not name a user and a company. Sign in again.", {
        "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`,
      });
    }

    const role = await currentRole(userId, orgId);
    if (!role) {
      return jsonRpcError(403, "You are no longer a member of the company you connected with. Ask an admin to add you back, or reconnect and choose another company.");
    }

    const identity: Identity = { userId, orgId, role, clientId };
    const scope = typeof claims.scope === "string" ? claims.scope : "";
    const token = request.headers.get("Authorization")?.replace(/^\S+\s+/, "") ?? "";
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId,
        scopes: scope.split(" ").filter(Boolean),
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(MCP_RESOURCE),
        resourceMetadataUrl: RESOURCE_METADATA_URL,
        extra: { identity },
      },
    });
  },
  { resource: MCP_RESOURCE },
);

// The MCP handler adds CORS headers to the answers it gives, but a 401 or 403
// from the token check above never reaches it. Add the same
// Access-Control-Allow-Origin there, and expose WWW-Authenticate, so a
// browser-based client can read the challenge and start sign-in. "*" is safe
// here: /mcp only accepts a bearer token, never a cookie, and a browser never
// sends credentials to a "*" origin.
function withCors(response: Response): Response {
  if (response.headers.has("Access-Control-Allow-Origin")) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status, headers },
  );
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, OAuth (/api/auth/oauth2/authorize, /token,
    // /register), the JWT keys (/api/auth/jwks), and the discovery documents
    // MCP clients look for at the root:
    // - /.well-known/oauth-protected-resource (and .../mcp): names this
    //   server's resource and its authorization server (RFC 9728).
    // - /.well-known/oauth-authorization-server/api/auth and
    //   /.well-known/openid-configuration/api/auth: the authorization
    //   server's endpoints and what it supports (RFC 8414).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in, company and consent pages the OAuth flow sends people to.
    const page = servePage(request);
    if (page) return page;

    // /mcp needs a valid access token. Any other path gets a 404.
    if (pathname === "/mcp") {
      // A browser-based client (such as the MCP Inspector) first sends a CORS
      // preflight, which never carries a token. The MCP handler answers it,
      // after its own Origin check, so the real request can follow.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return withCors(await protectedMcp(request));
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
