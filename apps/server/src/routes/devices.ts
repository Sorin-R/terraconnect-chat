import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { agentAuth, assertUuid, conversationWorkspace, requireWorkspaceRole } from "../lib/access.js";
import { notFound } from "../lib/errors.js";
import { getConversation } from "../services/chat.js";

const deviceSchema = z.object({
  token: z.string().trim().regex(/^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,}\]$/, "Not an Expo push token"),
  platform: z.enum(["ios", "android"]),
  appVersion: z.string().max(40).optional(),
});

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const prefsSchema = z.object({
  mode: z.enum(["all", "handoffs", "mine", "off"]),
  quietStart: time.nullable(),
  quietEnd: time.nullable(),
  timezone: z.string().max(60).default("Europe/London"),
});

export async function deviceRoutes(app: FastifyInstance) {
  const { sql, tokens } = app.ctx;
  app.addHook("preHandler", agentAuth(tokens));

  /** The mobile app registers its push token after login (and on every start). A token moves to whoever signed in last. */
  app.post("/devices", async (req) => {
    const b = deviceSchema.parse(req.body);
    await sql`
      insert into devices (user_id, push_token, platform, app_version) values (${req.userId!}, ${b.token}, ${b.platform}, ${b.appVersion ?? null})
      on conflict (push_token) do update set user_id = excluded.user_id, platform = excluded.platform,
        app_version = excluded.app_version, last_seen_at = now()`;
    return { ok: true };
  });

  app.delete("/devices", async (req) => {
    const { token } = z.object({ token: z.string().max(200) }).parse(req.body);
    await sql`delete from devices where push_token = ${token} and user_id = ${req.userId!}`;
    return { ok: true };
  });

  app.get("/me/notifications", async (req) => {
    const [p] = await sql<{ mode: string; quiet_start: string | null; quiet_end: string | null; timezone: string }[]>`
      select mode, to_char(quiet_start, 'HH24:MI') as quiet_start, to_char(quiet_end, 'HH24:MI') as quiet_end, timezone
      from notification_prefs where user_id = ${req.userId!}`;
    const [{ n }] = await sql<[{ n: number }]>`select count(*)::int as n from devices where user_id = ${req.userId!}`;
    return { mode: p?.mode ?? "handoffs", quietStart: p?.quiet_start ?? null, quietEnd: p?.quiet_end ?? null, timezone: p?.timezone ?? "Europe/London", devices: n };
  });

  app.put("/me/notifications", async (req) => {
    const b = prefsSchema.parse(req.body);
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: b.timezone });
    } catch {
      b.timezone = "Europe/London";
    }
    await sql`
      insert into notification_prefs (user_id, mode, quiet_start, quiet_end, timezone, updated_at)
      values (${req.userId!}, ${b.mode}, ${b.quietStart}, ${b.quietEnd}, ${b.timezone}, now())
      on conflict (user_id) do update set mode = excluded.mode, quiet_start = excluded.quiet_start,
        quiet_end = excluded.quiet_end, timezone = excluded.timezone, updated_at = now()`;
    return b;
  });

  /** Everything the app's visitor panel shows about one conversation. */
  app.get<{ Params: { id: string } }>("/conversations/:id", async (req) => {
    assertUuid(req.params.id, "Conversation not found");
    const { workspaceId } = await conversationWorkspace(sql, req.params.id);
    await requireWorkspaceRole(sql, workspaceId, req.userId!, "agent");
    const conversation = await getConversation(sql, req.params.id);
    if (!conversation) throw notFound("Conversation not found");
    const [visitor] = await sql<{ name: string | null; email: string | null; meta: Record<string, unknown>; created_at: Date; last_seen_at: Date }[]>`
      select name, email, meta, created_at, last_seen_at from visitors where id = ${conversation.visitorId}`;
    const leads = await sql`select name, email, phone, company, notes, created_at as "createdAt" from leads where visitor_id = ${conversation.visitorId} order by created_at desc`;
    const [{ n }] = await sql<[{ n: number }]>`select count(*)::int as n from conversations where visitor_id = ${conversation.visitorId}`;
    const [assignee] = conversation.assigneeId ? await sql<{ name: string }[]>`select name from users where id = ${conversation.assigneeId}` : [];
    return {
      conversation,
      assigneeName: assignee?.name ?? null,
      visitor: {
        name: visitor?.name ?? null,
        email: visitor?.email ?? null,
        pageUrl: (visitor?.meta?.pageUrl as string | undefined) ?? null,
        userAgent: (visitor?.meta?.userAgent as string | undefined) ?? null,
        firstSeen: visitor?.created_at.toISOString() ?? null,
        lastSeen: visitor?.last_seen_at.toISOString() ?? null,
        conversations: n,
      },
      leads,
    };
  });
}
