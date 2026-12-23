import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { AUTO_CLOSE_MESSAGE, closeIdleConversations } from "../src/services/chat.js";
import { auth, registerOwner, setup } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let site: { id: string; siteKey: string };
const ORIGIN = "https://shop.example";

/** A chat with the given status whose messages are `minutesAgo` old, last one from `last`. */
async function chat(status: string, last: "visitor" | "ai" | "agent", minutesAgo: number) {
  const s = (await app.inject({ method: "POST", url: `/widget/${site.siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })).json();
  const id = (
    await app.inject({ method: "POST", url: `/widget/${site.siteKey}/messages`, headers: { origin: ORIGIN, ...auth(s.visitorToken) }, payload: { body: "Hello" } })
  ).json().conversationId as string;
  if (last !== "visitor") await sql`insert into messages (conversation_id, sender_type, body) values (${id}, ${last}, 'Reply')`;
  await sql`update messages set created_at = now() - make_interval(mins => ${minutesAgo}) where conversation_id = ${id}`;
  await sql`update conversations set status = ${status}, last_message_at = now() - make_interval(mins => ${minutesAgo}) where id = ${id}`;
  return id;
}
const statusOf = async (id: string) => (await sql`select status, closed_by from conversations where id = ${id}`)[0];

beforeAll(async () => {
  ({ app, sql } = await setup());
  owner = await registerOwner(app);
  site = (
    await app.inject({ method: "POST", url: `/workspaces/${owner.workspaceId}/sites`, headers: auth(owner.accessToken), payload: { name: "Shop", allowedDomains: ["shop.example"] } })
  ).json();
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("ending quiet chats", () => {
  it("ends chats quiet for 5 minutes after the AI or a person replied, and tells the visitor", async () => {
    const ai = await chat("ai", "ai", 6);
    const human = await chat("human", "agent", 6);
    const fresh = await chat("ai", "ai", 2);
    const closed = await closeIdleConversations(undefined, sql);
    expect(closed.sort()).toEqual([ai, human].sort());
    expect(await statusOf(ai)).toEqual({ status: "closed", closed_by: "system" });
    expect((await statusOf(fresh))!.status).toBe("ai");
    const [last] = await sql`select sender_type, body from messages where conversation_id = ${ai} order by created_at desc limit 1`;
    expect(last).toEqual({ sender_type: "system", body: AUTO_CLOSE_MESSAGE });
    const [ev] = await sql`select type, reason from conversation_events where conversation_id = ${ai} order by id desc limit 1`;
    expect(ev).toEqual({ type: "closed", reason: "system" });
  });

  it("never ends a chat where the visitor is still waiting for an answer", async () => {
    const waiting = await chat("waiting_human", "ai", 30);
    const unanswered = await chat("human", "visitor", 30);
    expect(await closeIdleConversations(undefined, sql)).toEqual([]);
    expect((await statusOf(waiting))!.status).toBe("waiting_human");
    expect((await statusOf(unanswered))!.status).toBe("human");
  });

  it("ignores automatic notes after the last reply, like a sent quote request", async () => {
    const sent = await chat("ai", "ai", 10);
    const asked = await chat("ai", "visitor", 10);
    for (const id of [sent, asked])
      await sql`insert into messages (conversation_id, sender_type, body, created_at) values (${id}, 'system', 'Quote request sent.', now() - interval '8 minutes')`;
    expect(await closeIdleConversations(undefined, sql)).toEqual([sent]);
    expect((await statusOf(asked))!.status).toBe("ai");
    await sql`update conversations set status = 'closed' where id = ${asked}`;
  });

  it("follows the website's setting, and 0 switches it off", async () => {
    await app.inject({ method: "PATCH", url: `/sites/${site.id}`, headers: auth(owner.accessToken), payload: { settings: { autoCloseMinutes: 0 } } });
    const id = await chat("ai", "ai", 120);
    expect(await closeIdleConversations(undefined, sql)).toEqual([]);
    await app.inject({ method: "PATCH", url: `/sites/${site.id}`, headers: auth(owner.accessToken), payload: { settings: { autoCloseMinutes: 60 } } });
    expect(await closeIdleConversations(undefined, sql)).toEqual([id]);
  });
});
