import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { io as connect, type Socket } from "socket.io-client";
import { EVENTS, type MessageDTO } from "@tc/shared";
import type { Sql } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { closeIdleConversations } from "../src/services/chat.js";
import { PushService, shouldNotify } from "../src/services/push.js";
import { auth, registerOwner, setup } from "./helpers.js";

/** Races, dropped connections and odd input: things that only show up on a busy or a bad day. */

let app: FastifyInstance;
let sql: Sql;
let base: string;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
const ORIGIN = "https://terraconnect.co.uk";
const sockets: Socket[] = [];

type Method = "GET" | "POST" | "PATCH" | "DELETE";
const req = (method: Method, url: string, payload?: object, token = owner.accessToken) => app.inject({ method, url, headers: auth(token), payload });

const session = async (payload: object = {}) =>
  (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload })).json() as {
    visitorToken: string;
    conversationId: string | null;
    messages: MessageDTO[];
  };

const widget = (path: string, token: string, payload: object = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/widget/${site.siteKey}${path}`, headers: { origin: ORIGIN, ...auth(token), ...headers }, payload });

async function addMember(email: string, role: "agent" | "admin") {
  const password = "member-password-123";
  const added = await req("POST", `/workspaces/${owner.workspaceId}/members`, { email, name: email, password, role });
  expect(added.statusCode, added.body).toBe(201);
  const login = (await app.inject({ method: "POST", url: "/auth/login", payload: { email, password } })).json();
  return { id: added.json().id as string, token: login.accessToken as string, refreshToken: login.refreshToken as string, password };
}

function open(ns: string, authData: Record<string, string>, origin?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(`${base}${ns}`, { auth: authData, transports: ["websocket"], extraHeaders: origin ? { origin } : {}, reconnection: false, forceNew: true });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
  });
}
const next = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  ({ app, sql } = await setup());
});
afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  await app.close();
  await sql.end();
});

describe("sign-up and database start", () => {
  it("two people registering at the same moment don't both become the first owner", async () => {
    const attempts = await Promise.all(
      ["owner@example.com", "other@example.com"].map((email) =>
        app.inject({ method: "POST", url: "/auth/register", payload: { email, password: "correct-horse-battery", name: "Owner", workspaceName: "Terra Connect" } }),
      ),
    );
    expect(attempts.map((r) => r.statusCode).sort()).toEqual([201, 403]);
    owner = attempts.find((r) => r.statusCode === 201)!.json();
    site = (await req("POST", `/workspaces/${owner.workspaceId}/sites`, { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"] })).json();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  it("two servers starting together don't run the same migration twice", async () => {
    await expect(Promise.all([migrate(sql, () => {}), migrate(sql, () => {})])).resolves.toBeDefined();
  });
});

describe("team access", () => {
  it("a password change closes the person's live connections and ends their other sessions", async () => {
    const m = await addMember("change@example.com", "agent");
    const s = await open("/agent", { token: m.token });
    const gone = next(s, "disconnect");
    const res = await req("POST", "/me/password", { currentPassword: m.password, newPassword: "another-password-456" }, m.token);
    expect(res.statusCode, res.body).toBeLessThan(300);
    await gone;
    expect((await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: m.refreshToken } })).statusCode).toBe(401);
  });

  it("a removed team member stops getting chats and can't answer them, without waiting for the token to expire", async () => {
    const m = await addMember("leaver@example.com", "agent");
    const s = await open("/agent", { token: m.token });
    const v = await session();
    const { conversationId } = (await widget("/messages", v.visitorToken, { body: "Before" })).json();
    expect((await s.emitWithAck(EVENTS.messageSend, { conversationId, body: "Hello" })).ok).toBe(true);

    expect((await req("DELETE", `/workspaces/${owner.workspaceId}/members/${m.id}`)).statusCode).toBeLessThan(300);
    const seen: string[] = [];
    s.on(EVENTS.messageNew, (e: { message: MessageDTO }) => seen.push(e.message.body));
    await widget("/messages", v.visitorToken, { body: "After" });
    await tick(100);
    expect(seen).toEqual([]);
    expect(await s.emitWithAck(EVENTS.messageSend, { conversationId, body: "Still here" })).toMatchObject({ ok: false });
  });

  it("a new team member gets chats on a connection that was already open", async () => {
    const m = await addMember("mover@example.com", "agent");
    await req("DELETE", `/workspaces/${owner.workspaceId}/members/${m.id}`);
    const s = await open("/agent", { token: m.token });
    await req("POST", `/workspaces/${owner.workspaceId}/members`, { email: "mover@example.com", name: "Mover", password: m.password, role: "agent" });
    const got = next<{ message: MessageDTO }>(s, EVENTS.messageNew);
    await widget("/messages", (await session()).visitorToken, { body: "Welcome back" });
    expect((await got).message.body).toBe("Welcome back");
  });

  it("two owners leaving at the same moment can't leave the workspace without one", async () => {
    const second = await addMember("second@example.com", "admin");
    await sql`update memberships set role = 'owner' where user_id = ${second.id}`;
    const results = await Promise.all([
      req("PATCH", `/workspaces/${owner.workspaceId}/members/${second.id}`, { role: "agent" }),
      req("PATCH", `/workspaces/${owner.workspaceId}/members/${owner.userId}`, { role: "agent" }, second.token),
    ]);
    const [{ n }] = await sql<[{ n: number }]>`select count(*)::int as n from memberships where workspace_id = ${owner.workspaceId} and role = 'owner'`;
    expect(n).toBeGreaterThan(0);
    expect(results.filter((r) => r.statusCode < 300)).toHaveLength(1);
    await sql`update memberships set role = 'owner' where user_id = ${owner.userId}`;
    await sql`update memberships set role = 'agent' where user_id = ${second.id}`;
  });
});

describe("website settings", () => {
  it("saving one setting keeps the others, also when two people save at once", async () => {
    await req("PATCH", `/sites/${site.id}`, { settings: { greeting: "Hi!", autoCloseMinutes: 7 } });
    await Promise.all([
      req("PATCH", `/sites/${site.id}`, { settings: { greeting: "Hello!" } }),
      req("PATCH", `/sites/${site.id}`, { settings: { assistantName: "Robin" } }),
    ]);
    const [row] = await sql<{ settings: object }[]>`select settings from sites where id = ${site.id}`;
    expect(row!.settings).toMatchObject({ greeting: "Hello!", assistantName: "Robin", autoCloseMinutes: 7 });
  });
});

describe("messages", () => {
  it("first messages sent at the same moment end up in one chat", async () => {
    const v = await session();
    const sent = await Promise.all(["One", "Two", "Three"].map((body) => widget("/messages", v.visitorToken, { body })));
    expect(new Set(sent.map((r) => r.json().conversationId)).size).toBe(1);
  });

  it("a retry with the same id is stored once", async () => {
    const v = await session();
    const sent = await Promise.all([1, 2].map(() => widget("/messages", v.visitorToken, { body: "Only once", clientId: "same" })));
    expect(sent[0]!.json().message.id).toBe(sent[1]!.json().message.id);
    expect((await session({ visitorToken: v.visitorToken })).messages).toHaveLength(1);
  });

  it("accepts a message with characters the database can't store, and refuses one with nothing else", async () => {
    const v = await session({ pageUrl: "javascript:alert(1)" });
    expect((await widget("/messages", v.visitorToken, { body: "Hi\u0000!" })).json().message.body).toBe("Hi!");
    expect((await widget("/messages", v.visitorToken, { body: "\u0000" })).statusCode).toBe(400);
    const odd = await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: { name: "a\u0000b" } });
    expect(odd.statusCode).toBeLessThan(500);
    const [visitor] = await sql<{ meta: { pageUrl: string | null } }[]>`select meta from visitors order by created_at desc limit 1 offset ${odd.statusCode === 200 ? 1 : 0}`;
    expect(visitor!.meta.pageUrl).toBeNull();
  });

  it("pages back through a long chat without skipping messages of the same moment", async () => {
    const v = await session();
    const { conversationId } = (await widget("/messages", v.visitorToken, { body: "first" })).json();
    await sql`insert into messages (conversation_id, sender_type, body, created_at)
      select ${conversationId}, 'visitor', 'n' || i, now() + interval '1 minute' from generate_series(1, 120) i`;
    const seen = new Set<string>();
    let before: string | undefined;
    for (;;) {
      const page: MessageDTO[] = (await req("GET", `/conversations/${conversationId}/messages${before ? `?before=${before}` : ""}`)).json();
      if (!page.length) break;
      page.forEach((m) => seen.add(m.id));
      before = page[0]!.id;
    }
    expect(seen.size).toBe(121);
    expect((await req("GET", `/conversations/${conversationId}/messages?before=${encodeURIComponent(new Date().toISOString())}`)).json()).toHaveLength(1);
    expect((await req("GET", `/conversations/${conversationId}/messages?before=nonsense`)).statusCode).toBe(400);
  });

  it("doesn't tell the visitor which account answered", async () => {
    const v = await session();
    const { conversationId } = (await widget("/messages", v.visitorToken, { body: "Who are you?" })).json();
    const s = await open("/visitor", { siteKey: site.siteKey, token: v.visitorToken }, ORIGIN);
    const got = next<{ message: MessageDTO }>(s, EVENTS.messageNew);
    const reply = await req("POST", `/conversations/${conversationId}/messages`, { body: "Sam from the team" });
    expect(reply.json().senderUserId ?? reply.json().message?.senderUserId).toBe(owner.userId);
    expect((await got).message.senderUserId).toBeNull();
    expect((await session({ visitorToken: v.visitorToken })).messages.map((m) => m.senderUserId)).toEqual([null, null]);
  });

  it("filters by 'mine' both ways", async () => {
    const list = async (q: string) => (await req("GET", `/workspaces/${owner.workspaceId}/conversations${q}`)).json() as { assigneeId: string | null }[];
    const mine = await list("?mine=true");
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((c) => c.assigneeId === owner.userId)).toBe(true);
    expect((await list("?mine=false")).length).toBe((await list("")).length);
  });

  it("an idle close that can't be announced doesn't stop the others", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { conversationId } = (await widget("/messages", (await session()).visitorToken, { body: "hello" })).json();
      await req("POST", `/conversations/${conversationId}/messages`, { body: "Hi, how can I help?" });
      ids.push(conversationId);
    }
    await sql`update conversations set last_message_at = now() - interval '1 hour' where id = any(${ids}::uuid[])`;
    await sql.unsafe(`create function refuse_note() returns trigger language plpgsql as $$ begin
      if new.sender_type = 'system' and new.conversation_id = '${ids[0]}' then raise exception 'no'; end if; return new; end $$;
      create trigger refuse_note before insert on messages for each row execute function refuse_note()`);
    const problems: unknown[] = [];
    const closed = await closeIdleConversations(app.ctx.io, sql, { warn: (o) => problems.push(o) });
    await sql.unsafe("drop trigger refuse_note on messages; drop function refuse_note()");
    expect(closed).toEqual(expect.arrayContaining(ids));
    expect(problems).toHaveLength(1);
    const [note] = await sql`select 1 from messages where conversation_id = ${ids[1]!} and sender_type = 'system'`;
    expect(note).toBeDefined();
  });
});

describe("rate limits behind a proxy", () => {
  it("counts each visitor apart, and one flooding visitor is stopped", async () => {
    const start = (ip: string) =>
      app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN, "x-forwarded-for": ip }, payload: {}, remoteAddress: "172.18.0.5" });
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await start("203.0.113.7")).statusCode);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect((await start("203.0.113.8")).statusCode).toBe(200);
  });

  it("ignores a made-up address from somebody who isn't behind the proxy", async () => {
    const start = (claimed: string) =>
      app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN, "x-forwarded-for": claimed }, payload: {}, remoteAddress: "198.51.100.9" });
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await start(`203.0.113.${100 + i}`)).statusCode);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });
});

describe("talk to a person without a live connection", () => {
  it("answers 'none' before a chat exists and needs the visitor's own token", async () => {
    const v = await session();
    expect((await widget("/human", v.visitorToken)).json()).toEqual({ status: "none" });
    expect((await widget("/human", "nope")).statusCode).toBe(401);
    await widget("/messages", v.visitorToken, { body: "hello" });
    expect((await widget("/human", v.visitorToken)).json()).toEqual({ status: "waiting_human" });
  });
});

describe("phone alerts", () => {
  it("a broken push service never affects the chat", async () => {
    const warnings: unknown[] = [];
    const log = { ...app.log, warn: (o: unknown) => warnings.push(o) } as unknown as FastifyInstance["log"];
    await req("POST", "/devices", { token: "ExponentPushToken[relphone00000001]", platform: "ios" });
    const push = new PushService(sql, async () => Promise.reject(new Error("Expo is down")), log);
    await expect(push.notify({ type: "handoff", workspaceId: owner.workspaceId, conversationId: site.id, title: "t", body: "b" })).resolves.toBe(0);
    expect(warnings).toHaveLength(1);
  });

  it("copes with a time zone the server doesn't know", () => {
    const r = { user_id: "u", mode: "all" as const, quiet_start: "22:00", quiet_end: "07:00", timezone: "Mars/Olympus" };
    const ev = { type: "new_chat" as const, workspaceId: "w", conversationId: "c", title: "", body: "" };
    expect(shouldNotify(r, ev, new Date("2026-12-01T12:00:00Z"))).toBe(true);
    expect(shouldNotify(r, ev, new Date("2026-12-01T23:30:00Z"))).toBe(false);
  });
});
