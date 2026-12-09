import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { inQuietHours, shouldNotify } from "../src/services/push.js";
import { auth, registerOwner, sentPushes, setup } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let agentToken: string;
let agentId: string;
let site: { id: string; siteKey: string };
const ORIGIN = "https://terraconnect.co.uk";
const OWNER_TOKEN = "ExponentPushToken[ownerphone000001]";
const AGENT_TOKEN = "ExponentPushToken[agentphone000001]";

const settle = () => new Promise((r) => setTimeout(r, 150));

async function visitorSays(body: string, visitorToken?: string) {
  const token = visitorToken ?? (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json().visitorToken;
  const res = await app.inject({ method: "POST", url: `/widget/${site.siteKey}/messages`, headers: { origin: ORIGIN, ...auth(token) }, payload: { body } });
  await settle();
  return { conversationId: res.json().conversationId as string, visitorToken: token as string };
}

beforeAll(async () => {
  ({ app, sql } = await setup());
  owner = await registerOwner(app);
  site = (await app.inject({ method: "POST", url: `/workspaces/${owner.workspaceId}/sites`, headers: auth(owner.accessToken), payload: { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"] } })).json();
  const added = await app.inject({
    method: "POST",
    url: `/workspaces/${owner.workspaceId}/members`,
    headers: auth(owner.accessToken),
    payload: { email: "agent@example.com", name: "Agent", password: "agent-password-123", role: "agent" },
  });
  agentId = added.json().id;
  agentToken = (await app.inject({ method: "POST", url: "/auth/login", payload: { email: "agent@example.com", password: "agent-password-123" } })).json().accessToken;
  await app.inject({ method: "POST", url: "/devices", headers: auth(owner.accessToken), payload: { token: OWNER_TOKEN, platform: "ios" } });
  await app.inject({ method: "POST", url: "/devices", headers: auth(agentToken), payload: { token: AGENT_TOKEN, platform: "android", appVersion: "1.0.0" } });
});
beforeEach(() => {
  sentPushes.length = 0;
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("rules", () => {
  it("quiet hours, including ones that cross midnight", () => {
    const at = (h: number, m = 0) => new Date(Date.UTC(2027, 0, 15, h, m)); // January: London = UTC
    expect(inQuietHours("22:00", "07:00", "Europe/London", at(23))).toBe(true);
    expect(inQuietHours("22:00", "07:00", "Europe/London", at(6, 59))).toBe(true);
    expect(inQuietHours("22:00", "07:00", "Europe/London", at(7))).toBe(false);
    expect(inQuietHours("12:00", "13:00", "Europe/London", at(12, 30))).toBe(true);
    expect(inQuietHours(null, null, "Europe/London", at(3))).toBe(false);
  });

  it("who gets which alert", () => {
    const r = (mode: "all" | "handoffs" | "mine" | "off") => ({ user_id: "u1", mode, quiet_start: null, quiet_end: null, timezone: "Europe/London" });
    const base = { conversationId: "c", workspaceId: "w", title: "t", body: "b" };
    expect(shouldNotify(r("all"), { type: "new_chat", ...base })).toBe(true);
    expect(shouldNotify(r("handoffs"), { type: "new_chat", ...base })).toBe(false);
    expect(shouldNotify(r("handoffs"), { type: "handoff", ...base })).toBe(true);
    expect(shouldNotify(r("mine"), { type: "handoff", ...base })).toBe(false);
    expect(shouldNotify(r("mine"), { type: "message", ...base, assigneeId: "u1", status: "human" })).toBe(true);
    expect(shouldNotify(r("all"), { type: "message", ...base, assigneeId: "u2", status: "human" })).toBe(false);
    expect(shouldNotify(r("all"), { type: "message", ...base, assigneeId: null, status: "ai" })).toBe(false);
    expect(shouldNotify(r("off"), { type: "realert", ...base })).toBe(false);
    expect(shouldNotify(r("mine"), { type: "realert", ...base })).toBe(true);
  });
});

describe("push notifications", () => {
  it("rejects tokens that are not Expo push tokens", async () => {
    const res = await app.inject({ method: "POST", url: "/devices", headers: auth(owner.accessToken), payload: { token: "nope", platform: "ios" } });
    expect(res.statusCode).toBe(400);
  });

  it("alerts both phones when a new chat needs a person (no AI on this site)", async () => {
    await visitorSays("Hi, my server is down!");
    expect(sentPushes.map((p) => p.to).sort()).toEqual([AGENT_TOKEN, OWNER_TOKEN].sort());
    expect(sentPushes[0]).toMatchObject({ title: "New chat on Terraconnect, needs a person", body: "Visitor: Hi, my server is down!", data: { type: "handoff" }, priority: "high" });
  });

  it("after an agent takes the chat, only that agent is alerted", async () => {
    const { conversationId, visitorToken } = await visitorSays("Hello");
    await app.inject({ method: "POST", url: `/conversations/${conversationId}/messages`, headers: auth(agentToken), payload: { body: "Hi, I'm here" } });
    sentPushes.length = 0;
    await visitorSays("Great, thanks", visitorToken);
    expect(sentPushes.map((p) => p.to)).toEqual([AGENT_TOKEN]);
    expect(sentPushes[0]!.data).toEqual({ conversationId, type: "message" });
  });

  it("respects each agent's settings", async () => {
    await app.inject({ method: "PUT", url: "/me/notifications", headers: auth(agentToken), payload: { mode: "mine", quietStart: null, quietEnd: null } });
    await app.inject({ method: "PUT", url: "/me/notifications", headers: auth(owner.accessToken), payload: { mode: "off", quietStart: "22:00", quietEnd: "07:00" } });
    const prefs = (await app.inject({ method: "GET", url: "/me/notifications", headers: auth(owner.accessToken) })).json();
    expect(prefs).toMatchObject({ mode: "off", quietStart: "22:00", quietEnd: "07:00", devices: 1 });
    await visitorSays("Anyone?");
    expect(sentPushes).toHaveLength(0);
    await app.inject({ method: "PUT", url: "/me/notifications", headers: auth(agentToken), payload: { mode: "handoffs", quietStart: null, quietEnd: null } });
    await app.inject({ method: "PUT", url: "/me/notifications", headers: auth(owner.accessToken), payload: { mode: "handoffs", quietStart: null, quietEnd: null } });
  });

  it("re-alerts when nobody answers a waiting chat, once", async () => {
    const { conversationId } = await visitorSays("Please help");
    await sql`update conversations set handoff_at = now() - interval '3 minutes' where id = ${conversationId}`;
    sentPushes.length = 0;
    expect(await app.ctx.push.realertStale()).toBe(2);
    expect(sentPushes[0]).toMatchObject({ title: "Still waiting: Terraconnect", data: { type: "realert" } });
    expect(await app.ctx.push.realertStale()).toBe(0);
  });

  it("does not re-alert once an agent has replied", async () => {
    const { conversationId } = await visitorSays("Help again");
    await sql`update conversations set handoff_at = now() - interval '3 minutes' where id = ${conversationId}`;
    await sql`insert into messages (conversation_id, sender_type, sender_user_id, body) values (${conversationId}, 'agent', ${agentId}, 'On it')`;
    expect(await app.ctx.push.realertStale()).toBe(0);
  });

  it("forgets phones that Expo reports as unregistered", async () => {
    await app.inject({ method: "POST", url: "/devices", headers: auth(agentToken), payload: { token: "ExponentPushToken[Deadphone0000001]", platform: "ios" } });
    await visitorSays("Ping");
    const [row] = await sql`select 1 from devices where push_token = 'ExponentPushToken[Deadphone0000001]'`;
    expect(row).toBeUndefined();
  });

  it("returns visitor details for the app's info panel", async () => {
    const { conversationId } = await visitorSays("Info please");
    const res = (await app.inject({ method: "GET", url: `/conversations/${conversationId}`, headers: auth(agentToken) })).json();
    expect(res.conversation.id).toBe(conversationId);
    expect(res.visitor).toMatchObject({ conversations: 1 });
    expect(Array.isArray(res.leads)).toBe(true);
  });

  it("removes a phone on sign-out", async () => {
    await app.inject({ method: "DELETE", url: "/devices", headers: auth(owner.accessToken), payload: { token: OWNER_TOKEN } });
    const [row] = await sql`select 1 from devices where push_token = ${OWNER_TOKEN}`;
    expect(row).toBeUndefined();
  });
});
