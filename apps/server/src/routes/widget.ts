import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { messageBodySchema, visitorSessionSchema, type ConversationDTO, type SiteSettings } from "@tc/shared";
import { z } from "zod";
import { bearer } from "../lib/access.js";
import { originAllowed } from "../lib/origin.js";
import { forbidden, notFound, unauthorized } from "../lib/errors.js";
import { requestHuman, scheduleAiTurn } from "../ai/engine.js";
import { cancelSubmission, confirmSubmission } from "../services/forms.js";
import { addVisitorMessage, broadcastMessage, endConversationByVisitor, forVisitor, getConversation, listMessages } from "../services/chat.js";
import type { PushEvent } from "../services/push.js";

interface SiteRow {
  id: string;
  workspace_id: string;
  name: string;
  site_key: string;
  allowed_domains: string[];
  settings: SiteSettings;
}

const KEY_RE = /^tc_[A-Za-z0-9_-]{8,64}$/;

/** Public endpoints the widget calls from visitors' browsers. Protected by the site's allowed domains. */
export async function widgetRoutes(app: FastifyInstance) {
  const { sql, tokens, config } = app.ctx;

  async function loadSite(req: FastifyRequest, siteKey: string): Promise<SiteRow> {
    if (!KEY_RE.test(siteKey)) throw notFound("Unknown site");
    const [site] = await sql<SiteRow[]>`select * from sites where site_key = ${siteKey}`;
    if (!site) throw notFound("Unknown site");
    if (!originAllowed(req.headers.origin, site.allowed_domains, config.WIDGET_ALLOW_LOCALHOST)) {
      throw forbidden("This website is not allowed to use this chat");
    }
    return site;
  }

  function cors(req: FastifyRequest, reply: FastifyReply) {
    // Only reached after loadSite accepted the origin.
    reply.header("Access-Control-Allow-Origin", req.headers.origin!);
    reply.header("Vary", "Origin");
  }

  async function visitorFromToken(req: FastifyRequest, site: SiteRow): Promise<string> {
    const token = bearer(req);
    if (!token) throw unauthorized("Missing visitor token");
    try {
      const claims = await tokens.verifyVisitor(token);
      if (claims.site !== site.id) throw new Error("site mismatch");
      return claims.sub;
    } catch {
      throw unauthorized("Invalid visitor token");
    }
  }

  app.options("/widget/:siteKey/*", async (req, reply) => {
    const { siteKey } = req.params as { siteKey: string };
    await loadSite(req, siteKey);
    cors(req, reply);
    reply.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    reply.header("Access-Control-Max-Age", "600");
    reply.code(204).send();
  });

  app.get<{ Params: { siteKey: string } }>("/widget/:siteKey/config", async (req, reply) => {
    const site = await loadSite(req, req.params.siteKey);
    cors(req, reply);
    await countWidget(site.id, "loads");
    return { siteId: site.id, name: site.name, settings: site.settings };
  });

  // Day boundaries in the server's time zone, so the funnel lines up with the analytics charts.
  const countWidget = (siteId: string, what: "loads" | "opens") =>
    sql`insert into widget_daily (site_id, day, ${sql(what)}) values (${siteId}, (now() at time zone ${config.TIMEZONE})::date, 1)
      on conflict (site_id, day) do update set ${sql(what)} = widget_daily.${sql(what)} + 1`.catch((err) => app.log.warn({ err }, "widget count failed"));

  /** The visitor opened the chat panel (counted once per page view by the widget). */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/open",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      await countWidget(site.id, "opens");
      return reply.code(204).send();
    },
  );

  const rateSchema = z.object({ conversationId: z.string().uuid(), rating: z.enum(["good", "bad"]) });

  /** Thumbs up or down at the end of a chat. Only the visitor of that chat can rate it. */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/rate",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      const body = rateSchema.parse(req.body);
      const rows = await sql`update conversations set rating = ${body.rating}, rated_at = now()
        where id = ${body.conversationId} and visitor_id = ${visitorId} and site_id = ${site.id} returning id`;
      if (!rows.length) throw notFound("Conversation not found");
      return reply.code(204).send();
    },
  );

  /** Start or resume a visitor session. Returns a token the widget keeps in localStorage. */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/session",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const body = visitorSessionSchema.parse(req.body ?? {});
      let visitorId: string | undefined;
      if (body.visitorToken) {
        try {
          const claims = await tokens.verifyVisitor(body.visitorToken);
          if (claims.site === site.id) visitorId = claims.sub;
        } catch {
          /* expired or foreign token: start a new visitor */
        }
      }
      const meta = sql.json({ pageUrl: body.pageUrl ?? null, userAgent: req.headers["user-agent"] ?? null });
      if (visitorId) {
        const updated = await sql`
          update visitors set last_seen_at = now(),
            name = coalesce(${body.name ?? null}, name), email = coalesce(${body.email ?? null}, email), meta = ${meta}
          where id = ${visitorId} and site_id = ${site.id} returning id`;
        if (!updated.length) visitorId = undefined;
      }
      if (!visitorId) {
        const [v] = await sql<{ id: string }[]>`
          insert into visitors (site_id, name, email, meta) values (${site.id}, ${body.name ?? null}, ${body.email ?? null}, ${meta})
          returning id`;
        visitorId = v!.id;
      }
      const conv = await sql<{ id: string }[]>`
        select id from conversations where visitor_id = ${visitorId} and status <> 'closed' order by created_at desc limit 1`;
      return {
        visitorId,
        visitorToken: await tokens.signVisitor(visitorId, site.id),
        conversationId: conv[0]?.id ?? null,
        messages: conv[0] ? (await listMessages(sql, conv[0].id)).map(forVisitor) : [],
      };
    },
  );

  const sendSchema = z.object({ body: messageBodySchema, clientId: z.string().max(64).optional() });

  /** REST fallback for sending when the WebSocket is unavailable. */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/messages",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      const body = sendSchema.parse(req.body);
      return visitorSend(app, site.id, site.workspace_id, visitorId, body.body, body.clientId);
    },
  );

  /** The visitor pressed "Send request" on a form summary card. Only that visitor can send it. */
  app.post<{ Params: { siteKey: string; id: string } }>(
    "/widget/:siteKey/forms/:id/send",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      if (!z.string().uuid().safeParse(req.params.id).success) throw notFound("Request not found");
      return confirmSubmission(app, site, visitorId, req.params.id);
    },
  );

  /** The visitor pressed "Edit": the card closes and the assistant asks what to change. */
  app.post<{ Params: { siteKey: string; id: string } }>(
    "/widget/:siteKey/forms/:id/edit",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      if (!z.string().uuid().safeParse(req.params.id).success) throw notFound("Request not found");
      const res = await cancelSubmission(app, site, visitorId, req.params.id);
      if (res.status === "cancelled" && res.conversationId) {
        const sent = await visitorSend(app, site.id, site.workspace_id, visitorId, "I'd like to change something in my request.");
        return { status: res.status, message: sent.message };
      }
      return { status: res.status };
    },
  );

  /** "Talk to a person" when the WebSocket is unavailable. */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/human",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      return requestHuman(app, site.workspace_id, visitorId);
    },
  );

  /** REST fallback for "End chat" when the WebSocket is unavailable. */
  app.post<{ Params: { siteKey: string } }>(
    "/widget/:siteKey/end",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const site = await loadSite(req, req.params.siteKey);
      cors(req, reply);
      const visitorId = await visitorFromToken(req, site);
      return { conversationId: await endConversationByVisitor(app.ctx.io, sql, site.workspace_id, visitorId) };
    },
  );
}

export async function visitorSend(
  app: FastifyInstance,
  siteId: string,
  workspaceId: string,
  visitorId: string,
  body: string,
  clientId?: string,
) {
  const { sql, io, push } = app.ctx;
  const { conversationId, message, created } = await addVisitorMessage(sql, siteId, visitorId, body, clientId);
  await sql`update visitors set last_seen_at = now() where id = ${visitorId}`;
  const conversation = await getConversation(sql, conversationId);
  if (created && conversation) {
    broadcastMessage(io, workspaceId, conversation, message);
    if (conversation.status === "ai") scheduleAiTurn(app, conversationId);
    const [{ n }] = await sql<[{ n: number }]>`select count(*)::int as n from messages where conversation_id = ${conversationId} and sender_type = 'visitor'`;
    void push.notify(visitorMessageAlert(conversation, workspaceId, body, n === 1));
  }
  return { conversationId, message: forVisitor(message) };
}

/** The phone alert for a visitor's message: a new chat (with the AI, or waiting for a person), or one more message. */
function visitorMessageAlert(conversation: ConversationDTO, workspaceId: string, body: string, isFirst: boolean): PushEvent {
  const who = conversation.visitorName ?? conversation.visitorEmail ?? "Visitor";
  const site = conversation.siteName ?? "Website";
  const chat = { conversationId: conversation.id, workspaceId };
  if (!isFirst) {
    return { ...chat, type: "message", assigneeId: conversation.assigneeId, status: conversation.status, title: `${who} · ${site}`, body };
  }
  return conversation.status === "ai"
    ? { ...chat, type: "new_chat", title: `New chat on ${site}`, body: `${who}: ${body}` }
    : { ...chat, type: "handoff", title: `New chat on ${site}, needs a person`, body: `${who}: ${body}` };
}
