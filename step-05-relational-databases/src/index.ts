import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, MCP_RESOURCE } from "./auth";
import { currentRole, identityOf, type Identity } from "./identity";
import { servePage } from "./pages";

// Step 05 replaces the step 02 to 04 KV notes with sales data in Neon
// Postgres. The sales tools arrive once the schema exists; the database
// connection lives in src/db.ts.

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
