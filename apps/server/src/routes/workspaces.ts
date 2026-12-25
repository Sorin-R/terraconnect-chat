import type { FastifyInstance } from "fastify";
import { createMemberSchema, ROLES, type Role } from "@tc/shared";
import { z } from "zod";
import { agentAuth, assertUuid, requireWorkspaceRole } from "../lib/access.js";
import type { Db } from "../db/index.js";
import { hashPassword } from "../lib/auth.js";
import { badRequest, conflict, forbidden, isUniqueViolation, notFound } from "../lib/errors.js";
import { joinWorkspace, leaveWorkspace } from "../services/chat.js";

export async function workspaceRoutes(app: FastifyInstance) {
  const { sql, tokens } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/members", async (req) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "agent");
    return sql`
      select u.id, u.email, u.name, m.role, m.created_at as "joinedAt"
      from memberships m join users u on u.id = m.user_id
      where m.workspace_id = ${req.params.wid} order by m.created_at`;
  });

  /**
   * Add a team member. If the email already has an account, it is added to this workspace
   * (password ignored); otherwise a new account is created with the given starting password.
   */
  app.post<{ Params: { wid: string } }>("/workspaces/:wid/members", async (req, reply) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const body = createMemberSchema.parse(req.body);
    const wid = req.params.wid;
    const [existing] = await sql<{ id: string }[]>`select id from users where email = ${body.email}`;
    const passwordHash = existing ? null : await hashPassword(body.password);
    try {
      const userId = await sql.begin(async (tx) => {
        let id = existing?.id;
        if (!id) {
          const [u] = await tx<{ id: string }[]>`
            insert into users (email, name, password_hash) values (${body.email}, ${body.name}, ${passwordHash}) returning id`;
          id = u!.id;
        }
        const added = await tx`
          insert into memberships (workspace_id, user_id, role) values (${wid}, ${id}, ${body.role})
          on conflict do nothing returning user_id`;
        if (!added.length) throw conflict("This person is already a member");
        await tx`insert into audit_log (workspace_id, user_id, action, data)
          values (${wid}, ${req.userId!}, 'member.added', ${tx.json({ userId: id, role: body.role })})`;
        return id;
      });
      joinWorkspace(app.ctx.io, userId, wid);
      reply.code(201);
      return { id: userId, email: body.email, role: body.role };
    } catch (err) {
      // Two admins added the same new person at the same moment.
      if (isUniqueViolation(err)) throw conflict("This person was just added. Reload the page.");
      throw err;
    }
  });

  const roleSchema = z.object({ role: z.enum(ROLES) });

  app.patch<{ Params: { wid: string; uid: string } }>("/workspaces/:wid/members/:uid", async (req) => {
    assertUuid(req.params.wid);
    assertUuid(req.params.uid);
    const myRole = await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const { role } = roleSchema.parse(req.body);
    if (role === "owner" && myRole !== "owner") throw forbidden("Only an owner can make someone an owner");
    const { wid, uid } = req.params;
    await sql.begin(async (tx) => {
      const target = await lockMember(tx, wid, uid);
      if (target === "owner" && myRole !== "owner") throw forbidden("Only an owner can change an owner");
      if (target === "owner" && role !== "owner") await assertAnotherOwner(tx, wid, uid);
      await tx`update memberships set role = ${role} where workspace_id = ${wid} and user_id = ${uid}`;
      await tx`insert into audit_log (workspace_id, user_id, action, data)
        values (${wid}, ${req.userId!}, 'member.role_changed', ${tx.json({ userId: uid, from: target, to: role })})`;
    });
    return { ok: true };
  });

  app.delete<{ Params: { wid: string; uid: string } }>("/workspaces/:wid/members/:uid", async (req) => {
    assertUuid(req.params.wid);
    assertUuid(req.params.uid);
    const myRole = await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const { wid, uid } = req.params;
    await sql.begin(async (tx) => {
      const target = await lockMember(tx, wid, uid);
      if (target === "owner") {
        if (myRole !== "owner") throw forbidden("Only an owner can remove an owner");
        await assertAnotherOwner(tx, wid, uid);
      }
      await tx`delete from memberships where workspace_id = ${wid} and user_id = ${uid}`;
      await tx`update conversations set assignee_id = null
        where assignee_id = ${uid} and site_id in (select id from sites where workspace_id = ${wid})`;
      await tx`insert into audit_log (workspace_id, user_id, action, data)
        values (${wid}, ${req.userId!}, 'member.removed', ${tx.json({ userId: uid })})`;
    });
    // Their open console or phone stops receiving this workspace's chats straight away.
    leaveWorkspace(app.ctx.io, uid, wid);
    return { ok: true };
  });
}

/** Locks the workspace's member list for this transaction (so two owners can't demote each other at once) and returns the member's role. */
async function lockMember(tx: Db, wid: string, uid: string): Promise<Role> {
  await tx`select 1 from workspaces where id = ${wid} for update`;
  const [target] = await tx<{ role: Role }[]>`select role from memberships where workspace_id = ${wid} and user_id = ${uid}`;
  if (!target) throw notFound("Member not found");
  return target.role;
}

async function assertAnotherOwner(tx: Db, wid: string, uid: string) {
  const [{ count }] = await tx<[{ count: number }]>`
    select count(*)::int as count from memberships where workspace_id = ${wid} and role = 'owner' and user_id <> ${uid}`;
  if (count === 0) throw badRequest("A workspace needs at least one owner");
}
