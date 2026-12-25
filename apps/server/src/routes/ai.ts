import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { agentAuth, assertUuid, requireWorkspaceRole, siteWorkspace } from "../lib/access.js";
import { badRequest, errorMessage, notFound } from "../lib/errors.js";
import { getSiteAi, loadProvider } from "../ai/config.js";
import { previewAnswer } from "../ai/engine.js";
import { indexInBackground, kbDeps as kbDepsOf, searchKb } from "../ai/kb.js";
import { chat, embed } from "../ai/llm.js";
import { PROVIDER_KINDS, PROVIDER_PRESETS, presetFor } from "../ai/providers.js";
import { isPublicHost, safeFetchText } from "../ai/safe-fetch.js";
import { getSkill, saveSkill } from "../ai/skill.js";
import { sitemapUrls } from "../ai/text.js";
import { extractFileText, MAX_UPLOAD_BYTES } from "../ai/extract.js";

const httpUrl = z.string().trim().url().regex(/^https?:\/\//i, "Use an http:// or https:// address");

const providerSchema = z.object({
  kind: z.enum(PROVIDER_KINDS),
  label: z.string().trim().min(1).max(80).optional(),
  baseUrl: httpUrl.max(300).optional(),
  apiKey: z.string().trim().min(8).max(500),
});

const aiSchema = z.object({
  enabled: z.boolean(),
  providerId: z.string().uuid().nullable(),
  model: z.string().trim().max(200).nullable(),
  temperature: z.number().min(0).max(1.5).default(0.3),
  maxTokens: z.number().int().min(50).max(4000).default(600),
  fallbacks: z.array(z.object({ providerId: z.string().uuid(), model: z.string().trim().min(1).max(200) })).max(4).default([]),
  embeddingProviderId: z.string().uuid().nullable(),
  embeddingModel: z.string().trim().max(200).nullable(),
  monthlyTokenBudget: z.number().int().min(0).max(2_000_000_000).nullable(),
  insightsEnabled: z.boolean().default(true),
});

const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), title: z.string().trim().min(1).max(300), content: z.string().trim().min(1).max(200_000) }),
  z.object({ kind: z.literal("qa"), question: z.string().trim().min(1).max(1000), answer: z.string().trim().min(1).max(10_000) }),
  z.object({ kind: z.literal("url"), url: httpUrl.max(2000) }),
  z.object({ kind: z.literal("sitemap"), url: httpUrl.max(2000), limit: z.number().int().min(1).max(500).default(200) }),
]);

export async function aiRoutes(app: FastifyInstance) {
  const { sql, tokens, box, config } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));
  const kbDeps = kbDepsOf(app);

  async function siteAccess(siteId: string, userId: string, min: "agent" | "admin") {
    assertUuid(siteId, "Site not found");
    const wid = await siteWorkspace(sql, siteId);
    await requireWorkspaceRole(sql, wid, userId, min);
    return wid;
  }

  async function assertProviderInWorkspace(providerId: string | null, wid: string) {
    if (!providerId) return;
    const [p] = await sql`select 1 from llm_providers where id = ${providerId} and workspace_id = ${wid}`;
    if (!p) throw badRequest("That provider does not belong to this workspace");
  }

  // ---------- Providers (API keys) ----------
  app.get("/llm/presets", async () => PROVIDER_PRESETS);

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/llm-providers", async (req) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    return sql`select id, kind, label, base_url as "baseUrl", api_key_last4 as "keyLast4", created_at as "createdAt"
      from llm_providers where workspace_id = ${req.params.wid} order by created_at`;
  });

  app.post<{ Params: { wid: string } }>("/workspaces/:wid/llm-providers", async (req, reply) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const body = providerSchema.parse(req.body);
    const preset = presetFor(body.kind);
    const baseUrl = body.baseUrl ?? preset.baseUrl;
    if (!baseUrl) throw badRequest("Enter the provider's base URL");
    // On your own server a model on the local network (such as Ollama) is fine. Where strangers can sign up it isn't.
    if (config.ALLOW_SIGNUP && body.baseUrl && !(await isPublicHost(new URL(baseUrl).hostname))) throw badRequest("That address is not allowed");
    const [row] = await sql<{ id: string }[]>`
      insert into llm_providers (workspace_id, kind, label, base_url, api_key_enc, api_key_last4)
      values (${req.params.wid}, ${body.kind}, ${body.label ?? preset.label}, ${baseUrl}, ${box.seal(body.apiKey)}, ${body.apiKey.slice(-4)})
      returning id`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${req.params.wid}, ${req.userId!}, 'llm_provider.added', ${sql.json({ id: row!.id, kind: body.kind })})`;
    reply.code(201);
    return { id: row!.id, kind: body.kind, label: body.label ?? preset.label, baseUrl, keyLast4: body.apiKey.slice(-4) };
  });

  app.delete<{ Params: { id: string } }>("/llm-providers/:id", async (req) => {
    assertUuid(req.params.id, "Provider not found");
    const [p] = await sql<{ workspace_id: string }[]>`select workspace_id from llm_providers where id = ${req.params.id}`;
    if (!p) throw notFound("Provider not found");
    await requireWorkspaceRole(sql, p.workspace_id, req.userId!, "admin");
    await sql`delete from llm_providers where id = ${req.params.id}`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${p.workspace_id}, ${req.userId!}, 'llm_provider.removed', ${sql.json({ id: req.params.id })})`;
    return { ok: true };
  });

  /** Sends a tiny prompt (or embedding) to check the key and model before using them. */
  app.post<{ Params: { id: string } }>("/llm-providers/:id/test", async (req) => {
    assertUuid(req.params.id, "Provider not found");
    const { model, embedding } = z.object({ model: z.string().trim().min(1).max(200), embedding: z.boolean().default(false) }).parse(req.body);
    const [p] = await sql<{ workspace_id: string }[]>`select workspace_id from llm_providers where id = ${req.params.id}`;
    if (!p) throw notFound("Provider not found");
    await requireWorkspaceRole(sql, p.workspace_id, req.userId!, "admin");
    const started = Date.now();
    try {
      const conn = await loadProvider(sql, box, req.params.id);
      if (!conn) throw new Error("This provider was just removed");
      if (embedding) {
        const { vectors } = await embed(conn, model, ["test"], AbortSignal.timeout(20_000));
        return { ok: true, latencyMs: Date.now() - started, dimensions: vectors[0]?.length ?? 0 };
      }
      const res = await chat(conn, {
        model,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
        maxTokens: 10,
        signal: AbortSignal.timeout(20_000),
      });
      return { ok: true, latencyMs: Date.now() - started, reply: res.text.slice(0, 100) };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: errorMessage(err).slice(0, 300) };
    }
  });

  // ---------- Per-site AI settings ----------
  app.get<{ Params: { id: string } }>("/sites/:id/ai", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    return getSiteAi(sql, req.params.id);
  });

  app.put<{ Params: { id: string } }>("/sites/:id/ai", async (req) => {
    const wid = await siteAccess(req.params.id, req.userId!, "admin");
    const b = aiSchema.parse(req.body);
    await assertProviderInWorkspace(b.providerId, wid);
    await assertProviderInWorkspace(b.embeddingProviderId, wid);
    for (const f of b.fallbacks) await assertProviderInWorkspace(f.providerId, wid);
    if (b.enabled && (!b.providerId || !b.model)) throw badRequest("Choose a provider and a model before switching the AI on");
    const prev = await getSiteAi(sql, req.params.id);
    await sql`
      insert into site_ai (site_id, enabled, provider_id, model, temperature, max_tokens, fallbacks, embedding_provider_id, embedding_model, monthly_token_budget, insights_enabled, updated_at)
      values (${req.params.id}, ${b.enabled}, ${b.providerId}, ${b.model}, ${b.temperature}, ${b.maxTokens}, ${sql.json(b.fallbacks)},
        ${b.embeddingProviderId}, ${b.embeddingModel}, ${b.monthlyTokenBudget}, ${b.insightsEnabled}, now())
      on conflict (site_id) do update set enabled = excluded.enabled, provider_id = excluded.provider_id, model = excluded.model,
        temperature = excluded.temperature, max_tokens = excluded.max_tokens, fallbacks = excluded.fallbacks,
        embedding_provider_id = excluded.embedding_provider_id, embedding_model = excluded.embedding_model,
        monthly_token_budget = excluded.monthly_token_budget, insights_enabled = excluded.insights_enabled, updated_at = now()`;
    await sql`insert into audit_log (workspace_id, user_id, action, data)
      values (${wid}, ${req.userId!}, 'site_ai.updated', ${sql.json({ siteId: req.params.id, enabled: b.enabled })})`;
    // A new embedding model means old vectors no longer match: re-index everything.
    if (prev.embeddingModel !== b.embeddingModel || prev.embeddingProviderId !== b.embeddingProviderId) {
      const sources = await sql<{ id: string }[]>`select id from kb_sources where site_id = ${req.params.id}`;
      indexInBackground(kbDeps, sources.map((s) => s.id));
    }
    return getSiteAi(sql, req.params.id);
  });

  // ---------- Skill ----------
  app.get<{ Params: { id: string } }>("/sites/:id/skill", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    return getSkill(sql, req.params.id);
  });

  app.put<{ Params: { id: string } }>("/sites/:id/skill", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const { content } = z.object({ content: z.string().trim().min(20).max(40_000) }).parse(req.body);
    const version = await saveSkill(sql, req.params.id, content, req.userId!);
    return { content, version };
  });

  app.get<{ Params: { id: string } }>("/sites/:id/skill/versions", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    return sql`select v.version, v.content, v.created_at as "createdAt", u.name as "author"
      from skill_versions v left join users u on u.id = v.created_by
      where v.site_id = ${req.params.id} order by v.version desc limit 50`;
  });

  // ---------- Knowledge base ----------
  app.get<{ Params: { id: string } }>("/sites/:id/kb/sources", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    return sql`select id, kind, title, url, status, error, chunk_count as "chunkCount", last_indexed_at as "lastIndexedAt", created_at as "createdAt",
        case when kind = 'qa' then content else null end as answer, file_name as "fileName", updated_at as "updatedAt"
      from kb_sources where site_id = ${req.params.id} order by created_at desc`;
  });

  app.post<{ Params: { id: string } }>("/sites/:id/kb/sources", async (req, reply) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const b = sourceSchema.parse(req.body);
    let rows: { id: string }[] = [];
    if (b.kind === "text") {
      rows = await sql`insert into kb_sources (site_id, kind, title, content) values (${req.params.id}, 'text', ${b.title}, ${b.content}) returning id`;
    } else if (b.kind === "qa") {
      rows = await sql`insert into kb_sources (site_id, kind, title, content) values (${req.params.id}, 'qa', ${b.question}, ${b.answer}) returning id`;
    } else if (b.kind === "url") {
      rows = await sql`insert into kb_sources (site_id, kind, title, url) values (${req.params.id}, 'url', ${b.url}, ${b.url}) returning id`;
    } else {
      let urls: string[];
      try {
        urls = sitemapUrls((await safeFetchText(b.url, kbDeps.fetchOptions)).text, b.limit);
      } catch (err) {
        throw badRequest(`Could not read the sitemap: ${errorMessage(err)}`);
      }
      if (!urls.length) throw badRequest("No page links found in that sitemap");
      const existing = new Set(
        (await sql<{ url: string }[]>`select url from kb_sources where site_id = ${req.params.id} and kind = 'url'`).map((r) => r.url),
      );
      for (const u of urls.filter((x) => !existing.has(x))) {
        const [r] = await sql<{ id: string }[]>`insert into kb_sources (site_id, kind, title, url) values (${req.params.id}, 'url', ${u}, ${u}) returning id`;
        rows.push(r!);
      }
    }
    // Index in the background, one source at a time.
    indexInBackground(kbDeps, rows.map((r) => r.id));
    reply.code(201);
    return { added: rows.length, ids: rows.map((r) => r.id) };
  });

  async function sourceSite(id: string) {
    assertUuid(id, "Source not found");
    const [s] = await sql<{ site_id: string }[]>`select site_id from kb_sources where id = ${id}`;
    if (!s) throw notFound("Source not found");
    return s.site_id;
  }

  /** Upload one or more files (multipart field "file"). Text is extracted now; indexing runs in the background. */
  app.post<{ Params: { id: string } }>("/sites/:id/kb/files", async (req, reply) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const added: { id: string; fileName: string }[] = [];
    const failed: { fileName: string; error: string }[] = [];
    for await (const part of req.files({ limits: { fileSize: MAX_UPLOAD_BYTES, files: 20 } })) {
      const fileName = part.filename.slice(0, 200) || "upload";
      try {
        const data = await part.toBuffer();
        if (part.file.truncated) throw new Error("File is larger than 15 MB");
        const text = await extractFileText(fileName, data);
        const title = fileName.replace(/\.[a-z0-9]+$/i, "");
        const [r] = await sql<{ id: string }[]>`
          insert into kb_sources (site_id, kind, title, content, file_name) values (${req.params.id}, 'file', ${title}, ${text}, ${fileName}) returning id`;
        added.push({ id: r!.id, fileName });
      } catch (err) {
        failed.push({ fileName, error: errorMessage(err).slice(0, 300) });
      }
    }
    if (!added.length && !failed.length) throw badRequest("No file received");
    indexInBackground(kbDeps, added.map((a) => a.id));
    reply.code(added.length ? 201 : 400);
    return { added, failed };
  });

  app.get<{ Params: { id: string } }>("/kb/sources/:id", async (req) => {
    await siteAccess(await sourceSite(req.params.id), req.userId!, "agent");
    const [s] = await sql`select id, kind, title, url, content, file_name as "fileName", status, error, chunk_count as "chunkCount"
      from kb_sources where id = ${req.params.id}`;
    return s;
  });

  const editSchema = z.object({ title: z.string().trim().min(1).max(1000), content: z.string().trim().min(1).max(500_000) });

  /** Edit a text, Q&A or uploaded-file entry (for Q&A, title is the question and content the answer). */
  app.patch<{ Params: { id: string } }>("/kb/sources/:id", async (req) => {
    await siteAccess(await sourceSite(req.params.id), req.userId!, "admin");
    const b = editSchema.parse(req.body);
    const [s] = await sql<{ kind: string }[]>`select kind from kb_sources where id = ${req.params.id}`;
    if (!s) throw notFound("Source not found");
    if (s.kind === "url") throw badRequest("Web pages update from the website. Use Refresh instead.");
    await sql`update kb_sources set title = ${b.title}, content = ${b.content}, updated_at = now() where id = ${req.params.id}`;
    indexInBackground(kbDeps, [req.params.id]);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/kb/sources/:id", async (req) => {
    await siteAccess(await sourceSite(req.params.id), req.userId!, "admin");
    await sql`delete from kb_sources where id = ${req.params.id}`;
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/kb/sources/:id/reindex", async (req) => {
    await siteAccess(await sourceSite(req.params.id), req.userId!, "admin");
    indexInBackground(kbDeps, [req.params.id]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/sites/:id/kb/search", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    const { query } = z.object({ query: z.string().trim().min(1).max(1000) }).parse(req.body);
    return searchKb(kbDeps, req.params.id, query, 8);
  });

  // ---------- Test chat, leads, usage ----------
  app.post<{ Params: { id: string } }>("/sites/:id/test-chat", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    const { messages } = z
      .object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) })).min(1).max(30) })
      .parse(req.body);
    try {
      return await previewAnswer(app, req.params.id, messages);
    } catch (err) {
      throw badRequest(errorMessage(err).slice(0, 300));
    }
  });

  app.get<{ Params: { id: string } }>("/sites/:id/leads", async (req) => {
    await siteAccess(req.params.id, req.userId!, "agent");
    return sql`select id, name, email, phone, company, notes, conversation_id as "conversationId", created_at as "createdAt"
      from leads where site_id = ${req.params.id} order by created_at desc limit 200`;
  });

  app.get<{ Params: { id: string } }>("/sites/:id/usage", async (req) => {
    await siteAccess(req.params.id, req.userId!, "admin");
    return sql`select kind, provider_kind as "provider", model, count(*)::int as calls,
        sum(input_tokens)::float8 as "inputTokens", sum(output_tokens)::float8 as "outputTokens"
      from usage_events where site_id = ${req.params.id} and created_at >= date_trunc('month', now())
      group by kind, provider_kind, model order by 4 desc`;
  });
}
