import { presetFor, type ProviderKind } from "./providers.js";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
}

export interface ProviderConn {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
}

export class LlmError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

async function* sseLines(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith("data:")) yield buf.slice(5).trim();
}

async function failure(res: Response): Promise<LlmError> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  return new LlmError(`Provider returned ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
}

function safeJson(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

// ---------------- OpenAI-compatible ----------------

function toOpenAiMessages(messages: ChatMessage[]) {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.arguments) } })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

async function openAiChat(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const preset = presetFor(conn.kind);
  const body: Record<string, unknown> = {
    model: req.model,
    messages: toOpenAiMessages(req.messages),
    temperature: req.temperature ?? 0.3,
    max_tokens: req.maxTokens ?? 600,
    stream: true,
  };
  if (req.tools?.length && preset.tools) {
    body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
  if (conn.kind === "openai" || conn.kind === "openrouter" || conn.kind === "deepseek") body.stream_options = { include_usage: true };

  const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${conn.apiKey}` };
  if (conn.kind === "openrouter") {
    headers["HTTP-Referer"] = process.env.PUBLIC_URL ?? "https://github.com/Sorin-R/terraconnect-chat";
    headers["X-Title"] = "Terraconnect Chat";
  }
  const res = await fetch(`${conn.baseUrl.replace(/\/$/, "")}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal });
  if (!res.ok) throw await failure(res);

  let text = "";
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let usage: { input: number; output: number } | null = null;
  for await (const data of sseLines(res)) {
    if (data === "[DONE]") break;
    const chunk = safeJson(data) as {
      choices?: { delta?: { content?: string | null; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };
    if (chunk.error) throw new LlmError(chunk.error.message ?? "Provider error");
    if (chunk.usage?.prompt_tokens !== undefined) {
      usage = { input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0 };
    }
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.content) {
      text += delta.content;
      req.onDelta?.(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const cur = calls.get(tc.index) ?? { id: "", name: "", args: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      calls.set(tc.index, cur);
    }
  }
  const toolCalls = [...calls.values()].filter((c) => c.name).map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: safeJson(c.args) }));
  return {
    text,
    toolCalls,
    usage: usage ?? { input: estimateTokens(JSON.stringify(req.messages)), output: estimateTokens(text) },
  };
}

// ---------------- Anthropic Messages ----------------

function toAnthropic(messages: ChatMessage[]) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const out: { role: "user" | "assistant"; content: unknown[] }[] = [];
  const push = (role: "user" | "assistant", block: unknown) => {
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") push("user", { type: "text", text: m.content });
    else if (m.role === "assistant") {
      if (m.content) push("assistant", { type: "text", text: m.content });
      for (const t of m.toolCalls ?? []) push("assistant", { type: "tool_use", id: t.id, name: t.name, input: t.arguments });
    } else if (m.role === "tool") push("user", { type: "tool_result", tool_use_id: m.toolCallId, content: m.content });
  }
  // The API requires the conversation to start with a user turn.
  if (out[0]?.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "(conversation start)" }] });
  return { system, messages: out };
}

async function anthropicChat(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const { system, messages } = toAnthropic(req.messages);
  const body: Record<string, unknown> = {
    model: req.model,
    system,
    messages,
    max_tokens: req.maxTokens ?? 600,
    temperature: req.temperature ?? 0.3,
    stream: true,
  };
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const res = await fetch(`${conn.baseUrl.replace(/\/$/, "")}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": conn.apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
    signal: req.signal,
  });
  if (!res.ok) throw await failure(res);

  let text = "";
  const blocks = new Map<number, { id: string; name: string; json: string }>();
  const usage = { input: 0, output: 0 };
  for await (const data of sseLines(res)) {
    const ev = safeJson(data) as {
      type?: string;
      index?: number;
      message?: { usage?: { input_tokens?: number; output_tokens?: number } };
      content_block?: { type?: string; id?: string; name?: string };
      delta?: { type?: string; text?: string; partial_json?: string };
      usage?: { output_tokens?: number };
      error?: { message?: string };
    };
    switch (ev.type) {
      case "message_start":
        usage.input = ev.message?.usage?.input_tokens ?? 0;
        usage.output = ev.message?.usage?.output_tokens ?? 0;
        break;
      case "content_block_start":
        if (ev.content_block?.type === "tool_use") blocks.set(ev.index ?? 0, { id: ev.content_block.id ?? "", name: ev.content_block.name ?? "", json: "" });
        break;
      case "content_block_delta":
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          text += ev.delta.text;
          req.onDelta?.(ev.delta.text);
        } else if (ev.delta?.type === "input_json_delta") {
          const b = blocks.get(ev.index ?? 0);
          if (b) b.json += ev.delta.partial_json ?? "";
        }
        break;
      case "message_delta":
        if (ev.usage?.output_tokens !== undefined) usage.output = ev.usage.output_tokens;
        break;
      case "error":
        throw new LlmError(ev.error?.message ?? "Provider error");
    }
  }
  return { text, toolCalls: [...blocks.values()].map((b) => ({ id: b.id, name: b.name, arguments: safeJson(b.json) })), usage };
}

export async function chat(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  return presetFor(conn.kind).api === "anthropic" ? anthropicChat(conn, req) : openAiChat(conn, req);
}

export async function embed(conn: ProviderConn, model: string, input: string[], signal?: AbortSignal): Promise<{ vectors: number[][]; tokens: number }> {
  if (presetFor(conn.kind).api !== "openai") throw new LlmError("This provider has no embeddings endpoint");
  const res = await fetch(`${conn.baseUrl.replace(/\/$/, "")}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${conn.apiKey}` },
    body: JSON.stringify({ model, input }),
    signal,
  });
  if (!res.ok) throw await failure(res);
  const data = (await res.json()) as { data: { index: number; embedding: number[] }[]; usage?: { prompt_tokens?: number } };
  const vectors = [...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  return { vectors, tokens: data.usage?.prompt_tokens ?? estimateTokens(input.join(" ")) };
}
