import type { FastifyInstance } from "fastify";
import { Server as IOServer, type Socket } from "socket.io";
import { EVENTS, messageBodySchema } from "@tc/shared";
import { z } from "zod";
import { originAllowed } from "../lib/origin.js";
import { HttpError } from "../lib/errors.js";
import { endConversationByVisitor, markRead, NAMESPACES, rooms } from "../services/chat.js";
import { agentSend } from "../routes/conversations.js";
import { visitorSend } from "../routes/widget.js";
import { requestHuman } from "../ai/engine.js";

interface AgentSocketData {
  userId: string;
  workspaceIds: string[];
}
interface VisitorSocketData {
  visitorId: string;
  siteId: string;
  workspaceId: string;
}

type Ack = (res: { ok: true; data?: unknown } | { ok: false; error: string }) => void;

const agentSendSchema = z.object({ conversationId: z.string().uuid(), body: messageBodySchema, clientId: z.string().max(64).optional() });
const agentTypingSchema = z.object({ conversationId: z.string().uuid(), isTyping: z.boolean() });
const agentReadSchema = z.object({ conversationId: z.string().uuid(), messageId: z.string().uuid() });
const visitorSendSchema = z.object({ body: messageBodySchema, clientId: z.string().max(64).optional() });
const visitorTypingSchema = z.object({ isTyping: z.boolean() });
const emptySchema = z.looseObject({});
const visitorReadSchema = z.object({ messageId: z.string().uuid() });

/** Small per-socket limiter so one client cannot flood the server. */
function limiter(max: number, perMs: number) {
  let tokens = max;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(max, tokens + ((now - last) / perMs) * max);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

function handler<T>(log: FastifyInstance["log"], schema: z.ZodType<T>, allow: () => boolean, fn: (data: T) => Promise<unknown>) {
  return async (raw: unknown, ack?: Ack) => {
    const reply: Ack = typeof ack === "function" ? ack : () => {};
    if (!allow()) return reply({ ok: false, error: "Too many messages, slow down" });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return reply({ ok: false, error: "Invalid payload" });
    try {
      const data = await fn(parsed.data);
      reply({ ok: true, data });
    } catch (err) {
      const message = err instanceof HttpError ? err.message : "Server error";
      if (!(err instanceof HttpError)) log.error(err);
      reply({ ok: false, error: message });
    }
  };
}

/** Lets a socket in when `check` finds nothing wrong with it. Anything unexpected (a bad token, mostly) keeps it out. */
const gate = (check: (socket: Socket) => Promise<string | null>) => (socket: Socket, next: (err?: Error) => void) =>
  void check(socket).then(
    (problem) => next(problem ? new Error(problem) : undefined),
    () => next(new Error("unauthorized")),
  );

/** Text from the handshake, which can hold anything. */
const handshakeText = (socket: Socket, name: string): string => {
  const value = (socket.handshake.auth as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
};

export function attachRealtime(app: FastifyInstance): IOServer {
  const { sql, tokens, config } = app.ctx;
  const io = new IOServer(app.server, {
    path: "/socket.io",
    // Origins are checked per namespace below (agents by token, visitors by the site's allowed domains).
    cors: { origin: true, credentials: false },
    maxHttpBufferSize: 64 * 1024,
  });

  // ---------- Agents: admin console and mobile app ----------
  const agents = io.of(NAMESPACES.agent);
  agents.use(
    gate(async (socket) => {
      const claims = await tokens.verifyAgent(handshakeText(socket, "token"));
      // Load memberships before "connection" fires, so handlers are registered synchronously
      // and no event sent right after connecting is lost.
      const memberships = await sql<{ workspace_id: string }[]>`select workspace_id from memberships where user_id = ${claims.sub}`;
      socket.data = { userId: claims.sub, workspaceIds: memberships.map((m) => m.workspace_id) } satisfies AgentSocketData;
      return null;
    }),
  );

  agents.on("connection", (socket) => {
    const { userId, workspaceIds } = socket.data as AgentSocketData;
    void socket.join([rooms.user(userId), ...workspaceIds.map(rooms.workspace)]);
    const allow = limiter(20, 10_000);
    const allowTyping = limiter(20, 10_000);

    /** The conversation's workspace and visitor. Membership is checked every time, so a removed person loses access at once. */
    async function openTo(conversationId: string): Promise<{ workspaceId: string; visitorId: string }> {
      const [row] = await sql<{ workspace_id: string; visitor_id: string }[]>`
        select s.workspace_id, c.visitor_id from conversations c join sites s on s.id = c.site_id
        join memberships m on m.workspace_id = s.workspace_id and m.user_id = ${userId}
        where c.id = ${conversationId}`;
      if (!row) throw new HttpError(404, "Conversation not found");
      return { workspaceId: row.workspace_id, visitorId: row.visitor_id };
    }

    socket.on(
      EVENTS.messageSend,
      handler(app.log, agentSendSchema, allow, async (d) => {
        const { workspaceId } = await openTo(d.conversationId);
        const res = await agentSend(app, workspaceId, d.conversationId, userId, d.body, d.clientId);
        return res.message;
      }),
    );

    socket.on(
      EVENTS.typing,
      handler(app.log, agentTypingSchema, allowTyping, async (d) => {
        const { visitorId } = await openTo(d.conversationId);
        io.of(NAMESPACES.visitor).to(rooms.visitor(visitorId)).emit(EVENTS.typing, { isTyping: d.isTyping, from: "agent" });
      }),
    );

    socket.on(
      EVENTS.messageRead,
      handler(app.log, agentReadSchema, allow, async (d) => {
        const { visitorId } = await openTo(d.conversationId);
        const ids = await markRead(sql, d.conversationId, "agent", d.messageId);
        if (ids.length) io.of(NAMESPACES.visitor).to(rooms.visitor(visitorId)).emit(EVENTS.messageRead, { messageIds: ids });
        return { messageIds: ids };
      }),
    );
  });

  // ---------- Visitors: the website widget ----------
  const visitors = io.of(NAMESPACES.visitor);
  visitors.use(
    gate(async (socket) => {
      const [site] = await sql<{ id: string; workspace_id: string; allowed_domains: string[] }[]>`
        select id, workspace_id, allowed_domains from sites where site_key = ${handshakeText(socket, "siteKey")}`;
      if (!site) return "unknown site";
      if (!originAllowed(socket.handshake.headers.origin, site.allowed_domains, config.WIDGET_ALLOW_LOCALHOST)) {
        return "origin not allowed";
      }
      const claims = await tokens.verifyVisitor(handshakeText(socket, "token"));
      if (claims.site !== site.id) return "unauthorized";
      socket.data = { visitorId: claims.sub, siteId: site.id, workspaceId: site.workspace_id } satisfies VisitorSocketData;
      return null;
    }),
  );

  visitors.on("connection", (socket) => {
    const { visitorId, siteId, workspaceId } = socket.data as VisitorSocketData;
    void socket.join(rooms.visitor(visitorId));
    const allow = limiter(10, 10_000);
    // Counted apart from messages, so somebody who types fast can still send what they typed.
    const allowTyping = limiter(20, 10_000);

    async function openConversationId(): Promise<string | undefined> {
      const rows = await sql<{ id: string }[]>`
        select id from conversations where visitor_id = ${visitorId} and status <> 'closed' order by created_at desc limit 1`;
      return rows[0]?.id;
    }

    socket.on(
      EVENTS.messageSend,
      handler(app.log, visitorSendSchema, allow, async (d) => {
        const res = await visitorSend(app, siteId, workspaceId, visitorId, d.body, d.clientId);
        return res;
      }),
    );

    socket.on(
      EVENTS.conversationEnd,
      handler(app.log, emptySchema, allow, async () => {
        const conversationId = await endConversationByVisitor(io, sql, workspaceId, visitorId);
        return { conversationId };
      }),
    );

    socket.on(
      EVENTS.requestHuman,
      handler(app.log, emptySchema, allow, () => requestHuman(app, workspaceId, visitorId)),
    );

    socket.on(
      EVENTS.typing,
      handler(app.log, visitorTypingSchema, allowTyping, async (d) => {
        const conversationId = await openConversationId();
        if (!conversationId) return;
        agents.to(rooms.workspace(workspaceId)).emit(EVENTS.typing, { conversationId, isTyping: d.isTyping, from: "visitor" });
      }),
    );

    socket.on(
      EVENTS.messageRead,
      handler(app.log, visitorReadSchema, allow, async (d) => {
        const conversationId = await openConversationId();
        if (!conversationId) return { messageIds: [] };
        const ids = await markRead(sql, conversationId, "visitor", d.messageId);
        if (ids.length) agents.to(rooms.workspace(workspaceId)).emit(EVENTS.messageRead, { conversationId, messageIds: ids });
        return { messageIds: ids };
      }),
    );
  });

  return io;
}
