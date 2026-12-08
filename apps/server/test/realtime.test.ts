import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { io as connect, type Socket } from "socket.io-client";
import { EVENTS } from "@tc/shared";
import type { Sql } from "../src/db/index.js";
import { auth, registerOwner, setup } from "./helpers.js";

let app: FastifyInstance;
let sql: Sql;
let base: string;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let siteKey: string;
let visitorToken: string;
const ORIGIN = "https://terraconnect.co.uk";
const sockets: Socket[] = [];

function open(ns: string, authData: Record<string, string>, origin?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(`${base}${ns}`, {
      auth: authData,
      transports: ["websocket"],
      extraHeaders: origin ? { origin } : {},
      reconnection: false,
    });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => reject(e));
  });
}

const next = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));

beforeAll(async () => {
  ({ app, sql } = await setup());
  owner = await registerOwner(app);
  siteKey = (
    await app.inject({
      method: "POST",
      url: `/workspaces/${owner.workspaceId}/sites`,
      headers: auth(owner.accessToken),
      payload: { name: "Terraconnect", allowedDomains: ["terraconnect.co.uk"] },
    })
  ).json().siteKey;
  visitorToken = (
    await app.inject({ method: "POST", url: `/widget/${siteKey}/session`, headers: { origin: ORIGIN }, payload: {} })
  ).json().visitorToken;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  await app.close();
  await sql.end();
});

describe("realtime chat", () => {
  it("refuses an agent without a valid token", async () => {
    await expect(open("/agent", { token: "nope" })).rejects.toThrow("unauthorized");
  });

  it("refuses a visitor from a website that is not allowed", async () => {
    await expect(open("/visitor", { siteKey, token: visitorToken }, "https://evil.com")).rejects.toThrow("origin not allowed");
  });

  it("delivers messages both ways, with typing and read receipts", async () => {
    const agent = await open("/agent", { token: owner.accessToken });
    const visitor = await open("/visitor", { siteKey, token: visitorToken }, ORIGIN);

    // Visitor -> agent
    const incoming = next<{ conversation: { id: string; status: string }; message: { id: string; body: string } }>(agent, EVENTS.messageNew);
    const ack = await visitor.emitWithAck(EVENTS.messageSend, { body: "Hello, I need help with Microsoft 365", clientId: "v1" });
    expect(ack.ok).toBe(true);
    const got = await incoming;
    expect(got.message.body).toBe("Hello, I need help with Microsoft 365");
    expect(got.conversation.status).toBe("waiting_human");
    const conversationId = got.conversation.id;

    // Agent typing reaches the visitor
    const typing = next<{ isTyping: boolean; from: string }>(visitor, EVENTS.typing);
    await agent.emitWithAck(EVENTS.typing, { conversationId, isTyping: true });
    expect(await typing).toEqual({ isTyping: true, from: "agent" });

    // Agent reads the visitor's message -> visitor sees the read receipt
    const receipt = next<{ messageIds: string[] }>(visitor, EVENTS.messageRead);
    await agent.emitWithAck(EVENTS.messageRead, { conversationId, messageId: got.message.id });
    expect((await receipt).messageIds).toEqual([got.message.id]);

    // Agent -> visitor
    const reply = next<{ message: { body: string; senderType: string } }>(visitor, EVENTS.messageNew);
    const agentAck = await agent.emitWithAck(EVENTS.messageSend, { conversationId, body: "Happy to help. Which plan are you on?" });
    expect(agentAck.ok).toBe(true);
    expect((await reply).message).toMatchObject({ body: "Happy to help. Which plan are you on?", senderType: "agent" });
  });

  it("rejects an invalid payload with an error ack", async () => {
    const visitor = await open("/visitor", { siteKey, token: visitorToken }, ORIGIN);
    const ack = await visitor.emitWithAck(EVENTS.messageSend, { body: "" });
    expect(ack).toEqual({ ok: false, error: "Invalid payload" });
  });

  it("an agent cannot post into another workspace's conversation", async () => {
    const agent = await open("/agent", { token: owner.accessToken });
    const ack = await agent.emitWithAck(EVENTS.messageSend, { conversationId: "00000000-0000-4000-8000-000000000000", body: "x" });
    expect(ack).toEqual({ ok: false, error: "Conversation not found" });
  });
});
