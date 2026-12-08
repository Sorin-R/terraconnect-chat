import type { FastifyInstance } from "fastify";
import { createMemberSchema, ROLES } from "@tc/shared";
import { z } from "zod";
import { agentAuth, assertUuid, requireWorkspaceRole } from "../lib/access.js";
import { hashPassword } from "../lib/auth.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";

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
    const existing = await sql<{ id: string }[]>`select id from users where email = ${body.email}`;
    let userId = existing[0]?.id;
    if (!userId) {
      const [u] = await sql<{ id: string }[]>`
        insert into users (email, name, password_hash) values (${body.email}, ${body.name}, ${await hashPassword(body.password)})
        returning id`;
      userId = u!.id;
    }
    const added = await sql`
      insert into memberships (workspace_id, user_id, role) values (${req.params.wid}, ${userId}, ${body.role})
      on conflict do nothing returning user_id`;
    if (!added.length) throw conflict("This person is already a member");
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${req.params.wid}, ${req.userId!}, 'member.added', ${sql.json({ userId, role: body.role })})`;
    reply.code(201);
    return { id: userId, email: body.email, role: body.role };
  });

  const roleSchema = z.object({ role: z.enum(ROLES) });

  app.patch<{ Params: { wid: string; uid: string } }>("/workspaces/:wid/members/:uid", async (req) => {
    assertUuid(req.params.wid);
    assertUuid(req.params.uid);
    const myRole = await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const { role } = roleSchema.parse(req.body);
    if (role === "owner" && myRole !== "owner") throw forbidden("Only an owner can make someone an owner");
    const [target] = await sql<{ role: string }[]>`
      select role from memberships where workspace_id = ${req.params.wid} and user_id = ${req.params.uid}`;
    if (!target) throw notFound("Member not found");
    if (target.role === "owner" && myRole !== "owner") throw forbidden("Only an owner can change an owner");
    if (target.role === "owner" && role !== "owner") await assertAnotherOwner(req.params.wid, req.params.uid);
    await sql`update memberships set role = ${role} where workspace_id = ${req.params.wid} and user_id = ${req.params.uid}`;
    return { ok: true };
  });

  app.delete<{ Params: { wid: string; uid: string } }>("/workspaces/:wid/members/:uid", async (req) => {
    assertUuid(req.params.wid);
    assertUuid(req.params.uid);
    const myRole = await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const [target] = await sql<{ role: string }[]>`
      select role from memberships where workspace_id = ${req.params.wid} and user_id = ${req.params.uid}`;
    if (!target) throw notFound("Member not found");
    if (target.role === "owner") {
      if (myRole !== "owner") throw forbidden("Only an owner can remove an owner");
      await assertAnotherOwner(req.params.wid, req.params.uid);
    }
    await sql`delete from memberships where workspace_id = ${req.params.wid} and user_id = ${req.params.uid}`;
    await sql`update conversations set assignee_id = null
      where assignee_id = ${req.params.uid} and site_id in (select id from sites where workspace_id = ${req.params.wid})`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${req.params.wid}, ${req.userId!}, 'member.removed', ${sql.json({ userId: req.params.uid })})`;
    return { ok: true };
  });

  async function assertAnotherOwner(wid: string, uid: string) {
    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::int as count from memberships where workspace_id = ${wid} and role = 'owner' and user_id <> ${uid}`;
    if (count === 0) throw badRequest("A workspace needs at least one owner");
  }
}
