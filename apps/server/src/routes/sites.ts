import type { FastifyInstance } from "fastify";
import { createSiteSchema, updateSiteSchema, type SiteDTO, type SiteSettings } from "@tc/shared";
import { agentAuth, assertUuid, requireWorkspaceRole, siteWorkspace } from "../lib/access.js";
import { newSiteKey } from "../lib/auth.js";
import { notFound } from "../lib/errors.js";

interface SiteRow {
  id: string;
  workspace_id: string;
  name: string;
  site_key: string;
  allowed_domains: string[];
  settings: SiteSettings;
  created_at: Date;
}

export const toSiteDTO = (r: SiteRow): SiteDTO => ({
  id: r.id,
  workspaceId: r.workspace_id,
  name: r.name,
  siteKey: r.site_key,
  allowedDomains: r.allowed_domains,
  settings: r.settings,
  createdAt: r.created_at.toISOString(),
});

export async function siteRoutes(app: FastifyInstance) {
  const { sql, tokens, config } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/sites", async (req) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "agent");
    const rows = await sql<SiteRow[]>`select * from sites where workspace_id = ${req.params.wid} order by created_at`;
    return rows.map(toSiteDTO);
  });

  app.post<{ Params: { wid: string } }>("/workspaces/:wid/sites", async (req, reply) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const body = createSiteSchema.parse(req.body);
    const [row] = await sql<SiteRow[]>`
      insert into sites (workspace_id, name, site_key, allowed_domains, settings)
      values (${req.params.wid}, ${body.name}, ${newSiteKey()}, ${body.allowedDomains}, ${sql.json(body.settings)})
      returning *`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${req.params.wid}, ${req.userId!}, 'site.created', ${sql.json({ siteId: row!.id })})`;
    reply.code(201);
    return toSiteDTO(row!);
  });

  app.get<{ Params: { id: string } }>("/sites/:id", async (req) => {
    assertUuid(req.params.id, "Site not found");
    const wid = await siteWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, wid, req.userId!, "agent");
    const [row] = await sql<SiteRow[]>`select * from sites where id = ${req.params.id}`;
    return { ...toSiteDTO(row!), embedCode: embedCode(config.PUBLIC_URL, row!.site_key) };
  });

  app.patch<{ Params: { id: string } }>("/sites/:id", async (req) => {
    assertUuid(req.params.id, "Site not found");
    const wid = await siteWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, wid, req.userId!, "admin");
    const body = updateSiteSchema.parse(req.body);
    // Merged by the database, so two people saving different settings at once don't undo each other.
    const [row] = await sql<SiteRow[]>`
      update sites set
        name = coalesce(${body.name ?? null}, name),
        allowed_domains = coalesce(${body.allowedDomains ?? null}::text[], allowed_domains),
        settings = settings || ${sql.json(body.settings ?? {})}
      where id = ${req.params.id} returning *`;
    if (!row) throw notFound("Site not found");
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${wid}, ${req.userId!}, 'site.updated', ${sql.json({ siteId: req.params.id })})`;
    return toSiteDTO(row);
  });

  /** New site key: the old snippet stops working, so every install must be updated. */
  app.post<{ Params: { id: string } }>("/sites/:id/rotate-key", async (req) => {
    assertUuid(req.params.id, "Site not found");
    const wid = await siteWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, wid, req.userId!, "admin");
    const [row] = await sql<SiteRow[]>`update sites set site_key = ${newSiteKey()} where id = ${req.params.id} returning *`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${wid}, ${req.userId!}, 'site.key_rotated', ${sql.json({ siteId: req.params.id })})`;
    return toSiteDTO(row!);
  });

  app.delete<{ Params: { id: string } }>("/sites/:id", async (req) => {
    assertUuid(req.params.id, "Site not found");
    const wid = await siteWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, wid, req.userId!, "owner");
    await sql`delete from sites where id = ${req.params.id}`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${wid}, ${req.userId!}, 'site.deleted', ${sql.json({ siteId: req.params.id })})`;
    return { ok: true };
  });
}

export function embedCode(publicUrl: string, siteKey: string): string {
  return `<script src="${publicUrl.replace(/\/$/, "")}/widget.js" data-site="${siteKey}" async></script>`;
}
