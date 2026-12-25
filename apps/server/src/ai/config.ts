import type { Sql } from "../db/index.js";
import type { SecretBox } from "../lib/crypto.js";
import type { ProviderConn } from "./llm.js";
import type { ProviderKind } from "./providers.js";

export interface SiteAiConfig {
  siteId: string;
  enabled: boolean;
  providerId: string | null;
  model: string | null;
  temperature: number;
  maxTokens: number;
  fallbacks: { providerId: string; model: string }[];
  embeddingProviderId: string | null;
  embeddingModel: string | null;
  monthlyTokenBudget: number | null;
  /** After each chat, extract topic, intent, outcome... for analytics (costs a few tokens per chat). */
  insightsEnabled: boolean;
}

interface Row {
  site_id: string;
  enabled: boolean;
  provider_id: string | null;
  model: string | null;
  temperature: number;
  max_tokens: number;
  fallbacks: { providerId: string; model: string }[];
  embedding_provider_id: string | null;
  embedding_model: string | null;
  monthly_token_budget: number | null;
  insights_enabled: boolean;
}

export async function getSiteAi(sql: Sql, siteId: string): Promise<SiteAiConfig> {
  const [r] = await sql<Row[]>`select * from site_ai where site_id = ${siteId}`;
  return {
    siteId,
    enabled: r?.enabled ?? false,
    providerId: r?.provider_id ?? null,
    model: r?.model ?? null,
    temperature: r?.temperature ?? 0.3,
    maxTokens: r?.max_tokens ?? 600,
    fallbacks: r?.fallbacks ?? [],
    embeddingProviderId: r?.embedding_provider_id ?? null,
    embeddingModel: r?.embedding_model ?? null,
    monthlyTokenBudget: r?.monthly_token_budget ?? null,
    insightsEnabled: r?.insights_enabled ?? true,
  };
}

/** AI answers only when switched on and a provider and model are chosen (there is no default provider). */
export const aiReady = (c: SiteAiConfig) => c.enabled && !!c.providerId && !!c.model;

export async function loadProvider(sql: Sql, box: SecretBox, providerId: string): Promise<ProviderConn | null> {
  const [p] = await sql<{ kind: ProviderKind; base_url: string; api_key_enc: string }[]>`
    select kind, base_url, api_key_enc from llm_providers where id = ${providerId}`;
  if (!p) return null;
  return { kind: p.kind, baseUrl: p.base_url, apiKey: box.open(p.api_key_enc) };
}

export async function tokensUsedThisMonth(sql: Sql, siteId: string): Promise<number> {
  const [r] = await sql<{ total: number }[]>`
    select coalesce(sum(input_tokens::bigint + output_tokens), 0)::float8 as total from usage_events
    where site_id = ${siteId} and created_at >= date_trunc('month', now())`;
  return r?.total ?? 0;
}

/** True once the site used up this month's token budget. An empty budget, or 0, means no limit. */
export async function overBudget(sql: Sql, cfg: SiteAiConfig): Promise<boolean> {
  return !!cfg.monthlyTokenBudget && (await tokensUsedThisMonth(sql, cfg.siteId)) >= cfg.monthlyTokenBudget;
}

export async function recordUsage(
  sql: Sql,
  e: { siteId: string; conversationId?: string | null; kind: "chat" | "embedding" | "insights"; providerKind: string; model: string; input: number; output: number },
) {
  await sql`insert into usage_events (site_id, conversation_id, kind, provider_kind, model, input_tokens, output_tokens)
    values (${e.siteId}, ${e.conversationId ?? null}, ${e.kind}, ${e.providerKind}, ${e.model}, ${e.input}, ${e.output})`;
}
