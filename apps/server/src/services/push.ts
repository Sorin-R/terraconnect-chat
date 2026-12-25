import type { FastifyInstance } from "fastify";
import type { Sql } from "../db/index.js";

/**
 * Push notifications through Expo's push service, which delivers to Apple (APNs) and Google (FCM).
 * Who gets alerted depends on each agent's mode:
 *   all      every new chat and every visitor message in unassigned chats
 *   handoffs chats handed to humans, and messages in chats waiting for a human
 *   mine     only chats assigned to them
 *   off      nothing
 * Messages in an assigned chat always go to the assignee (unless off). Quiet hours mute everything but re-alerts.
 */
export type PushMode = "all" | "handoffs" | "mine" | "off";
export type PushEvent =
  | { type: "new_chat"; conversationId: string; workspaceId: string; title: string; body: string }
  | { type: "handoff"; conversationId: string; workspaceId: string; title: string; body: string }
  | { type: "message"; conversationId: string; workspaceId: string; assigneeId: string | null; status: string; title: string; body: string }
  | { type: "realert"; conversationId: string; workspaceId: string; title: string; body: string };

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  sound: "default";
  channelId: string;
  categoryId: string;
  priority: "high";
}

export interface PushTicket {
  status: "ok" | "error";
  details?: { error?: string };
}
export type PushTransport = (messages: PushMessage[]) => Promise<PushTicket[]>;

const EXPO_URL = "https://exp.host/--/api/v2/push/send";

export function expoTransport(accessToken?: string): PushTransport {
  return async (messages) => {
    const tickets: PushTicket[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      const res = await fetch(EXPO_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(messages.slice(i, i + 100)),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Expo push service returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const { data } = (await res.json()) as { data?: PushTicket[] };
      // One ticket per message, in order; pad if the service sent fewer.
      tickets.push(...messages.slice(i, i + 100).map((_, k): PushTicket => data?.[k] ?? { status: "error" }));
    }
    return tickets;
  };
}

/** "HH:MM" in a time zone. One the server doesn't know (from an old phone) counts as London. */
function clock(timeZone: string, now: Date): string {
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone }).format(now).slice(0, 5);
  } catch {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "Europe/London" }).format(now).slice(0, 5);
  }
}

export function inQuietHours(start: string | null, end: string | null, timezone: string, now = new Date()): boolean {
  if (!start || !end) return false;
  const cur = clock(timezone, now);
  const s = start.slice(0, 5);
  const e = end.slice(0, 5);
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e;
}

interface Recipient {
  user_id: string;
  mode: PushMode;
  quiet_start: string | null;
  quiet_end: string | null;
  timezone: string;
}

export function shouldNotify(r: Recipient, ev: PushEvent, now = new Date()): boolean {
  if (r.mode === "off") return false;
  if (ev.type === "realert") return true;
  if (inQuietHours(r.quiet_start, r.quiet_end, r.timezone, now)) return false;
  switch (ev.type) {
    case "new_chat":
      return r.mode === "all";
    case "handoff":
      return r.mode === "all" || r.mode === "handoffs";
    case "message":
      if (ev.assigneeId) return ev.assigneeId === r.user_id;
      if (ev.status === "ai") return false;
      return r.mode === "all" || r.mode === "handoffs";
  }
}

export class PushService {
  constructor(
    private sql: Sql,
    private transport: PushTransport,
    private log: FastifyInstance["log"],
  ) {}

  /** Alerts the right phones and returns how many messages went out. Never throws: a failed alert must not affect the chat. */
  async notify(ev: PushEvent): Promise<number> {
    try {
      return await this.send(ev);
    } catch (err) {
      this.log.warn({ err }, "push send failed");
      return 0;
    }
  }

  private async send(ev: PushEvent): Promise<number> {
    const recipients = await this.sql<Recipient[]>`
      select m.user_id, coalesce(p.mode, 'handoffs') as mode, p.quiet_start::text, p.quiet_end::text, coalesce(p.timezone, 'Europe/London') as timezone
      from memberships m left join notification_prefs p on p.user_id = m.user_id
      where m.workspace_id = ${ev.workspaceId}`;
    const userIds = recipients.filter((r) => shouldNotify(r, ev)).map((r) => r.user_id);
    if (!userIds.length) return 0;
    const devices = await this.sql<{ push_token: string; platform: string }[]>`
      select push_token, platform from devices where user_id = any(${userIds}::uuid[]) and platform <> 'web'`;
    if (!devices.length) return 0;
    const messages: PushMessage[] = devices.map((d) => ({
      to: d.push_token,
      title: ev.title,
      body: ev.body.length > 180 ? `${ev.body.slice(0, 177)}…` : ev.body,
      data: { conversationId: ev.conversationId, type: ev.type },
      sound: "default",
      channelId: ev.type === "message" ? "messages" : "alerts",
      categoryId: "message",
      priority: "high",
    }));
    const tickets = await this.transport(messages);
    const dead = tickets.flatMap((t, i) => (t.details?.error === "DeviceNotRegistered" ? [messages[i]!.to] : []));
    if (dead.length) await this.sql`delete from devices where push_token = any(${dead})`;
    return messages.length;
  }

  /** Re-alert everyone when a chat handed to humans has had no agent reply for `afterMs`. */
  async realertStale(afterMs = 120_000): Promise<number> {
    const stale = await this.sql<{ id: string; workspace_id: string; site_name: string; summary: string | null }[]>`
      update conversations c set realerted_at = now()
      from sites s
      where s.id = c.site_id and c.status = 'waiting_human' and c.realerted_at is null
        and c.handoff_at is not null and c.handoff_at < now() - make_interval(secs => ${afterMs / 1000})
        and not exists (select 1 from messages m where m.conversation_id = c.id and m.sender_type = 'agent' and m.created_at > c.handoff_at)
      returning c.id, s.workspace_id, s.name as site_name, c.handoff_summary as summary`;
    let sent = 0;
    for (const c of stale) {
      sent += await this.notify({
        type: "realert",
        conversationId: c.id,
        workspaceId: c.workspace_id,
        title: `Still waiting: ${c.site_name}`,
        body: c.summary ?? "A visitor is waiting for a person.",
      });
    }
    return sent;
  }
}
