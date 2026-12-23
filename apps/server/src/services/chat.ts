import type { Server as IOServer } from "socket.io";
import { EVENTS, type ConversationDTO, type ConversationStatus, type MessageDTO, type MessageMeta, type SenderType } from "@tc/shared";
import type { Sql } from "../db/index.js";

export const rooms = {
  workspace: (id: string) => `ws:${id}`,
  conversation: (id: string) => `conv:${id}`,
  visitor: (id: string) => `visitor:${id}`,
};

export const NAMESPACES = { agent: "/agent", visitor: "/visitor" } as const;

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_type: SenderType;
  sender_user_id: string | null;
  body: string;
  client_id: string | null;
  read_at: Date | null;
  created_at: Date;
  meta?: MessageMeta | null;
}

export function toMessageDTO(r: MessageRow): MessageDTO {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    senderType: r.sender_type,
    senderUserId: r.sender_user_id,
    body: r.body,
    clientId: r.client_id,
    createdAt: r.created_at.toISOString(),
    readAt: r.read_at ? r.read_at.toISOString() : null,
    ...(r.meta ? { meta: r.meta } : {}),
  };
}

interface ConversationRow {
  id: string;
  site_id: string;
  visitor_id: string;
  status: ConversationStatus;
  assignee_id: string | null;
  created_at: Date;
  last_message_at: Date | null;
  last_message_preview?: string | null;
  visitor_name?: string | null;
  visitor_email?: string | null;
  site_name?: string;
  handoff_summary?: string | null;
  unread_count?: number;
  rating?: "good" | "bad" | null;
  exclude_from_analytics?: boolean;
  insights?: ConversationDTO["insights"];
}

export function toConversationDTO(r: ConversationRow): ConversationDTO {
  return {
    id: r.id,
    siteId: r.site_id,
    visitorId: r.visitor_id,
    status: r.status,
    assigneeId: r.assignee_id,
    createdAt: r.created_at.toISOString(),
    lastMessageAt: r.last_message_at ? r.last_message_at.toISOString() : null,
    lastMessagePreview: r.last_message_preview ?? null,
    visitorName: r.visitor_name ?? null,
    visitorEmail: r.visitor_email ?? null,
    siteName: r.site_name,
    handoffSummary: r.handoff_summary ?? null,
    unreadCount: r.unread_count ?? 0,
    rating: r.rating ?? null,
    excludeFromAnalytics: r.exclude_from_analytics ?? false,
    insights: r.insights ?? null,
  };
}

export async function getConversation(sql: Sql, id: string): Promise<ConversationDTO | null> {
  const rows = await sql<ConversationRow[]>`
    select c.*, v.name as visitor_name, v.email as visitor_email, s.name as site_name,
      (select body from messages m where m.conversation_id = c.id order by created_at desc limit 1) as last_message_preview,
      (select count(*)::int from messages m where m.conversation_id = c.id and m.sender_type = 'visitor' and m.read_at is null) as unread_count
    from conversations c
    join visitors v on v.id = c.visitor_id
    join sites s on s.id = c.site_id
    where c.id = ${id}`;
  return rows[0] ? toConversationDTO(rows[0]) : null;
}

/** Latest open conversation for a visitor, or a new one. New chats start with the AI when the site has it on, otherwise they wait for a human. */
export async function openConversationForVisitor(sql: Sql, siteId: string, visitorId: string): Promise<string> {
  const existing = await sql<{ id: string }[]>`
    select id from conversations
    where visitor_id = ${visitorId} and site_id = ${siteId} and status <> 'closed'
    order by created_at desc limit 1`;
  if (existing[0]) return existing[0].id;
  const [ai] = await sql<{ ready: boolean }[]>`
    select (enabled and provider_id is not null and model is not null) as ready from site_ai where site_id = ${siteId}`;
  const status = ai?.ready ? "ai" : "waiting_human";
  const waiting = status === "waiting_human";
  const created = await sql<{ id: string }[]>`
    insert into conversations (site_id, visitor_id, status, handoff_at, first_handoff_at, handoff_kind, entry_page, device)
    select ${siteId}, ${visitorId}, ${status}, ${waiting ? sql`now()` : null}, ${waiting ? sql`now()` : null}, ${waiting ? "no_ai" : null},
      left(v.meta->>'pageUrl', 500),
      case when v.meta->>'userAgent' ~* 'ipad|tablet' then 'tablet'
           when v.meta->>'userAgent' ~* 'mobi|iphone|android' then 'mobile'
           when v.meta->>'userAgent' is not null then 'desktop' end
    from visitors v where v.id = ${visitorId}
    returning id`;
  return created[0]!.id;
}

export async function createMessage(
  sql: Sql,
  input: { conversationId: string; senderType: SenderType; senderUserId?: string | null; body: string; clientId?: string | null; meta?: MessageMeta | null },
): Promise<{ message: MessageDTO; created: boolean }> {
  const clientId = input.clientId ?? null;
  return sql.begin(async (tx) => {
    const inserted = await tx<MessageRow[]>`
      insert into messages (conversation_id, sender_type, sender_user_id, body, client_id, meta)
      values (${input.conversationId}, ${input.senderType}, ${input.senderUserId ?? null}, ${input.body}, ${clientId},
        ${input.meta ? tx.json(input.meta as never) : null})
      on conflict do nothing
      returning *`;
    if (inserted[0]) {
      await tx`update conversations set last_message_at = ${inserted[0].created_at} where id = ${input.conversationId}`;
      return { message: toMessageDTO(inserted[0]), created: true };
    }
    // Same clientId sent twice (retry after a dropped connection): return the stored message.
    const existing = await tx<MessageRow[]>`
      select * from messages where conversation_id = ${input.conversationId} and client_id = ${clientId}`;
    return { message: toMessageDTO(existing[0]!), created: false };
  });
}

export async function listMessages(sql: Sql, conversationId: string, before?: string, limit = 50): Promise<MessageDTO[]> {
  const rows = before
    ? await sql<MessageRow[]>`
        select * from messages where conversation_id = ${conversationId} and created_at < ${before}
        order by created_at desc limit ${limit}`
    : await sql<MessageRow[]>`
        select * from messages where conversation_id = ${conversationId} order by created_at desc limit ${limit}`;
  return rows.reverse().map(toMessageDTO);
}

/** Push a new message to the agents of the workspace and to the visitor's open widgets. */
export function broadcastMessage(io: IOServer | undefined, workspaceId: string, conversation: ConversationDTO, message: MessageDTO): void {
  if (!io) return;
  io.of(NAMESPACES.agent).to(rooms.workspace(workspaceId)).emit(EVENTS.messageNew, { conversation, message });
  io.of(NAMESPACES.visitor).to(rooms.visitor(conversation.visitorId)).emit(EVENTS.messageNew, { message });
}

export function broadcastConversation(io: IOServer | undefined, workspaceId: string, conversation: ConversationDTO): void {
  if (!io) return;
  io.of(NAMESPACES.agent).to(rooms.workspace(workspaceId)).emit(EVENTS.conversationUpdated, { conversation });
  // The widget only needs to know when its chat is closed or reopened.
  io.of(NAMESPACES.visitor)
    .to(rooms.visitor(conversation.visitorId))
    .emit(EVENTS.conversationUpdated, { conversationId: conversation.id, status: conversation.status });
}

/** The visitor ends their open chat from the widget. Returns the closed conversation id, or null if none was open. */
export async function endConversationByVisitor(io: IOServer | undefined, sql: Sql, workspaceId: string, visitorId: string): Promise<string | null> {
  const rows = await sql<{ id: string }[]>`
    update conversations set status = 'closed', closed_by = 'visitor'
    where id = (select id from conversations where visitor_id = ${visitorId} and status <> 'closed' order by created_at desc limit 1)
    returning id`;
  const id = rows[0]?.id;
  if (!id) return null;
  const { message } = await createMessage(sql, { conversationId: id, senderType: "system", body: "The visitor ended the chat." });
  const conversation = (await getConversation(sql, id))!;
  broadcastMessage(io, workspaceId, conversation, message);
  broadcastConversation(io, workspaceId, conversation);
  return id;
}

/** Mark messages from the other side as read; returns the ids marked. */
export async function markRead(sql: Sql, conversationId: string, readerSide: "agent" | "visitor", upTo: string): Promise<string[]> {
  const rows =
    readerSide === "agent"
      ? await sql<{ id: string }[]>`
          update messages set read_at = now()
          where conversation_id = ${conversationId} and read_at is null and sender_type = 'visitor'
            and created_at <= (select created_at from messages where id = ${upTo})
          returning id`
      : await sql<{ id: string }[]>`
          update messages set read_at = now()
          where conversation_id = ${conversationId} and read_at is null and sender_type in ('agent', 'ai', 'system')
            and created_at <= (select created_at from messages where id = ${upTo})
          returning id`;
  return rows.map((r) => r.id);
}

export const DEFAULT_AUTO_CLOSE_MINUTES = 5;
export const AUTO_CLOSE_MESSAGE = "This chat ended because there was no activity for a few minutes.";

/**
 * Ends quiet chats: no message for the site's autoCloseMinutes (default 5), and the last message was not the
 * visitor's (a visitor still waiting for an answer is never cut off). Automatic system notes are ignored. Returns the ids closed.
 */
export async function closeIdleConversations(io: IOServer | undefined, sql: Sql): Promise<string[]> {
  const rows = await sql<{ id: string; workspace_id: string }[]>`
    with idle as (
      select c.id, s.workspace_id, coalesce(c.last_message_at, c.created_at) as lm
      from conversations c join sites s on s.id = c.site_id
      where c.status in ('ai', 'human')
        and coalesce((s.settings->>'autoCloseMinutes')::int, ${DEFAULT_AUTO_CLOSE_MINUTES}) > 0
        and coalesce(c.last_message_at, c.created_at)
          < now() - make_interval(mins => coalesce((s.settings->>'autoCloseMinutes')::int, ${DEFAULT_AUTO_CLOSE_MINUTES}))
        -- automatic notes (a sent quote request, a handover note) don't count: look at the last real message
        and (select m.sender_type from messages m where m.conversation_id = c.id and m.sender_type <> 'system'
             order by m.created_at desc limit 1) in ('ai', 'agent')
      limit 200
    )
    update conversations c set status = 'closed', closed_by = 'system'
    from idle where c.id = idle.id and c.status in ('ai', 'human')
      and coalesce(c.last_message_at, c.created_at) = idle.lm -- a message that just arrived keeps it open
    returning c.id, idle.workspace_id`;
  for (const r of rows) {
    const { message } = await createMessage(sql, { conversationId: r.id, senderType: "system", body: AUTO_CLOSE_MESSAGE });
    const conversation = (await getConversation(sql, r.id))!;
    broadcastMessage(io, r.workspace_id, conversation, message);
    broadcastConversation(io, r.workspace_id, conversation);
  }
  return rows.map((r) => r.id);
}
