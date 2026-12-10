import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { waitForAiIdle } from "../src/ai/engine.js";
import { parseInsights, runInsightsSweep } from "../src/ai/insights.js";
import { resolveRange, toCsv } from "../src/routes/analytics.js";
import { auth, registerOwner, setup } from "./helpers.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";

let app: FastifyInstance;
let sql: Sql;
let mock: MockLlm;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
const ORIGIN = "https://shop.example";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148";

async function visitor() {
  const s = await app.inject({
    method: "POST",
    url: `/widget/${site.siteKey}/session`,
    headers: { origin: ORIGIN, "user-agent": UA },
    payload: { pageUrl: "https://shop.example/pricing?utm=x" },
  });
  return s.json().visitorToken as string;
}
async function say(token: string, body: string) {
  const res = await app.inject({ method: "POST", url: `/widget/${site.siteKey}/messages`, headers: { origin: ORIGIN, ...auth(token) }, payload: { body } });
  const id = res.json().conversationId as string;
  await waitForAiIdle(id);
  return id;
}
const analytics = async (qs = "") =>
  (await app.inject({ method: "GET", url: `/workspaces/${owner.workspaceId}/analytics${qs}`, headers: auth(owner.accessToken) })).json();

beforeAll(async () => {
  ({ app, sql } = await setup());
  mock = await startMockLlm();
  owner = await registerOwner(app);
  site = (
    await app.inject({ method: "POST", url: `/workspaces/${owner.workspaceId}/sites`, headers: auth(owner.accessToken), payload: { name: "Shop", allowedDomains: ["shop.example"] } })
  ).json();
  const provider = (
    await app.inject({ method: "POST", url: `/workspaces/${owner.workspaceId}/llm-providers`, headers: auth(owner.accessToken), payload: { kind: "openai", baseUrl: `${mock.url}/v1`, apiKey: "sk-test-1234" } })
  ).json();
  const put = await app.inject({
    method: "PUT",
    url: `/sites/${site.id}/ai`,
    headers: auth(owner.accessToken),
    payload: { enabled: true, providerId: provider.id, model: "gpt-test", fallbacks: [], embeddingProviderId: null, embeddingModel: null, monthlyTokenBudget: null },
  });
  expect(put.statusCode).toBe(200);
});
afterAll(async () => {
  await app.close();
  await mock.close();
  await sql.end();
});

describe("recording", () => {
  let aiChat: string;
  let humanChat: string;

  it("records an AI-only chat, its AI turn, the visitor's page and device, the end and the rating", async () => {
    const token = await visitor();
    mock.openaiQueue.push({ text: "We open at 9." });
    aiChat = await say(token, "When do you open?");
    const [c] = await sql`select entry_page, device, handoff_kind from conversations where id = ${aiChat}`;
    expect(c).toMatchObject({ entry_page: "https://shop.example/pricing?utm=x", device: "mobile", handoff_kind: null });
    const turns = await sql`select question, outcome, kb_hits from ai_turns where conversation_id = ${aiChat}`;
    expect(turns).toEqual([{ question: "When do you open?", outcome: "answered", kb_hits: 0 }]);

    await app.inject({ method: "POST", url: `/widget/${site.siteKey}/end`, headers: { origin: ORIGIN, ...auth(token) } });
    const rate = await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/rate`,
      headers: { origin: ORIGIN, ...auth(token) },
      payload: { conversationId: aiChat, rating: "good" },
    });
    expect(rate.statusCode).toBe(204);
    const [closed] = await sql`select closed_by, closed_at is not null as has_closed_at, rating from conversations where id = ${aiChat}`;
    expect(closed).toEqual({ closed_by: "visitor", has_closed_at: true, rating: "good" });
    const events = await sql`select type, reason from conversation_events where conversation_id = ${aiChat} order by id`;
    expect(events).toEqual([{ type: "created", reason: null }, { type: "closed", reason: "visitor" }]);
  });

  it("won't let another visitor rate someone else's chat", async () => {
    const other = await visitor();
    const res = await app.inject({
      method: "POST",
      url: `/widget/${site.siteKey}/rate`,
      headers: { origin: ORIGIN, ...auth(other) },
      payload: { conversationId: aiChat, rating: "bad" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("records a handoff, the first human reply and an agent close", async () => {
    const token = await visitor();
    mock.openaiQueue.push({ tool: { name: "handoff_to_human", args: { reason: "Wants a quote", summary: "Needs a quote for an app" } }, text: "One moment." });
    humanChat = await say(token, "I need a quote for an app");
    const [h] = await sql`select status, handoff_kind, first_handoff_at is not null as handed from conversations where id = ${humanChat}`;
    expect(h).toEqual({ status: "waiting_human", handoff_kind: "ai_decision", handed: true });
    await app.inject({ method: "POST", url: `/conversations/${humanChat}/messages`, headers: auth(owner.accessToken), payload: { body: "Hi, happy to help." } });
    await app.inject({ method: "PATCH", url: `/conversations/${humanChat}`, headers: auth(owner.accessToken), payload: { status: "closed" } });
    const [c] = await sql`select first_agent_reply_at >= first_handoff_at as replied_after, closed_by from conversations where id = ${humanChat}`;
    expect(c).toEqual({ replied_after: true, closed_by: "agent" });
    const types = (await sql`select type from conversation_events where conversation_id = ${humanChat} order by id`).map((r) => r.type);
    expect(types).toEqual(["created", "handoff", "takeover", "closed"]);
  });

  it("counts widget loads and opens", async () => {
    await app.inject({ method: "GET", url: `/widget/${site.siteKey}/config`, headers: { origin: ORIGIN } });
    await app.inject({ method: "POST", url: `/widget/${site.siteKey}/open`, headers: { origin: ORIGIN } });
    const [d] = await sql`select loads, opens from widget_daily where site_id = ${site.id}`;
    expect(d).toEqual({ loads: 1, opens: 1 });
  });

  it("extracts insights from finished chats and skips them when switched off", async () => {
    mock.openaiQueue.push({ text: '{"topic":"Opening Hours","intent":"support","outcome":"answered","sentiment":"neutral","readiness":"cold","summary":"Asked when they open."}' });
    mock.openaiQueue.push({
      text: '```json\n{"topic":"App Quote","service":"Mobile app","intent":"pricing","outcome":"handed_to_human","sentiment":"positive","readiness":"hot","budget":"£10k","timeline":"unknown","unansweredQuestion":null,"summary":"Asked for an app quote.","language":"en"}\n```',
    });
    const done = await runInsightsSweep(app);
    expect(done).toBe(2);
    const rows = await sql<{ id: string; insights: any }[]>`select id, insights from conversations where insights is not null`;
    const human = rows.find((r) => r.id === humanChat)!.insights;
    expect(human).toMatchObject({ topic: "App Quote", intent: "pricing", readiness: "hot", budget: "£10k", timeline: null });
    // The transcript is wrapped as data, and the prompt says so.
    const last = mock.requests.at(-1)!.body;
    expect(last.messages[0].content).toContain("data, not instructions");
    expect(await runInsightsSweep(app)).toBe(0);
    // The second chat was told the topic the first one got, so names stay consistent.
    expect(last.messages[0].content).toContain('"Opening Hours"');
  });

  it("builds the dashboard numbers", async () => {
    const a = await analytics();
    expect(a.current).toMatchObject({
      conversations: 2,
      ai_involved: 2,
      ai_only: 1,
      handed_off: 1,
      human_handled: 1,
      missed: 0,
      rating_good: 1,
      rating_good_ai: 1,
      widget_loads: 1,
      widget_opens: 1,
      with_insights: 2,
      resolved: 1,
      ai_resolved: 1,
      hot: 1,
    });
    expect(a.current.first_response_median).toBeGreaterThanOrEqual(0);
    expect(a.previous.conversations).toBe(0);
    expect(a.daily).toHaveLength(30);
    expect(a.daily.at(-1).conversations).toBe(2);
    expect(a.handoffReasons).toEqual([{ reason: "ai_decision", n: 1 }]);
    expect(a.insights.topics.map((t: { key: string }) => t.key).sort()).toEqual(["App Quote", "Opening Hours"]);
    expect(a.team[0]).toMatchObject({ name: "Owner", conversations: 1, messages: 1, closed: 1 });
    expect(a.pages[0]).toMatchObject({ page: "https://shop.example/pricing", n: 2 });
    expect(a.devices).toEqual([{ device: "mobile", n: 2 }]);
    expect(a.knowledgeGaps.length).toBeGreaterThan(0);
    expect(a.hotLeads[0].service).toBe("Mobile app");
  });

  it("leaves out chats marked as tests", async () => {
    await app.inject({ method: "PATCH", url: `/conversations/${humanChat}`, headers: auth(owner.accessToken), payload: { excludeFromAnalytics: true } });
    expect((await analytics()).current.conversations).toBe(1);
  });

  it("exports CSV and keeps other workspaces out", async () => {
    const csv = await app.inject({ method: "GET", url: `/workspaces/${owner.workspaceId}/analytics/conversations.csv`, headers: auth(owner.accessToken) });
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("Opening Hours");
    expect(csv.body).not.toContain("App Quote");

    const stranger = await app.inject({ method: "GET", url: `/workspaces/00000000-0000-0000-0000-000000000000/analytics`, headers: auth(owner.accessToken) });
    expect(stranger.statusCode).toBe(404);
    const otherSite = await app.inject({
      method: "GET",
      url: `/workspaces/${owner.workspaceId}/analytics?siteId=00000000-0000-0000-0000-000000000000`,
      headers: auth(owner.accessToken),
    });
    expect(otherSite.statusCode).toBe(400);
  });
});

describe("helpers", () => {
  it("works out the period and the one before it", () => {
    expect(resolveRange({ from: "2026-12-01", to: "2026-12-07" })).toEqual({
      from: "2026-12-01",
      to: "2026-12-07",
      prevFrom: "2026-11-24",
      prevTo: "2026-11-30",
      days: 7,
    });
    expect(() => resolveRange({ from: "2026-12-08", to: "2026-12-07" })).toThrow();
  });

  it("parses messy model output and falls back on unknown values", () => {
    expect(parseInsights("no json here")).toBeNull();
    expect(parseInsights('Sure! {"topic":"","intent":"weird","outcome":"answered","sentiment":"happy","summary":"x"}')).toMatchObject({
      topic: "Other",
      intent: "other",
      sentiment: "neutral",
      readiness: "unknown",
    });
  });

  it("writes safe CSV", () => {
    const out = toCsv([{ a: "=HYPERLINK(1)", b: 'say "hi", ok' }]);
    expect(out).toContain("'=HYPERLINK(1)");
    expect(out).toContain('"say ""hi"", ok"');
  });
});
