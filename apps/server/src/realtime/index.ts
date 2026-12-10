import type { FastifyInstance } from "fastify";
import { Server as IOServer, type Socket } from "socket.io";
import { EVENTS, messageBodySchema } from "@tc/shared";
import { z } from "zod";
import { originAllowed } from "../lib/origin.js";
import { HttpError } from "../lib/errors.js";
import { endConversationByVisitor, getConversation, markRead, NAMESPACES, rooms } from "../services/chat.js";
import { agentSend } from "../routes/conversations.js";
import { visitorSend } from "../routes/widget.js";
import { handoff } from "../ai/engine.js";

type Ack = (res: { ok: true; data?: unknown } | { ok: false; error: string }) => void;

const agentSendSchema = z.object({ conversationId: z.string().uuid(), body: messageBodySchema, clientId: z.string().max(64).optional() });
const agentTypingSchema = z.object({ conversationId: z.string().uuid(), isTyping: z.boolean() });
const agentReadSchema = z.object({ conversationId: z.string().uuid(), messageId: z.string().uuid() });
const visitorSendSchema = z.object({ body: messageBodySchema, clientId: z.string().max(64).optional() });
const visitorTypingSchema = z.object({ isTyping: z.boolean() });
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

function handler<T>(socket: Socket, schema: z.ZodType<T>, allow: () => boolean, fn: (data: T) => Promise<unknown>) {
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
      if (!(err instanceof HttpError)) socket.nsp.server.engine.emit("app_error", err);
      reply({ ok: false, error: message });
    }
  };
}

export function attachRealtime(app: FastifyInstance): IOServer {
  const { sql, tokens, config } = app.ctx;
  const io = new IOServer(app.server, {
    path: "/socket.io",
    // Origins are checked per namespace below (agents by token, visitors by the site's allowed domains).
    cors: { origin: true, credentials: false },
    maxHttpBufferSize: 64 * 1024,
  });
  io.engine.on("app_error", (err: unknown) => app.log.error(err));

  // ---------- Agents: admin console and mobile app ----------
  const agents = io.of(NAMESPACES.agent);
  agents.use(async (socket, next) => {
    try {
      const token = String(socket.handshake.auth?.token ?? "");
      const claims = await tokens.verifyAgent(token);
      socket.data.userId = claims.sub;
      // Load memberships before "connection" fires, so handlers are registered synchronously
      // and no event sent right after connecting is lost.
      const memberships = await sql<{ workspace_id: string }[]>`select workspace_id from memberships where user_id = ${claims.sub}`;
      socket.data.workspaceIds = memberships.map((m) => m.workspace_id);
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  agents.on("connection", (socket) => {
    const userId: string = socket.data.userId;
    const workspaceIds = new Set<string>(socket.data.workspaceIds);
    for (const wid of workspaceIds) socket.join(rooms.workspace(wid));
    const allow = limiter(20, 10_000);

    async function convWorkspace(conversationId: string): Promise<string> {
      const rows = await sql<{ workspace_id: string }[]>`
        select s.workspace_id from conversations c join sites s on s.id = c.site_id where c.id = ${conversationId}`;
      const wid = rows[0]?.workspace_id;
      if (!wid || !workspaceIds.has(wid)) throw new HttpError(404, "Conversation not found");
      return wid;
    }

    socket.on(
      EVENTS.messageSend,
      handler(socket, agentSendSchema, allow, async (d) => {
        const wid = await convWorkspace(d.conversationId);
        const res = await agentSend(app, wid, d.conversationId, userId, d.body, d.clientId);
        return res.message;
      }),
    );

    socket.on(
      EVENTS.typing,
      handler(socket, agentTypingSchema, allow, async (d) => {
        await convWorkspace(d.conversationId);
        const conv = await getConversation(sql, d.conversationId);
        io.of(NAMESPACES.visitor).to(rooms.visitor(conv!.visitorId)).emit(EVENTS.typing, { isTyping: d.isTyping, from: "agent" });
      }),
    );

    socket.on(
      EVENTS.messageRead,
      handler(socket, agentReadSchema, allow, async (d) => {
        await convWorkspace(d.conversationId);
        const ids = await markRead(sql, d.conversationId, "agent", d.messageId);
        const conv = await getConversation(sql, d.conversationId);
        if (ids.length) io.of(NAMESPACES.visitor).to(rooms.visitor(conv!.visitorId)).emit(EVENTS.messageRead, { messageIds: ids });
        return { messageIds: ids };
      }),
    );
  });

  // ---------- Visitors: the website widget ----------
  const visitors = io.of(NAMESPACES.visitor);
  visitors.use(async (socket, next) => {
    try {
      const siteKey = String(socket.handshake.auth?.siteKey ?? "");
      const token = String(socket.handshake.auth?.token ?? "");
      const [site] = await sql<{ id: string; workspace_id: string; allowed_domains: string[] }[]>`
        select id, workspace_id, allowed_domains from sites where site_key = ${siteKey}`;
      if (!site) return next(new Error("unknown site"));
      if (!originAllowed(socket.handshake.headers.origin, site.allowed_domains, config.WIDGET_ALLOW_LOCALHOST)) {
        return next(new Error("origin not allowed"));
      }
      const claims = await tokens.verifyVisitor(token);
      if (claims.site !== site.id) return next(new Error("unauthorized"));
      socket.data.visitorId = claims.sub;
      socket.data.siteId = site.id;
      socket.data.workspaceId = site.workspace_id;
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  visitors.on("connection", (socket) => {
    const { visitorId, siteId, workspaceId } = socket.data as { visitorId: string; siteId: string; workspaceId: string };
    socket.join(rooms.visitor(visitorId));
    const allow = limiter(10, 10_000);

    async function openConversationId(): Promise<string | undefined> {
      const rows = await sql<{ id: string }[]>`
        select id from conversations where visitor_id = ${visitorId} and status <> 'closed' order by created_at desc limit 1`;
      return rows[0]?.id;
    }

    socket.on(
      EVENTS.messageSend,
      handler(socket, visitorSendSchema, allow, async (d) => {
        const res = await visitorSend(app, siteId, workspaceId, visitorId, d.body, d.clientId);
        return res;
      }),
    );

    socket.on(
      EVENTS.conversationEnd,
      handler(socket, z.object({}).passthrough(), allow, async () => {
        const conversationId = await endConversationByVisitor(io, sql, workspaceId, visitorId);
        return { conversationId };
      }),
    );

    socket.on(
      EVENTS.requestHuman,
      handler(socket, z.object({}).passthrough(), allow, async () => {
        const conversationId = await openConversationId();
        if (!conversationId) return { status: "none" };
        const conv = (await getConversation(sql, conversationId))!;
        if (conv.status === "ai") await handoff(app, workspaceId, conv, "Visitor asked for a person", null, true, "visitor_request");
        return { status: "waiting_human" };
      }),
    );

    socket.on(
      EVENTS.typing,
      handler(socket, visitorTypingSchema, allow, async (d) => {
        const conversationId = await openConversationId();
        if (!conversationId) return;
        agents.to(rooms.workspace(workspaceId)).emit(EVENTS.typing, { conversationId, isTyping: d.isTyping, from: "visitor" });
      }),
    );

    socket.on(
      EVENTS.messageRead,
      handler(socket, visitorReadSchema, allow, async (d) => {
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
