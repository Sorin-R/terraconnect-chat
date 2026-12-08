import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role } from "@tc/shared";
import type { Sql } from "../db/index.js";
import type { TokenService } from "./auth.js";
import { forbidden, notFound, unauthorized } from "./errors.js";

export function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return undefined;
  return h.slice(7).trim();
}

export function agentAuth(tokens: TokenService) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const token = bearer(req);
    if (!token) throw unauthorized("Missing access token");
    try {
      const claims = await tokens.verifyAgent(token);
      req.userId = claims.sub;
    } catch {
      throw unauthorized("Invalid or expired access token");
    }
  };
}

const RANK: Record<Role, number> = { agent: 1, admin: 2, owner: 3 };

/** Returns the user's role in the workspace, or throws 404 (not a member) / 403 (role too low). */
export async function requireWorkspaceRole(sql: Sql, workspaceId: string, userId: string, min: Role = "agent"): Promise<Role> {
  const rows = await sql<{ role: Role }[]>`
    select role from memberships where workspace_id = ${workspaceId} and user_id = ${userId}`;
  if (rows.length === 0) throw notFound("Workspace not found");
  const role = rows[0]!.role;
  if (RANK[role] < RANK[min]) throw forbidden("Your role does not allow this");
  return role;
}

export async function siteWorkspace(sql: Sql, siteId: string): Promise<string> {
  const rows = await sql<{ workspace_id: string }[]>`select workspace_id from sites where id = ${siteId}`;
  if (rows.length === 0) throw notFound("Site not found");
  return rows[0]!.workspace_id;
}

export async function conversationWorkspace(sql: Sql, conversationId: string): Promise<{ workspaceId: string; siteId: string }> {
  const rows = await sql<{ workspace_id: string; site_id: string }[]>`
    select s.workspace_id, c.site_id from conversations c join sites s on s.id = c.site_id where c.id = ${conversationId}`;
  if (rows.length === 0) throw notFound("Conversation not found");
  return { workspaceId: rows[0]!.workspace_id, siteId: rows[0]!.site_id };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertUuid(id: string, what = "Not found"): void {
  if (!UUID_RE.test(id)) throw notFound(what);
}
