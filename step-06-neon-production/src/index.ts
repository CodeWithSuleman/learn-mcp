import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, MCP_RESOURCE } from "./auth";
import { currentRole, identityOf, type Identity } from "./identity";
import { servePage } from "./pages";
import { UnknownOutcomeError } from "./db";
import { logFailure } from "./log";
import { forTenant } from "./tenant";
import { createOrder, OrderError, todayInPakistan } from "./create-order";
import { CursorError, listOrders, salesSummary, SUMMARY_GROUPS } from "./orders";
import {
  answerQuestion,
  compareDesigns,
  COMPARISON_NAMES,
  COMPARISONS,
  describeSchema,
  PKR,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";

// Step 05 replaces the step 02 to 04 KV notes with sales data in Neon
// Postgres (src/db.ts connects, src/sales.ts holds the fixed queries).
// Step 06 adds list_orders and get_sales_summary (src/orders.ts),
// and create_order (src/create-order.ts), the only sales tool that writes.
// No sales tool takes SQL, and each only ever sees the caller's own company,
// taken from the verified token: forTenant (src/tenant.ts) sets it for the
// row-level security policies, and every query filters on it as well.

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
const PAGE_LIMIT_ERROR = "limit must be a whole number from 1 to 50";
const SUMMARY_LIMIT_ERROR = "limit must be a whole number from 1 to 24";

const EMAIL_ERROR = "customerEmail must be a full email address, such as orders@example.com";
const PRODUCT_ERROR = "product must be a product's name, 1 to 120 characters";
const ITEMS_ERROR = "items must list 1 to 50 products, each with a quantity";

const wholeNumber = (error: string, max: number) => z.number({ error }).int({ error }).min(1, { error }).max(max, { error });
const filterText = (name: string) => {
  const error = `${name} must be 1 to 120 characters`;
  return z.string({ error }).trim().min(1, { error }).max(120, { error }).optional();
};

const questionList = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].description}`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name}: ${COMPARISONS[name].description}`).join("; ");

// A database failure the model can act on. The log gets the tool, the company
// and the error code, never a row (src/log.ts). The model gets none of it.
function databaseError(tool: string, ctx: Parameters<typeof identityOf>[0], error: unknown) {
  logFailure(`${tool} failed`, error, identityOf(ctx).orgId);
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
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });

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
        logFailure("list_company_members failed", error, orgId);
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
      let tables;
      try {
        tables = await forTenant(ctx, (db, orgId) => describeSchema(db, orgId));
      } catch (error) {
        return databaseError("describe_schema", ctx, error);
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
        `Answers one of ten fixed business questions about the user's company's sales, with amounts in Pakistani rupees (PKR). Use it whenever the user asks about revenue, best sellers, customers, categories, cities, order values, price changes or slow-moving products. For plain totals by month, product or customer use get_sales_summary instead, and for the orders themselves use list_orders. Pick the closest question; you cannot send SQL. Optionally narrow it to a date range (from and to, inclusive) and, for top lists, a limit. If no question fits, say so instead of guessing. The questions: ${questionList}.`,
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
        mayBeCutOff: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }, ctx) => {
      let answer;
      try {
        answer = await forTenant(ctx, (db, orgId) => answerQuestion(db, orgId, question, { from, to, limit }));
      } catch (error) {
        return databaseError("answer_business_question", ctx, error);
      }
      // The range actually applied (inactive_customers ignores a start date).
      const range = answer.from || answer.to ? ` from ${answer.from ?? "the start"} to ${answer.to ?? "the latest order"}` : "";
      const summary =
        answer.rows.length === 0
          ? `${answer.title}${range}: nothing found. The company may have no sales in this range, or no sales data yet.`
          : `${answer.title}${range} (${answer.rows.length} row(s)${answer.mayBeCutOff ? ", there may be more that are not shown" : ""}, amounts in PKR).`;
      return {
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(answer.rows, null, 2)}` }],
        structuredContent: { ...answer },
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the user's company's orders, newest first, one page at a time: order number, date, customer (name, email, city), how many different products and units it has, and its total in Pakistani rupees (PKR). Use it when the user wants to see or find orders. Filter by date range, customer or product; filters combine. If nextCursor is not null there are more orders: to get them, call again with the SAME filters and that cursor. Don't page through everything to add up sales; use get_sales_summary for totals.",
      inputSchema: z
        .object({
          from: z.iso.date({ error: DATE_ERROR }).optional().describe("First order date to include, for example 2026-01-01."),
          to: z.iso.date({ error: DATE_ERROR }).optional().describe("Last order date to include, for example 2026-06-30."),
          customer: filterText("customer").describe("Part of the customer's name, or their whole email address. Upper and lower case don't matter."),
          product: filterText("product").describe("Part of a product's name. Keeps orders with that product on them; the total is still for the whole order."),
          limit: wholeNumber(PAGE_LIMIT_ERROR, 50).default(20).describe("Orders per page, from 1 to 50. Defaults to 20."),
          cursor: z.string().min(1).max(500).optional().describe("nextCursor from the previous page. Leave it out for the first page."),
        })
        .refine((v) => !v.from || !v.to || v.from <= v.to, { error: "from must be on or before to" }),
      outputSchema: z.object({
        currency: z.string(),
        orders: z.array(
          z.object({
            orderNumber: z.string(),
            date: z.string(),
            customer: z.string(),
            customerEmail: z.string(),
            city: z.string(),
            products: z.number(),
            units: z.number(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor, ...filters }, ctx) => {
      let page;
      try {
        page = await forTenant(ctx, (db, orgId) => listOrders(db, orgId, filters, { limit, cursor }));
      } catch (error) {
        if (error instanceof CursorError) return toolError(error.message);
        return databaseError("list_orders", ctx, error);
      }
      const summary =
        page.orders.length === 0
          ? "No orders found. Check the filters, or leave some out."
          : `${page.orders.length} order(s), newest first, amounts in PKR. ${page.nextCursor ? "There are more: call again with the same filters and nextCursor." : "This is the last page."}`;
      const result = { currency: PKR, ...page };
      return {
        // Not indented: a page of 50 orders should stay small.
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(page)}` }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Adds up the user's company's sales by month, product or customer, with amounts in Pakistani rupees (PKR). Use it when the user asks for totals, a breakdown or a trend, instead of adding up orders from list_orders. Products and customers come highest revenue first, months oldest first. It also returns the total for the whole date range, and otherRevenue for the groups it left out. Optionally narrow it to a date range (from and to, inclusive).",
      inputSchema: z
        .object({
          groupBy: z.enum(SUMMARY_GROUPS, { error: `groupBy must be one of: ${SUMMARY_GROUPS.join(", ")}` }),
          from: z.iso.date({ error: DATE_ERROR }).optional().describe("First day to include, for example 2026-01-01."),
          to: z.iso.date({ error: DATE_ERROR }).optional().describe("Last day to include, for example 2026-06-30."),
          limit: wholeNumber(SUMMARY_LIMIT_ERROR, 24)
            .default(12)
            .describe("How many rows to return, from 1 to 24. Defaults to 12. For months it keeps the most recent ones."),
        })
        .refine((v) => !v.from || !v.to || v.from <= v.to, { error: "from must be on or before to" }),
      outputSchema: z.object({
        currency: z.string(),
        groupBy: z.enum(SUMMARY_GROUPS),
        from: z.string().nullable(),
        to: z.string().nullable(),
        totalOrders: z.number(),
        totalRevenue: z.number(),
        rows: z.array(
          z.object({
            name: z.string(),
            city: z.string().nullable(),
            orders: z.number().nullable(),
            units: z.number().nullable(),
            revenue: z.number(),
          }),
        ),
        moreRows: z.boolean(),
        otherRevenue: z.number(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (options, ctx) => {
      let summary;
      try {
        summary = await forTenant(ctx, (db, orgId) => salesSummary(db, orgId, options));
      } catch (error) {
        return databaseError("get_sales_summary", ctx, error);
      }
      const text =
        summary.rows.length === 0
          ? "No sales found. The company may have no sales in this range, or no sales data yet."
          : `Sales by ${summary.groupBy}: ${summary.totalOrders} order(s), ${summary.totalRevenue} PKR in total. ${
              summary.moreRows ? `Showing ${summary.rows.length} rows; the rest add up to ${summary.otherRevenue} PKR.` : "Every row is shown."
            }`;
      return {
        content: [{ type: "text", text: `${text}\n${JSON.stringify(summary.rows)}` }],
        structuredContent: { currency: PKR, ...summary },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Saves ONE new sales order for one of the user's company's existing customers. It changes real data: call it only when the user asks to create or record an order, and not to give a quote. Give the customer's email and each product's full name with a quantity; if you don't know the email, find it with list_orders, and never guess it. The server picks the order number, the next one in this company whatever the order dates, so it can jump past the newest order in list_orders. It uses today's list price, so you can't set a price. Every call saves another order, so don't repeat a call that worked. If it returns an error, the message says what to fix. It returns the saved order with its number, prices and total in Pakistani rupees (PKR); show these to the user.",
      // strict: an extra field such as unitPrice is refused instead of ignored,
      // so nobody believes a price they sent was used.
      inputSchema: z
        .object({
          customerEmail: z
            .string({ error: EMAIL_ERROR })
            .trim()
            .max(254, { error: EMAIL_ERROR })
            .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, { error: EMAIL_ERROR })
            .describe("The customer's whole email address, exactly as list_orders shows it."),
          date: z.iso
            .date({ error: DATE_ERROR })
            .refine((d) => d >= "2000-01-01", { error: "date must be 2000-01-01 or later" })
            .optional()
            .describe("The order date, for example 2026-12-23. Not in the future. Leave it out for today."),
          items: z
            .array(
              z
                .object({
                  product: z
                    .string({ error: PRODUCT_ERROR })
                    .trim()
                    .min(1, { error: PRODUCT_ERROR })
                    .max(120, { error: PRODUCT_ERROR })
                    .describe("The product's full name, for example Basmati Rice 5kg."),
                  quantity: wholeNumber("quantity must be a whole number from 1 to 100000", 100_000).describe("How many units, from 1 to 100000."),
                })
                .strict(),
              { error: ITEMS_ERROR },
            )
            .min(1, { error: ITEMS_ERROR })
            .max(50, { error: ITEMS_ERROR })
            .describe("The order's lines, from 1 to 50. List each product once."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        orderNumber: z.string(),
        date: z.string(),
        customer: z.string(),
        customerEmail: z.string(),
        city: z.string(),
        items: z.array(z.object({ product: z.string(), quantity: z.number(), unitPrice: z.number(), lineTotal: z.number() })),
        total: z.number(),
      }),
      // It writes, but only adds: nothing is changed or deleted. Calling it
      // twice makes two orders, so it is not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customerEmail, date, items }, ctx) => {
      let order;
      try {
        order = await forTenant(
          ctx,
          (db, orgId) => createOrder(db, orgId, { customerEmail, date: date ?? todayInPakistan(), items }),
          { write: true },
        );
      } catch (error) {
        if (error instanceof OrderError) return toolError(`The order was not saved. ${error.message}`);
        logFailure("create_order failed", error, identityOf(ctx).orgId);
        if (error instanceof UnknownOutcomeError) {
          return toolError("The connection failed while saving, so the order may or may not have been saved. Look for it with list_orders before trying again.");
        }
        return toolError("The order was not saved, because the sales database is temporarily unavailable. Try again in a moment.");
      }
      const text = `Saved order ${order.orderNumber} for ${order.customer}, dated ${order.date}: ${order.items.length} product(s), ${order.total} PKR in total.`;
      return {
        content: [{ type: "text", text: `${text}\n${JSON.stringify(order.items)}` }],
        structuredContent: { currency: PKR, ...order },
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
      let result;
      try {
        result = await forTenant(ctx, (db, orgId) => compareDesigns(db, orgId, question));
      } catch (error) {
        return databaseError("compare_designs", ctx, error);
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
