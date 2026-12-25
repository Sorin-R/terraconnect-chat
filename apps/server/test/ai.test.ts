import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { io as connect, type Socket } from "socket.io-client";
import { EVENTS } from "@tc/shared";
import type { Sql } from "../src/db/index.js";
import { waitForAiIdle } from "../src/ai/engine.js";
import { auth, registerOwner, setup } from "./helpers.js";
import { extractInsights } from "../src/ai/insights.js";
import { resumeIndexing } from "../src/ai/kb.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";

let app: FastifyInstance;
let sql: Sql;
let mock: MockLlm;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
let openaiId: string;
let claudeId: string;
const ORIGIN = "https://terraconnect.co.uk";

async function post(url: string, payload: unknown, token = owner.accessToken) {
  return app.inject({ method: "POST", url, headers: auth(token), payload: payload as object });
}
async function put(url: string, payload: unknown) {
  return app.inject({ method: "PUT", url, headers: auth(owner.accessToken), payload: payload as object });
}

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function newVisitorMessage(body: string) {
  const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
  const res = await app.inject({
    method: "POST",
    url: `/widget/${site.siteKey}/messages`,
    headers: { origin: ORIGIN, ...auth(session.visitorToken) },
    payload: { body },
  });
  const conversationId: string = res.json().conversationId;
  await waitForAiIdle(conversationId);
  const messages = await sql<{ sender_type: string; body: string }[]>`
    select sender_type, body from messages where conversation_id = ${conversationId} order by created_at`;
  const [conv] = await sql<{ status: string; handoff_summary: string | null }[]>`select status, handoff_summary from conversations where id = ${conversationId}`;
  return { conversationId, messages, conv: conv!, visitorToken: session.visitorToken as string };
}

async function setAi(patch: Record<string, unknown> = {}) {
  const res = await put(`/sites/${site.id}/ai`, {
    enabled: true,
    providerId: openaiId,
    model: "gpt-test",
    temperature: 0.2,
    maxTokens: 300,
    fallbacks: [],
    embeddingProviderId: openaiId,
    embeddingModel: "embed-test",
    monthlyTokenBudget: null,
    ...patch,
  });
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => {
  ({ app, sql } = await setup());
  mock = await startMockLlm();
  owner = await registerOwner(app);
  site = (await post(`/workspaces/${owner.workspaceId}/sites`, { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"] })).json();
});
afterAll(async () => {
  await app.close();
  await mock.close();
  await sql.end();
});

describe("providers", () => {
  it("stores keys encrypted and never returns them", async () => {
    const res = await post(`/workspaces/${owner.workspaceId}/llm-providers`, { kind: "openai", baseUrl: `${mock.url}/v1`, apiKey: "sk-test-abcdef1234" });
    expect(res.statusCode).toBe(201);
    openaiId = res.json().id;
    expect(res.json().keyLast4).toBe("1234");
    const list = (await app.inject({ method: "GET", url: `/workspaces/${owner.workspaceId}/llm-providers`, headers: auth(owner.accessToken) })).body;
    expect(list).not.toContain("sk-test");
    const [row] = await sql<{ api_key_enc: string }[]>`select api_key_enc from llm_providers where id = ${openaiId}`;
    expect(row!.api_key_enc).not.toContain("sk-test");
    claudeId = (await post(`/workspaces/${owner.workspaceId}/llm-providers`, { kind: "anthropic", baseUrl: `${mock.url}/v1`, apiKey: "sk-ant-test-9999" })).json().id;
  });

  it("tests a key and model", async () => {
    mock.openaiQueue.push({ text: "OK" });
    const res = (await post(`/llm-providers/${openaiId}/test`, { model: "gpt-test" })).json();
    expect(res).toMatchObject({ ok: true, reply: "OK" });
    mock.openaiQueue.push({ status: 401 });
    expect((await post(`/llm-providers/${openaiId}/test`, { model: "gpt-test" })).json().ok).toBe(false);
    const emb = (await post(`/llm-providers/${openaiId}/test`, { model: "embed-test", embedding: true })).json();
    expect(emb).toMatchObject({ ok: true, dimensions: 64 });
  });

  it("refuses to switch AI on without a model", async () => {
    const res = await put(`/sites/${site.id}/ai`, {
      enabled: true, providerId: openaiId, model: null, fallbacks: [], embeddingProviderId: null, embeddingModel: null, monthlyTokenBudget: null,
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("knowledge base", () => {
  it("indexes text, Q&A and web pages from a sitemap, then finds them", async () => {
    await setAi();
    await post(`/sites/${site.id}/kb/sources`, {
      kind: "text",
      title: "Managed IT support",
      content: "Terraconnect provides managed IT support for London offices: helpdesk, laptops, Microsoft 365 and backups. Plans start at £35 per user per month.",
    });
    await post(`/sites/${site.id}/kb/sources`, { kind: "qa", question: "Do you work outside London?", answer: "Yes, we support clients across the South East and remotely across the UK." });
    const sm = await post(`/sites/${site.id}/kb/sources`, { kind: "sitemap", url: `${mock.url}/site/sitemap.xml` });
    expect(sm.json().added).toBe(1);
    const sources = await waitFor(async () => {
      const rows = (await app.inject({ method: "GET", url: `/sites/${site.id}/kb/sources`, headers: auth(owner.accessToken) })).json();
      return rows.length === 3 && rows.every((r: { status: string }) => r.status === "ready" || r.status === "error") ? rows : null;
    });
    const page = sources.find((s: { kind: string }) => s.kind === "url");
    expect(page).toMatchObject({ status: "ready", title: "Cyber Security Services" });
    const [chunk] = await sql<{ content: string; has_vec: boolean }[]>`
      select content, embedding is not null as has_vec from kb_chunks where source_id = ${page.id}`;
    expect(chunk!.content).toContain("£1,500");
    expect(chunk!.content).not.toContain("Copyright");
    expect(chunk!.has_vec).toBe(true);

    const hits = (await post(`/sites/${site.id}/kb/search`, { query: "how much is penetration testing" })).json();
    expect(hits[0].title).toBe("Cyber Security Services");
    const qa = (await post(`/sites/${site.id}/kb/search`, { query: "do you work outside london" })).json();
    expect(qa[0].title).toBe("Do you work outside London?");
  });

  it("refuses crawling private addresses when protection is on", async () => {
    // The test config allows localhost for the mock site; the unit tests cover the block itself.
    const res = await post(`/sites/${site.id}/kb/sources`, { kind: "sitemap", url: "http://127.0.0.1:1/nothing.xml" });
    expect(res.statusCode).toBe(400);
  });
});

describe("AI answers", () => {
  it("answers a visitor using the skill and the knowledge base", async () => {
    mock.openaiQueue.push({ text: "Our managed IT support starts at £35 per user per month." });
    const r = await newVisitorMessage("How much is managed IT support?");
    expect(r.messages.map((m) => m.sender_type)).toEqual(["visitor", "ai"]);
    expect(r.messages[1]!.body).toBe("Our managed IT support starts at £35 per user per month.");
    expect(r.conv.status).toBe("ai");
    const sent = mock.requests.filter((x) => x.path === "openai").at(-1)!.body;
    const system = sent.messages[0].content as string;
    expect(system).toContain("British English");
    expect(system).toContain("£35 per user per month");
    expect(sent.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(["search_knowledge", "handoff_to_human", "capture_lead"]);
    const usage = (await app.inject({ method: "GET", url: `/sites/${site.id}/usage`, headers: auth(owner.accessToken) })).json();
    expect(usage.find((u: { kind: string }) => u.kind === "chat").inputTokens).toBeGreaterThan(0);
  });

  it("hands off to a human when the model calls the tool", async () => {
    mock.openaiQueue.push({ tool: { name: "handoff_to_human", args: { reason: "wants a quote", summary: "Asks for a firm quote for 20 users" } } });
    mock.openaiQueue.push({ text: "I'll connect you with our team now." });
    const r = await newVisitorMessage("I need a firm quote for 20 users today");
    expect(r.conv).toMatchObject({ status: "waiting_human", handoff_summary: "Asks for a firm quote for 20 users" });
    expect(r.messages.at(-1)).toMatchObject({ sender_type: "ai", body: "I'll connect you with our team now." });
  });

  it("saves a lead from capture_lead", async () => {
    mock.openaiQueue.push({ tool: { name: "capture_lead", args: { name: "Jane Doe", email: "jane@example.com", notes: "Office move" } } });
    mock.openaiQueue.push({ text: "Thanks Jane, the team will be in touch." });
    await newVisitorMessage("I'm Jane, jane@example.com, we are moving office");
    const leads = (await app.inject({ method: "GET", url: `/sites/${site.id}/leads`, headers: auth(owner.accessToken) })).json();
    expect(leads[0]).toMatchObject({ name: "Jane Doe", email: "jane@example.com", notes: "Office move" });
  });

  it("falls back to the next model when the first fails", async () => {
    await setAi({ fallbacks: [{ providerId: claudeId, model: "claude-test" }] });
    mock.openaiQueue.push({ status: 500 });
    mock.anthropicQueue.push({ text: "Answer from the fallback model." });
    const r = await newVisitorMessage("Hello?");
    expect(r.messages.at(-1)!.body).toBe("Answer from the fallback model.");
    const claudeReq = mock.requests.filter((x) => x.path === "anthropic").at(-1)!.body;
    expect(claudeReq.system).toContain("British English");
    expect(claudeReq.tools).toHaveLength(3);
  });

  it("hands off with a message when every model fails", async () => {
    mock.openaiQueue.push({ status: 500 });
    mock.anthropicQueue.push({ status: 529 });
    const r = await newVisitorMessage("Anyone there?");
    expect(r.conv.status).toBe("waiting_human");
    expect(r.messages.at(-1)!.sender_type).toBe("system");
    await setAi();
  });

  it("uses the text marker with providers that have no tool calling", async () => {
    const pplx = (await post(`/workspaces/${owner.workspaceId}/llm-providers`, { kind: "perplexity", baseUrl: `${mock.url}/v1`, apiKey: "pplx-test-0000" })).json().id;
    await setAi({ providerId: pplx, model: "sonar" });
    mock.openaiQueue.push({ text: "A colleague will help you with that.\n[[HANDOFF]]" });
    const r = await newVisitorMessage("I want to talk about my contract");
    expect(r.conv.status).toBe("waiting_human");
    expect(r.messages.at(-1)!.body).toBe("A colleague will help you with that.");
    expect(mock.requests.filter((x) => x.path === "openai").at(-1)!.body.tools).toBeUndefined();
    await setAi();
  });

  it("hands off when the monthly token budget is used up", async () => {
    await setAi({ monthlyTokenBudget: 1 });
    const r = await newVisitorMessage("Hi");
    expect(r.conv.status).toBe("waiting_human");
    await setAi();
  });

  it("an agent can hand a chat back to the AI", async () => {
    mock.openaiQueue.push({ tool: { name: "handoff_to_human", args: { reason: "x", summary: "y" } } });
    mock.openaiQueue.push({ text: "Connecting you." });
    const r = await newVisitorMessage("person please");
    const res = await app.inject({ method: "PATCH", url: `/conversations/${r.conversationId}`, headers: auth(owner.accessToken), payload: { status: "ai" } });
    expect(res.json().status).toBe("ai");
  });

  it("works with models that refuse the classic settings, and remembers it", async () => {
    await setAi({ model: "reasoning-1" });
    mock.openaiQueue.push({ text: "First." }, { text: "Second." });
    const before = mock.requests.length;
    expect((await newVisitorMessage("one")).messages.at(-1)!.body).toBe("First.");
    expect((await newVisitorMessage("two")).messages.at(-1)!.body).toBe("Second.");
    const bodies = mock.requests.slice(before).filter((x) => x.path === "openai").map((x) => x.body);
    // max_tokens refused, temperature refused, accepted; then straight to the accepted form.
    expect(bodies).toHaveLength(4);
    expect(bodies[3]).toMatchObject({ max_completion_tokens: 4300 });
    expect(bodies[3]).not.toHaveProperty("temperature");
    expect(bodies[3]).not.toHaveProperty("max_tokens");

    await setAi({ providerId: claudeId, model: "claude-new-1" });
    mock.anthropicQueue.push({ text: "From the new Claude." });
    expect((await newVisitorMessage("three")).messages.at(-1)!.body).toBe("From the new Claude.");
    const claude = mock.requests.filter((x) => x.path === "anthropic").at(-1)!.body;
    expect(claude).toMatchObject({ output_config: { effort: "low" }, max_tokens: 4300 });
    expect(claude).not.toHaveProperty("temperature");
    await setAi();
  });

  it("makes the model answer in words after too many tool calls", async () => {
    for (let i = 0; i < 3; i++) mock.openaiQueue.push({ tool: { name: "search_knowledge", args: { query: "price" } }, text: i ? undefined : "Let me check." });
    mock.openaiQueue.push({ text: "It starts at £35." });
    const r = await newVisitorMessage("price?");
    expect(r.messages.at(-1)!.body).toBe("Let me check.\n\nIt starts at £35.");
    expect(mock.requests.filter((x) => x.path === "openai").at(-1)!.body.tools).toBeUndefined();
  });

  it("an empty answer goes to a person instead of leaving the visitor waiting", async () => {
    mock.openaiQueue.push({ text: "" });
    const r = await newVisitorMessage("Hello??");
    expect(r.conv.status).toBe("waiting_human");
    expect(r.messages.at(-1)!.sender_type).toBe("system");
  });

  it("keeps quiet when a team member answers while the AI is still writing", async () => {
    let finish = () => {};
    mock.openaiQueue.push({ text: "Too late.", after: new Promise<void>((r) => (finish = r)) });
    const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
    const { conversationId } = (
      await app.inject({ method: "POST", url: `/widget/${site.siteKey}/messages`, headers: { origin: ORIGIN, ...auth(session.visitorToken) }, payload: { body: "Hi" } })
    ).json();
    await post(`/conversations/${conversationId}/messages`, { body: "Sam here, I can help." });
    finish();
    await waitForAiIdle(conversationId);
    const rows = await sql<{ sender_type: string }[]>`select sender_type from messages where conversation_id = ${conversationId} order by created_at`;
    expect(rows.map((m) => m.sender_type)).toEqual(["visitor", "agent"]);
  });

  it("the test chat previews an answer without saving anything", async () => {
    const before = await sql`select count(*)::int as n from messages`;
    mock.openaiQueue.push({ text: "Preview answer." });
    const res = (await post(`/sites/${site.id}/test-chat`, { messages: [{ role: "user", content: "What do you do?" }] })).json();
    expect(res.reply).toBe("Preview answer.");
    expect(Array.isArray(res.hits)).toBe(true);
    const after = await sql`select count(*)::int as n from messages`;
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("saves skill versions", async () => {
    const def = (await app.inject({ method: "GET", url: `/sites/${site.id}/skill`, headers: auth(owner.accessToken) })).json();
    expect(def.version).toBe(0);
    expect(def.content).toContain("Terra Connect");
    await put(`/sites/${site.id}/skill`, { content: "# Identity\nYou are the Terraconnect assistant. Be brief." });
    const v2 = (await put(`/sites/${site.id}/skill`, { content: "# Identity\nYou are the Terraconnect assistant. Be very brief." })).json();
    expect(v2.version).toBe(2);
    mock.openaiQueue.push({ text: "ok" });
    await newVisitorMessage("hello");
    expect(mock.requests.filter((x) => x.path === "openai").at(-1)!.body.messages[0].content).toContain("Be very brief.");
  });
});

describe("background AI work", () => {
  it("indexes the last version when an entry is edited while it is being indexed", async () => {
    const created = (await post(`/sites/${site.id}/kb/sources`, { kind: "text", title: "Hours", content: "We open at nine in the morning." })).json();
    const id: string = created.ids[0];
    await Promise.all(
      ["ten", "eleven", "noon"].map((hour) =>
        app.inject({ method: "PATCH", url: `/kb/sources/${id}`, headers: auth(owner.accessToken), payload: { title: "Hours", content: `We open at ${hour}.` } }),
      ),
    );
    const upToDate = () => sql`
      select 1 from kb_sources s join kb_chunks c on c.source_id = s.id
      where s.id = ${id} and s.status = 'ready' and s.chunk_count = 1 and position(s.content in c.content) > 0`;
    await waitFor(async () => (await upToDate()).length === 1);
    await new Promise((r) => setTimeout(r, 200)); // a late run must not put an older version back
    expect(await upToDate()).toHaveLength(1);
  });

  it("picks up indexing that a restart cut off", async () => {
    const [stuck] = await sql<{ id: string }[]>`
      insert into kb_sources (site_id, kind, title, content, status) values (${site.id}, 'text', 'Parking', 'Free parking behind the building.', 'indexing') returning id`;
    await resumeIndexing(app);
    await waitFor(async () => (await sql`select 1 from kb_sources where id = ${stuck!.id} and status = 'ready' and chunk_count = 1`).length > 0);
  });

  it("tries the summary of a chat once more after an error, then gives up", async () => {
    mock.openaiQueue.push({ text: "Hello." });
    const r = await newVisitorMessage("just looking around");
    mock.openaiQueue.push({ status: 500 }, { status: 500 });
    const model = async () => (await sql<{ insights_model: string }[]>`select insights_model from conversations where id = ${r.conversationId}`)[0]!.insights_model;
    await extractInsights(app, r.conversationId);
    expect(await model()).toBe("retry:error");
    await extractInsights(app, r.conversationId);
    expect(await model()).toBe("skipped:error");
  });
});

describe("provider addresses", () => {
  it("can't point at the server's own network when anybody may sign up", async () => {
    const { config } = app.ctx;
    const before = config.ALLOW_SIGNUP;
    config.ALLOW_SIGNUP = true;
    try {
      const res = await post(`/workspaces/${owner.workspaceId}/llm-providers`, { kind: "custom", baseUrl: "http://169.254.169.254/v1", apiKey: "sk-test-00000000" });
      expect(res.statusCode).toBe(400);
    } finally {
      config.ALLOW_SIGNUP = before;
    }
  });
});

describe("realtime with AI", () => {
  let base: string;
  const sockets: Socket[] = [];
  beforeAll(async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(() => sockets.forEach((s) => s.disconnect()));

  it("streams the AI reply to the widget and lets the visitor ask for a person", async () => {
    const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
    const visitor = connect(`${base}/visitor`, { auth: { siteKey: site.siteKey, token: session.visitorToken }, transports: ["websocket"], extraHeaders: { origin: ORIGIN } });
    const agent = connect(`${base}/agent`, { auth: { token: owner.accessToken }, transports: ["websocket"] });
    sockets.push(visitor, agent);
    await Promise.all([new Promise<void>((r) => visitor.on("connect", r)), new Promise<void>((r) => agent.on("connect", r))]);

    const deltas: string[] = [];
    visitor.on(EVENTS.aiDelta, (d: { delta: string }) => deltas.push(d.delta));
    const done = new Promise((r) => visitor.once(EVENTS.aiDone, r));
    mock.openaiQueue.push({ text: "Streaming hello from the assistant." });
    await visitor.emitWithAck(EVENTS.messageSend, { body: "Hi there" });
    await done;
    expect(deltas.join("")).toBe("Streaming hello from the assistant.");

    const handoff = new Promise<{ reason: string }>((r) => agent.once(EVENTS.handoff, r));
    const ack = await visitor.emitWithAck(EVENTS.requestHuman, {});
    expect(ack).toEqual({ ok: true, data: { status: "waiting_human" } });
    expect((await handoff).reason).toBe("Visitor asked for a person");
  });

  it("takes back a half-streamed answer when another model has to start over", async () => {
    const session = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
    const visitor = connect(`${base}/visitor`, { auth: { siteKey: site.siteKey, token: session.visitorToken }, transports: ["websocket"], extraHeaders: { origin: ORIGIN }, forceNew: true });
    sockets.push(visitor);
    await new Promise<void>((r) => visitor.on("connect", r));
    const events: { streamId: string; delta?: string; messageId?: string | null }[] = [];
    visitor.on(EVENTS.aiDelta, (d) => events.push(d));
    visitor.on(EVENTS.aiDone, (d) => events.push(d));
    await setAi({ fallbacks: [{ providerId: claudeId, model: "claude-test" }] });
    mock.openaiQueue.push({ breaksAfter: "Half an ans" });
    mock.anthropicQueue.push({ text: "The whole answer." });
    await visitor.emitWithAck(EVENTS.messageSend, { body: "Hello?" });
    await waitFor(async () => events.some((e) => e.messageId));
    const [first, dropped, second, stored] = events;
    expect(first).toMatchObject({ delta: "Half an ans" });
    expect(dropped).toEqual({ streamId: first!.streamId, messageId: null });
    expect(second).toMatchObject({ delta: "The whole answer." });
    expect(second!.streamId).not.toBe(first!.streamId);
    expect(stored).toMatchObject({ streamId: second!.streamId, messageId: expect.any(String) });
    await setAi();
  });
});
