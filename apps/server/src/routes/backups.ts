import type { FastifyInstance } from "fastify";
import { agentAuth } from "../lib/access.js";
import { forbidden, notFound } from "../lib/errors.js";

/**
 * Whole-database backups. A backup holds every workspace, so only the platform owner may use these:
 * the owner of the first workspace created on this server.
 */
export async function backupRoutes(app: FastifyInstance) {
  const { sql, tokens, backups } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));
  app.addHook("preHandler", async (req) => {
    const [row] = await sql<{ user_id: string }[]>`
      select m.user_id from memberships m join workspaces w on w.id = m.workspace_id
      where m.role = 'owner' order by w.created_at, m.created_at limit 1`;
    if (!row || row.user_id !== req.userId) throw forbidden("Only the owner can manage backups");
  });

  app.get("/backups", async () => ({ backups: await backups.list() }));

  app.post("/backups", async (req) => {
    const b = await backups.create("manual");
    await sql`insert into audit_log (user_id, action, data) values (${req.userId!}, 'backup.created', ${sql.json({ name: b.name })})`;
    return b;
  });

  app.get<{ Params: { name: string } }>("/backups/:name", async (req, reply) => {
    const { name } = req.params;
    if (!backups.isValidName(name) || !(await backups.list()).some((b) => b.name === name)) throw notFound("Backup not found");
    await sql`insert into audit_log (user_id, action, data) values (${req.userId!}, 'backup.downloaded', ${sql.json({ name })})`;
    reply.header("content-type", "application/octet-stream");
    reply.header("content-disposition", `attachment; filename="${name}"`);
    reply.header("cache-control", "no-store");
    return reply.send(backups.stream(name));
  });

  app.delete<{ Params: { name: string } }>("/backups/:name", async (req) => {
    const { name } = req.params;
    if (!backups.isValidName(name)) throw notFound("Backup not found");
    await backups.remove(name);
    await sql`insert into audit_log (user_id, action, data) values (${req.userId!}, 'backup.deleted', ${sql.json({ name })})`;
    return { ok: true };
  });
}
