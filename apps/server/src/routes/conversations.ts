import type { FastifyInstance } from "fastify";
import { CONVERSATION_STATUSES, messageBodySchema, updateConversationSchema, type ConversationStatus } from "@tc/shared";
import { z } from "zod";
import { agentAuth, assertUuid, conversationWorkspace, requireWorkspaceRole } from "../lib/access.js";
import { badRequest } from "../lib/errors.js";
import {
  broadcastConversation,
  broadcastMessage,
  createMessage,
  getConversation,
  listMessages,
  toConversationDTO,
} from "../services/chat.js";

const listQuery = z.object({
  status: z.enum(CONVERSATION_STATUSES).optional(),
  siteId: z.string().uuid().optional(),
  mine: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function conversationRoutes(app: FastifyInstance) {
  const { sql, tokens } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/conversations", async (req) => {
    assertUuid(req.params.wid);
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "agent");
    const q = listQuery.parse(req.query);
    const rows = await sql<Parameters<typeof toConversationDTO>[0][]>`
      select c.*, v.name as visitor_name, v.email as visitor_email, s.name as site_name,
        (select body from messages m where m.conversation_id = c.id order by created_at desc limit 1) as last_message_preview,
        (select count(*)::int from messages m where m.conversation_id = c.id and m.sender_type = 'visitor' and m.read_at is null) as unread_count
      from conversations c
      join sites s on s.id = c.site_id
      join visitors v on v.id = c.visitor_id
      where s.workspace_id = ${req.params.wid}
        ${q.status ? sql`and c.status = ${q.status}` : sql``}
        ${q.siteId ? sql`and c.site_id = ${q.siteId}` : sql``}
        ${q.mine ? sql`and c.assignee_id = ${req.userId!}` : sql``}
      order by coalesce(c.last_message_at, c.created_at) desc
      limit ${q.limit}`;
    return rows.map(toConversationDTO);
  });

  app.get<{ Params: { id: string }; Querystring: { before?: string } }>("/conversations/:id/messages", async (req) => {
    assertUuid(req.params.id, "Conversation not found");
    const { workspaceId } = await conversationWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, workspaceId, req.userId!, "agent");
    const before = req.query.before;
    if (before && Number.isNaN(Date.parse(before))) throw badRequest("before must be a date");
    return listMessages(sql, req.params.id, before);
  });

  const sendSchema = z.object({ body: messageBodySchema, clientId: z.string().max(64).optional() });

  app.post<{ Params: { id: string } }>("/conversations/:id/messages", async (req, reply) => {
    assertUuid(req.params.id, "Conversation not found");
    const { workspaceId } = await conversationWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, workspaceId, req.userId!, "agent");
    const body = sendSchema.parse(req.body);
    const result = await agentSend(app, workspaceId, req.params.id, req.userId!, body.body, body.clientId);
    reply.code(result.created ? 201 : 200);
    return result.message;
  });

  app.patch<{ Params: { id: string } }>("/conversations/:id", async (req) => {
    assertUuid(req.params.id, "Conversation not found");
    const { workspaceId } = await conversationWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, workspaceId, req.userId!, "agent");
    const body = updateConversationSchema.parse(req.body);
    if (body.assigneeId) {
      const member = await sql`select 1 from memberships where workspace_id = ${workspaceId} and user_id = ${body.assigneeId}`;
      if (!member.length) throw badRequest("Assignee is not a member of this workspace");
    }
    if (body.status !== undefined) {
      await sql`update conversations set status = ${body.status}, closed_by = ${body.status === "closed" ? "agent" : null} where id = ${req.params.id}`;
    }
    if (body.excludeFromAnalytics !== undefined) {
      await sql`update conversations set exclude_from_analytics = ${body.excludeFromAnalytics} where id = ${req.params.id}`;
    }
    if (body.assigneeId !== undefined) await sql`update conversations set assignee_id = ${body.assigneeId} where id = ${req.params.id}`;
    const conversation = (await getConversation(sql, req.params.id))!;
    broadcastConversation(app.ctx.io, workspaceId, conversation);
    return conversation;
  });
}

/**
 * An agent replying takes the chat over from the AI (or the waiting queue) and assigns it to them
 * if nobody has it yet. Shared by REST and Socket.IO.
 */
export async function agentSend(
  app: FastifyInstance,
  workspaceId: string,
  conversationId: string,
  userId: string,
  body: string,
  clientId?: string,
) {
  const { sql, io } = app.ctx;
  const result = await createMessage(sql, { conversationId, senderType: "agent", senderUserId: userId, body, clientId });
  if (result.created) {
    await sql`
      update conversations set
        status = case when status in ('ai', 'waiting_human') then 'human'::conversation_status else status end,
        assignee_id = coalesce(assignee_id, ${userId}),
        first_agent_reply_at = coalesce(first_agent_reply_at, now())
      where id = ${conversationId}`;
  }
  const conversation = (await getConversation(sql, conversationId))!;
  if (result.created) broadcastMessage(io, workspaceId, conversation, result.message);
  return { ...result, conversation };
}

export type { ConversationStatus };
