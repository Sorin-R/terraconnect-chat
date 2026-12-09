/**
 * LLM providers. Seven of the eight speak the OpenAI chat-completions format; Claude uses the
 * Anthropic Messages API. Base URLs are defaults and can be edited per provider in the console.
 */
export type ProviderKind = "openai" | "anthropic" | "deepseek" | "qwen" | "glm" | "kimi" | "openrouter" | "perplexity" | "custom";
export type ApiStyle = "openai" | "anthropic";

export interface ProviderPreset {
  kind: ProviderKind;
  label: string;
  api: ApiStyle;
  baseUrl: string;
  /** Supports function/tool calling. Without it, handoff uses a text marker. */
  tools: boolean;
  /** Offers an OpenAI-style /embeddings endpoint. */
  embeddings: boolean;
  /** Processes data outside the UK/EU: the console shows a warning. */
  dataOutsideUkEu: boolean;
  modelHint: string;
  embeddingModelHint?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { kind: "openai", label: "OpenAI", api: "openai", baseUrl: "https://api.openai.com/v1", tools: true, embeddings: true, dataOutsideUkEu: false, modelHint: "gpt-4.1-mini", embeddingModelHint: "text-embedding-3-small" },
  { kind: "anthropic", label: "Claude (Anthropic)", api: "anthropic", baseUrl: "https://api.anthropic.com/v1", tools: true, embeddings: false, dataOutsideUkEu: false, modelHint: "claude-haiku-5-5" },
  { kind: "deepseek", label: "DeepSeek", api: "openai", baseUrl: "https://api.deepseek.com/v1", tools: true, embeddings: false, dataOutsideUkEu: true, modelHint: "deepseek-chat" },
  { kind: "qwen", label: "Qwen (Alibaba Cloud)", api: "openai", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", tools: true, embeddings: true, dataOutsideUkEu: true, modelHint: "qwen-plus", embeddingModelHint: "text-embedding-v3" },
  { kind: "glm", label: "GLM (Z.ai / Zhipu)", api: "openai", baseUrl: "https://api.z.ai/api/paas/v4", tools: true, embeddings: false, dataOutsideUkEu: true, modelHint: "glm-4.6" },
  { kind: "kimi", label: "Kimi (Moonshot)", api: "openai", baseUrl: "https://api.moonshot.ai/v1", tools: true, embeddings: false, dataOutsideUkEu: true, modelHint: "kimi-k2-turbo-preview" },
  { kind: "openrouter", label: "OpenRouter", api: "openai", baseUrl: "https://openrouter.ai/api/v1", tools: true, embeddings: true, dataOutsideUkEu: false, modelHint: "openai/gpt-4.1-mini", embeddingModelHint: "openai/text-embedding-3-small" },
  { kind: "perplexity", label: "Perplexity", api: "openai", baseUrl: "https://api.perplexity.ai", tools: false, embeddings: false, dataOutsideUkEu: false, modelHint: "sonar" },
  { kind: "custom", label: "Other (OpenAI-compatible)", api: "openai", baseUrl: "", tools: true, embeddings: true, dataOutsideUkEu: false, modelHint: "" },
];

export const PROVIDER_KINDS = PROVIDER_PRESETS.map((p) => p.kind) as [ProviderKind, ...ProviderKind[]];

export function presetFor(kind: string): ProviderPreset {
  const p = PROVIDER_PRESETS.find((x) => x.kind === kind);
  if (!p) throw new Error(`Unknown provider kind ${kind}`);
  return p;
}
