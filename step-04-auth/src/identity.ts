import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { NoteOwner } from "./notes";

// Who is calling, for one /mcp request.
// - userId and orgId come only from the verified access token: the user who
//   signed in, and the company they chose when they connected.
// - role is looked up in D1's member table on every request, so a removal or
//   a demotion takes effect on the very next call.
// No tool, resource or prompt ever takes a user or company ID as input.
export type Role = "admin" | "member";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
  clientId: string;
}

// The user's current role in the company, or null if they are no longer a member.
export async function currentRole(userId: string, orgId: string): Promise<Role | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (row?.role === "admin" || row?.role === "member") return row.role;
  return null;
}

// Reads the caller from a tool, resource or prompt handler's context. /mcp
// puts the identity on authInfo.extra after checking the token and the role
// (src/index.ts), so it is always there for a request that reached a handler.
export function identityOf(ctx: { http?: { authInfo?: AuthInfo } }): Identity {
  const identity = ctx.http?.authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("No signed-in user on this request");
  return identity;
}

// The owner of the notes a request may see and change: the caller's company
// and user, and nothing else.
export function noteOwnerOf(ctx: { http?: { authInfo?: AuthInfo } }): NoteOwner {
  const { orgId, userId } = identityOf(ctx);
  return { orgId, userId };
}
