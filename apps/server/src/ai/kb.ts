import type { FastifyInstance } from "fastify";
import type { Sql } from "../db/index.js";
import { oneAtATime } from "../lib/background.js";
import { errorMessage } from "../lib/errors.js";
import type { SecretBox } from "../lib/crypto.js";
import { getSiteAi, loadProvider, recordUsage } from "./config.js";
import { embed } from "./llm.js";
import { safeFetchText, type SafeFetchOptions } from "./safe-fetch.js";
import { chunkText, htmlToText } from "./text.js";

export interface KbDeps {
  sql: Sql;
  box: SecretBox;
  fetchOptions?: SafeFetchOptions;
  log?: (msg: string, err?: unknown) => void;
}

export interface KbHit {
  id: number;
  sourceId: string;
  title: string;
  url: string | null;
  content: string;
  score: number;
}

export const kbDeps = (app: FastifyInstance): KbDeps => ({
  sql: app.ctx.sql,
  box: app.ctx.box,
  fetchOptions: { allowPrivate: app.ctx.config.CRAWL_ALLOW_PRIVATE },
  log: (msg, err) => app.log.warn({ err }, msg),
});

const toVector = (v: number[]) => `[${v.join(",")}]`;

async function embedder(deps: KbDeps, siteId: string, timeoutMs: number) {
  const cfg = await getSiteAi(deps.sql, siteId);
  if (!cfg.embeddingProviderId || !cfg.embeddingModel) return null;
  const conn = await loadProvider(deps.sql, deps.box, cfg.embeddingProviderId);
  if (!conn) return null;
  const model = cfg.embeddingModel;
  return {
    model,
    async run(texts: string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 64) {
        const batch = texts.slice(i, i + 64);
        const { vectors, tokens } = await embed(conn, model, batch, AbortSignal.timeout(timeoutMs));
        out.push(...vectors);
        await recordUsage(deps.sql, { siteId, kind: "embedding", providerKind: conn.kind, model, input: tokens, output: 0 });
      }
      return out;
    },
  };
}

/**
 * Fetch (for web pages), chunk, embed and store one knowledge source. Never throws: errors are saved on the source.
 * Runs for the same source queue up, so an edit made during indexing is always the version that ends up stored.
 */
export async function indexSource(deps: KbDeps, sourceId: string): Promise<void> {
  try {
    await oneAtATime(`kb:${sourceId}`, () => indexNow(deps, sourceId));
  } catch (err) {
    deps.log?.(`indexing ${sourceId} failed`, err);
  }
}

/** Indexes sources one after another without making the caller wait. */
export function indexInBackground(deps: KbDeps, sourceIds: string[]): void {
  void (async () => {
    for (const id of sourceIds) await indexSource(deps, id);
  })();
}

/** Picks up sources whose indexing was cut off by a restart. */
export async function resumeIndexing(app: FastifyInstance): Promise<void> {
  const rows = await app.ctx.sql<{ id: string }[]>`select id from kb_sources where status in ('pending', 'indexing') order by created_at`;
  indexInBackground(kbDeps(app), rows.map((r) => r.id));
}

async function indexNow(deps: KbDeps, sourceId: string): Promise<void> {
  const { sql } = deps;
  const [src] = await sql<{ id: string; site_id: string; kind: "text" | "qa" | "url" | "file"; title: string; url: string | null; content: string | null }[]>`
    update kb_sources set status = 'indexing', error = null where id = ${sourceId}
    returning id, site_id, kind, title, url, content`;
  if (!src) return;
  try {
    let chunks: string[];
    let title = src.title;
    let priority = false;
    if (src.kind === "qa") {
      chunks = [`Q: ${src.title}\nA: ${src.content ?? ""}`];
      priority = true;
    } else if (src.kind === "text" || src.kind === "file") {
      chunks = chunkText(`${src.title}\n\n${src.content ?? ""}`);
    } else {
      const page = await safeFetchText(src.url!, deps.fetchOptions);
      const { title: pageTitle, text } = page.contentType.includes("html") ? htmlToText(page.text) : { title: "", text: page.text };
      if (text.length < 40) throw new Error("No readable text found on that page");
      if (pageTitle && (title === src.url || !title)) title = pageTitle;
      chunks = chunkText(`${title}\n${src.url}\n\n${text}`);
    }
    const emb = await embedder(deps, src.site_id, 60_000);
    const vectors = emb ? await emb.run(chunks) : null;
    await sql.begin(async (tx) => {
      await tx`delete from kb_chunks where source_id = ${src.id}`;
      for (let i = 0; i < chunks.length; i++) {
        const vec = vectors?.[i];
        await tx`insert into kb_chunks (site_id, source_id, ordinal, content, embedding, embedding_model, priority)
          values (${src.site_id}, ${src.id}, ${i}, ${chunks[i]!}, ${vec ? toVector(vec) : null}::vector, ${emb?.model ?? null}, ${priority})`;
      }
      await tx`update kb_sources set status = 'ready', title = ${title}, chunk_count = ${chunks.length}, last_indexed_at = now() where id = ${src.id}`;
    });
  } catch (err) {
    deps.log?.(`indexing ${sourceId} failed`, err);
    await sql`update kb_sources set status = 'error', error = ${errorMessage(err).slice(0, 500)} where id = ${sourceId}`;
  }
}

/**
 * Hybrid search: meaning (embeddings, when set up) plus keywords (Postgres full text), merged by
 * reciprocal rank fusion. Q&A pairs get a boost because they are hand-written answers.
 */
export async function searchKb(deps: KbDeps, siteId: string, query: string, k = 6): Promise<KbHit[]> {
  const { sql } = deps;
  const q = query.trim().slice(0, 1000);
  if (!q) return [];
  type R = { id: string; source_id: string; title: string; url: string | null; content: string; priority: boolean };
  const keyword = await sql<R[]>`
    select c.id, c.source_id, s.title, s.url, c.content, c.priority
    from kb_chunks c join kb_sources s on s.id = c.source_id
    where c.site_id = ${siteId} and c.tsv @@ websearch_to_tsquery('english', ${q})
    order by ts_rank_cd(c.tsv, websearch_to_tsquery('english', ${q})) desc limit 20`;
  // Fall back to "any word" matching when the strict query finds nothing.
  const loose = keyword.length
    ? []
    : await sql<R[]>`
        select c.id, c.source_id, s.title, s.url, c.content, c.priority
        from kb_chunks c join kb_sources s on s.id = c.source_id
        where c.site_id = ${siteId} and c.tsv @@ to_tsquery('english', ${orQuery(q)})
        order by ts_rank_cd(c.tsv, to_tsquery('english', ${orQuery(q)})) desc limit 20`;
  let semantic: R[] = [];
  try {
    const emb = await embedder(deps, siteId, 10_000); // a visitor is waiting
    if (emb) {
      const [vec] = await emb.run([q]);
      if (!vec) throw new Error("no embedding returned");
      semantic = await sql<R[]>`
        select c.id, c.source_id, s.title, s.url, c.content, c.priority
        from kb_chunks c join kb_sources s on s.id = c.source_id
        where c.site_id = ${siteId} and c.embedding_model = ${emb.model} and c.embedding is not null
        order by c.embedding <=> ${toVector(vec)}::vector limit 20`;
    }
  } catch (err) {
    deps.log?.("semantic search failed, using keywords only", err);
  }
  const scores = new Map<string, { row: R; score: number }>();
  const add = (rows: R[]) =>
    rows.forEach((row, rank) => {
      const cur = scores.get(row.id) ?? { row, score: 0 };
      cur.score += 1 / (60 + rank);
      scores.set(row.id, cur);
    });
  add(semantic);
  add(keyword.length ? keyword : loose);
  return [...scores.values()]
    .map((s) => ({ ...s, score: s.score * (s.row.priority ? 1.5 : 1) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map(({ row, score }) => ({ id: Number(row.id), sourceId: row.source_id, title: row.title, url: row.url, content: row.content, score }));
}

function orQuery(q: string): string {
  const words = q.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return [...new Set(words)].slice(0, 20).join(" | ") || "zzzznothing";
}
