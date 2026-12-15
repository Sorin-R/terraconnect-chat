import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Sql } from "../db/index.js";
import { agentAuth, assertUuid, requireWorkspaceRole } from "../lib/access.js";
import { badRequest } from "../lib/errors.js";

const DAY = 86_400_000;
const MAX_DAYS = 366;
/** A chat handed to a person counts as missed when nobody replied within this time (or it closed unanswered). */
export const MISSED_AFTER_MINUTES = 15;

const querySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  siteId: z.string().uuid().optional(),
});

interface Range {
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  days: number;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Inclusive date range (default: the last 30 days) and the same-length period before it. */
export function resolveRange(q: { from?: string; to?: string }, today = new Date()): Range {
  const to = q.to ?? iso(today);
  const from = q.from ?? iso(new Date(Date.parse(to) - 29 * DAY));
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  if (!Number.isFinite(days) || days < 1) throw badRequest("The start date must be on or before the end date");
  if (days > MAX_DAYS) throw badRequest(`Choose at most ${MAX_DAYS} days`);
  const prevTo = iso(new Date(Date.parse(from) - DAY));
  const prevFrom = iso(new Date(Date.parse(prevTo) - (days - 1) * DAY));
  return { from, to, prevFrom, prevTo, days };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function analyticsRoutes(app: FastifyInstance) {
  const { sql, tokens, config } = app.ctx;
  const tz = config.TIMEZONE;
  app.addHook("preHandler", agentAuth(tokens));

  async function guard(req: { params: { wid: string }; query: unknown; userId?: string }) {
    assertUuid(req.params.wid, "Workspace not found");
    await requireWorkspaceRole(sql, req.params.wid, req.userId!, "admin");
    const q = querySchema.parse(req.query);
    if (q.siteId) {
      const [s] = await sql`select 1 from sites where id = ${q.siteId} and workspace_id = ${req.params.wid}`;
      if (!s) throw badRequest("Unknown website");
    }
    return { q, range: resolveRange(q, new Date(Date.now())) };
  }

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/analytics", async (req) => {
    const { q, range } = await guard(req);
    return buildAnalytics(sql, { workspaceId: req.params.wid, siteId: q.siteId ?? null, tz, range });
  });

  app.get<{ Params: { wid: string } }>("/workspaces/:wid/analytics/conversations.csv", async (req, reply) => {
    const { q, range } = await guard(req);
    const rows = await conversationRows(sql, { workspaceId: req.params.wid, siteId: q.siteId ?? null, tz, from: range.from, to: range.to });
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="chats-${range.from}-to-${range.to}.csv"`);
    return toCsv(rows);
  });
}

interface Scope {
  workspaceId: string;
  siteId: string | null;
  tz: string;
}

/** Start (inclusive) and end (exclusive) of a date range, as timestamps in the server's time zone. */
const bounds = (sql: Sql, tz: string, from: string, to: string) => ({
  start: sql`((${from}::date)::timestamp at time zone ${tz})`,
  end: sql`(((${to}::date + 1))::timestamp at time zone ${tz})`,
});

/** Conversations in scope with the facts every metric needs. */
function scoped(sql: Sql, s: Scope, from: string, to: string) {
  const { start, end } = bounds(sql, s.tz, from, to);
  return sql`
    select c.*,
      exists (select 1 from messages m where m.conversation_id = c.id and m.sender_type = 'ai') as had_ai,
      exists (select 1 from messages m where m.conversation_id = c.id and m.sender_type = 'agent') as had_agent,
      (select count(*) from messages m where m.conversation_id = c.id and m.sender_type = 'visitor')::int as visitor_msgs,
      exists (select 1 from leads l where l.conversation_id = c.id) as has_lead
    from conversations c join sites s on s.id = c.site_id
    where s.workspace_id = ${s.workspaceId}
      ${s.siteId ? sql`and c.site_id = ${s.siteId}` : sql``}
      and not c.exclude_from_analytics
      and c.created_at >= ${start} and c.created_at < ${end}`;
}

async function kpis(sql: Sql, s: Scope, from: string, to: string) {
  const { start, end } = bounds(sql, s.tz, from, to);
  const siteFilter = (col: string) => (s.siteId ? sql`and ${sql(col)} = ${s.siteId}` : sql``);
  const [k] = await sql`
    with c as (${scoped(sql, s, from, to)})
    select
      count(*)::int as conversations,
      count(distinct visitor_id)::int as visitors,
      coalesce(sum(visitor_msgs), 0)::int as visitor_messages,
      count(*) filter (where had_ai)::int as ai_involved,
      count(*) filter (where had_ai and first_handoff_at is null and not had_agent)::int as ai_only,
      count(*) filter (where first_handoff_at is not null)::int as handed_off,
      count(*) filter (where had_agent)::int as human_handled,
      count(*) filter (where first_handoff_at is not null and first_agent_reply_at is null
        and (status = 'closed' or first_handoff_at < now() - make_interval(mins => ${MISSED_AFTER_MINUTES})))::int as missed,
      percentile_cont(0.5) within group (order by extract(epoch from first_agent_reply_at - first_handoff_at))
        filter (where first_agent_reply_at >= first_handoff_at) as first_response_median,
      percentile_cont(0.9) within group (order by extract(epoch from first_agent_reply_at - first_handoff_at))
        filter (where first_agent_reply_at >= first_handoff_at) as first_response_p90,
      percentile_cont(0.5) within group (order by extract(epoch from closed_at - created_at)) filter (where closed_at is not null) as duration_median,
      percentile_cont(0.5) within group (order by visitor_msgs) as visitor_messages_median,
      count(*) filter (where rating = 'good')::int as rating_good,
      count(*) filter (where rating = 'bad')::int as rating_bad,
      count(*) filter (where rating = 'good' and not had_agent)::int as rating_good_ai,
      count(*) filter (where rating is not null and not had_agent)::int as rating_count_ai,
      count(*) filter (where rating = 'good' and had_agent)::int as rating_good_human,
      count(*) filter (where rating is not null and had_agent)::int as rating_count_human,
      count(*) filter (where has_lead)::int as lead_conversations,
      count(*) filter (where insights is not null)::int as with_insights,
      count(*) filter (where insights->>'outcome' in ('answered', 'lead_captured'))::int as resolved,
      count(*) filter (where insights is not null and not had_agent and first_handoff_at is null
        and insights->>'outcome' in ('answered', 'lead_captured'))::int as ai_resolved,
      count(*) filter (where insights is not null and not had_agent and first_handoff_at is null)::int as ai_only_with_insights,
      count(*) filter (where insights->>'sentiment' = 'negative')::int as negative,
      count(*) filter (where insights->>'readiness' = 'hot')::int as hot
    from c`;
  const [t] = await sql`
    select count(*)::int as ai_answers,
      count(*) filter (where t.kb_hits = 0)::int as no_knowledge,
      count(*) filter (where t.outcome = 'error')::int as errors,
      percentile_cont(0.5) within group (order by t.latency_ms) as latency_median
    from ai_turns t join sites s on s.id = t.site_id join conversations c on c.id = t.conversation_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("t.site_id")} and not c.exclude_from_analytics
      and t.created_at >= ${start} and t.created_at < ${end}`;
  const [w] = await sql`
    select coalesce(sum(loads), 0)::int as widget_loads, coalesce(sum(opens), 0)::int as widget_opens
    from widget_daily d join sites s on s.id = d.site_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("d.site_id")} and d.day between ${from}::date and ${to}::date`;
  const [u] = await sql`
    select coalesce(sum(input_tokens + output_tokens), 0)::bigint as tokens
    from usage_events e join sites s on s.id = e.site_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("e.site_id")} and e.created_at >= ${start} and e.created_at < ${end}`;
  const [l] = await sql`
    select count(*)::int as leads from leads l join sites s on s.id = l.site_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("l.site_id")} and l.created_at >= ${start} and l.created_at < ${end}`;
  const [f] = await sql`
    select count(*)::int as form_requests,
      count(*) filter (where f.status = 'failed')::int as form_failed,
      count(*) filter (where f.status = 'queued')::int as form_waiting
    from form_submissions f join sites s on s.id = f.site_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("f.site_id")} and f.status in ('queued', 'sent', 'failed')
      and f.confirmed_at >= ${start} and f.confirmed_at < ${end}`;
  const out: Record<string, number | null> = {};
  for (const [key, v] of Object.entries({ ...k, ...t, ...w, ...u, ...l, ...f })) out[key] = num(v);
  return out;
}

export async function buildAnalytics(sql: Sql, args: Scope & { range: Range }) {
  const { range, ...s } = args;
  const { start, end } = bounds(sql, s.tz, range.from, range.to);
  const siteFilter = (col: string) => (s.siteId ? sql`and ${sql(col)} = ${s.siteId}` : sql``);
  const c = scoped(sql, s, range.from, range.to);

  const [current, previous] = await Promise.all([kpis(sql, s, range.from, range.to), kpis(sql, s, range.prevFrom, range.prevTo)]);

  const daily = await sql`
    with c as (${c}),
    days as (select generate_series(${range.from}::date, ${range.to}::date, interval '1 day')::date as day),
    per as (
      select (created_at at time zone ${s.tz})::date as day,
        count(*)::int as conversations,
        count(*) filter (where had_ai and first_handoff_at is null and not had_agent)::int as ai_only,
        count(*) filter (where had_agent)::int as human,
        count(*) filter (where first_handoff_at is not null and first_agent_reply_at is null
          and (status = 'closed' or first_handoff_at < now() - make_interval(mins => ${MISSED_AFTER_MINUTES})))::int as missed,
        count(*) filter (where has_lead)::int as leads
      from c group by 1
    )
    select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(p.conversations, 0) as conversations, coalesce(p.ai_only, 0) as ai_only,
      coalesce(p.human, 0) as human, coalesce(p.missed, 0) as missed, coalesce(p.leads, 0) as leads
    from days d left join per p using (day) order by d.day`;

  const heatmap = await sql`
    with c as (${c})
    select extract(isodow from created_at at time zone ${s.tz})::int as dow, extract(hour from created_at at time zone ${s.tz})::int as hour, count(*)::int as n
    from c group by 1, 2`;

  const handoffReasons = await sql`
    select coalesce(e.reason, 'other') as reason, count(*)::int as n
    from conversation_events e join sites s on s.id = e.site_id join conversations c on c.id = e.conversation_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("e.site_id")} and not c.exclude_from_analytics
      and ((e.type = 'handoff') or (e.type = 'created' and e.reason = 'no_ai'))
      and e.created_at >= ${start} and e.created_at < ${end}
    group by 1 order by 2 desc`;

  const breakdown = (field: string) => sql`
    with c as (${c})
    select coalesce(insights->>${field}, 'unknown') as key, count(*)::int as n,
      count(*) filter (where has_lead)::int as leads,
      count(*) filter (where had_ai and first_handoff_at is null and not had_agent)::int as ai_only,
      count(*) filter (where rating = 'good')::int as good, count(*) filter (where rating = 'bad')::int as bad
    from c where insights is not null group by 1 order by 2 desc limit 12`;
  const [topics, intents, outcomes, sentiment, readiness, services] = await Promise.all(
    ["topic", "intent", "outcome", "sentiment", "readiness", "service"].map((f) => breakdown(f)),
  );

  const knowledgeGaps = await sql`
    with c as (${c}), g as (
      select c.id as conversation_id, c.insights->>'unansweredQuestion' as question, c.last_message_at as at, 'insight' as source, si.name as site
      from c join sites si on si.id = c.site_id where c.insights->>'unansweredQuestion' is not null
      union all
      select t.conversation_id, t.question, t.created_at, case when t.outcome = 'handoff' then 'handoff' else 'no_knowledge' end, si.name
      from ai_turns t join c on c.id = t.conversation_id join sites si on si.id = t.site_id
      where (t.kb_hits = 0 or t.outcome = 'handoff') and length(t.question) > 3
    ),
    grouped as (
      select lower(regexp_replace(trim(question), '[[:space:]?!.]+$', '')) as norm, count(*)::int as times,
        count(distinct conversation_id)::int as chats, max(at) as last_at,
        (array_agg(question order by at desc))[1] as question,
        (array_agg(conversation_id order by at desc))[1] as conversation_id,
        array_agg(distinct source) as sources, (array_agg(site order by at desc))[1] as site
      from g group by 1
    )
    select question, conversation_id, times, chats, last_at as at, sources, site from grouped
    order by chats desc, last_at desc limit 25`;

  const team = await sql`
    with c as (${c}),
    firsts as (
      select distinct on (m.conversation_id) m.conversation_id, m.sender_user_id
      from messages m join c on c.id = m.conversation_id where m.sender_type = 'agent' order by m.conversation_id, m.created_at
    ),
    per as (
      select m.sender_user_id as user_id, count(distinct m.conversation_id)::int as conversations, count(*)::int as messages
      from messages m join c on c.id = m.conversation_id where m.sender_type = 'agent' and m.sender_user_id is not null group by 1
    )
    select u.id, u.name, p.conversations, p.messages,
      (select percentile_cont(0.5) within group (order by extract(epoch from c.first_agent_reply_at - c.first_handoff_at))
         from firsts f join c on c.id = f.conversation_id
         where f.sender_user_id = u.id and c.first_agent_reply_at >= c.first_handoff_at) as first_response_median,
      (select count(*)::int from c where c.rating = 'good' and exists (select 1 from messages m where m.conversation_id = c.id and m.sender_user_id = u.id)) as good,
      (select count(*)::int from c where c.rating = 'bad' and exists (select 1 from messages m where m.conversation_id = c.id and m.sender_user_id = u.id)) as bad,
      (select count(*)::int from c where c.status = 'closed' and c.closed_by = 'agent' and c.assignee_id = u.id) as closed
    from per p join users u on u.id = p.user_id order by p.conversations desc`;

  const sites = await sql`
    with c as (${c})
    select si.id, si.name, count(c.id)::int as conversations,
      count(c.id) filter (where c.had_ai and c.first_handoff_at is null and not c.had_agent)::int as ai_only,
      count(c.id) filter (where c.first_handoff_at is not null)::int as handed_off,
      count(c.id) filter (where c.has_lead)::int as leads,
      count(c.id) filter (where c.rating = 'good')::int as good, count(c.id) filter (where c.rating = 'bad')::int as bad
    from sites si left join c on c.site_id = si.id
    where si.workspace_id = ${s.workspaceId} ${siteFilter("si.id")}
    group by si.id, si.name order by 3 desc`;

  const pages = await sql`
    with c as (${c})
    select regexp_replace(coalesce(entry_page, ''), '[?#].*$', '') as page, count(*)::int as n, count(*) filter (where has_lead)::int as leads
    from c where entry_page is not null group by 1 order by 2 desc limit 10`;

  const devices = await sql`
    with c as (${c}) select coalesce(device, 'unknown') as device, count(*)::int as n from c group by 1 order by 2 desc`;

  const usage = await sql`
    select e.model, e.kind, sum(e.input_tokens)::bigint as input, sum(e.output_tokens)::bigint as output, count(*)::int as calls
    from usage_events e join sites s on s.id = e.site_id
    where s.workspace_id = ${s.workspaceId} ${siteFilter("e.site_id")} and e.created_at >= ${start} and e.created_at < ${end}
    group by 1, 2 order by 3 desc`;

  const hotLeads = await sql`
    with c as (${c})
    select c.id as conversation_id, c.insights->>'summary' as summary, c.insights->>'service' as service,
      c.insights->>'budget' as budget, c.insights->>'timeline' as timeline, c.insights->>'readiness' as readiness,
      coalesce(v.name, l.name) as name, coalesce(v.email, l.email) as email, l.phone, c.last_message_at as at
    from c join visitors v on v.id = c.visitor_id
    left join lateral (select name, email, phone from leads where conversation_id = c.id order by created_at desc limit 1) l on true
    where c.insights->>'readiness' in ('hot', 'warm') order by (c.insights->>'readiness' = 'hot') desc, c.last_message_at desc limit 15`;

  const n = (rows: Record<string, unknown>[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^\d+(\.\d+)?$/.test(v) && k !== "key" ? Number(v) : v])));

  return {
    range: { ...range, timezone: s.tz },
    settings: { missedAfterMinutes: MISSED_AFTER_MINUTES },
    current,
    previous,
    daily: n(daily),
    heatmap: n(heatmap),
    handoffReasons: n(handoffReasons),
    insights: { topics: n(topics), intents: n(intents), outcomes: n(outcomes), sentiment: n(sentiment), readiness: n(readiness), services: n(services) },
    knowledgeGaps,
    team: n(team),
    sites: n(sites),
    pages: n(pages),
    devices: n(devices),
    usage: n(usage),
    hotLeads,
  };
}

async function conversationRows(sql: Sql, s: Scope & { from: string; to: string }) {
  return sql`
    with c as (${scoped(sql, s, s.from, s.to)})
    select c.id, to_char(c.created_at at time zone ${s.tz}, 'YYYY-MM-DD HH24:MI') as started, si.name as website, c.status,
      case when c.had_ai and c.first_handoff_at is null and not c.had_agent then 'AI only' when c.had_agent then 'Team' else 'No reply' end as handled_by,
      c.handoff_kind, round(extract(epoch from c.first_agent_reply_at - c.first_handoff_at))::int as first_response_seconds,
      round(extract(epoch from c.closed_at - c.created_at))::int as duration_seconds, c.closed_by, c.visitor_msgs as visitor_messages,
      c.rating, c.has_lead as lead, c.insights->>'topic' as topic, c.insights->>'service' as service, c.insights->>'intent' as intent,
      c.insights->>'outcome' as outcome, c.insights->>'sentiment' as sentiment, c.insights->>'readiness' as readiness,
      c.insights->>'budget' as budget, c.insights->>'timeline' as timeline, c.insights->>'unansweredQuestion' as unanswered_question,
      c.insights->>'summary' as summary, c.entry_page, c.device
    from c join sites si on si.id = c.site_id order by c.created_at`;
}

/** CSV with a BOM so Excel opens UTF-8 correctly; cells starting with = + - @ are prefixed to stop formula injection. */
export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "﻿no chats in this period\n";
  const cols = Object.keys(rows[0]!);
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}
