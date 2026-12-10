-- Analytics: a history of what happened in each chat, AI answer quality, ratings, widget opens and AI insights.

alter table conversations
  add column handoff_kind text,             -- visitor_request | ai_decision | ai_error | ai_off | budget | no_ai
  add column first_handoff_at timestamptz,
  add column first_agent_reply_at timestamptz,
  add column closed_at timestamptz,
  add column closed_by text,                -- visitor | agent | system
  add column rating text check (rating in ('good', 'bad')),
  add column rated_at timestamptz,
  add column entry_page text,
  add column device text check (device in ('mobile', 'tablet', 'desktop')),
  add column exclude_from_analytics boolean not null default false,
  add column insights jsonb,
  add column insights_at timestamptz,
  add column insights_model text;

create index conversations_site_created_idx on conversations(site_id, created_at);

-- Every status change, written by a trigger so no code path can forget it.
create table conversation_events (
  id bigserial primary key,
  conversation_id uuid not null references conversations(id) on delete cascade,
  site_id uuid not null references sites(id) on delete cascade,
  type text not null check (type in ('created', 'handoff', 'takeover', 'closed', 'reopened', 'returned_to_ai')),
  from_status conversation_status,
  to_status conversation_status not null,
  reason text,
  created_at timestamptz not null default now()
);
create index conversation_events_site_idx on conversation_events(site_id, created_at);
create index conversation_events_conv_idx on conversation_events(conversation_id, created_at);

create function tc_conversation_status_before() returns trigger language plpgsql as $$
begin
  if new.status = 'closed' and old.status <> 'closed' then
    new.closed_at := now();
    new.closed_by := coalesce(new.closed_by, 'agent');
  elsif new.status <> 'closed' and old.status = 'closed' then
    new.closed_at := null;
    new.closed_by := null;
  end if;
  if new.status = 'waiting_human' and old.status <> 'waiting_human' then
    new.first_handoff_at := coalesce(old.first_handoff_at, now());
  end if;
  return new;
end $$;

create trigger tc_conversation_status_before before update of status on conversations
  for each row when (old.status is distinct from new.status) execute function tc_conversation_status_before();

create function tc_conversation_status_after() returns trigger language plpgsql as $$
declare
  t text;
begin
  if tg_op = 'INSERT' then
    insert into conversation_events (conversation_id, site_id, type, to_status, reason, created_at)
      values (new.id, new.site_id, 'created', new.status, new.handoff_kind, new.created_at);
    return new;
  end if;
  t := case
    when new.status = 'closed' then 'closed'
    when old.status = 'closed' then 'reopened'
    when new.status = 'waiting_human' then 'handoff'
    when new.status = 'human' then 'takeover'
    else 'returned_to_ai'
  end;
  insert into conversation_events (conversation_id, site_id, type, from_status, to_status, reason)
    values (new.id, new.site_id, t, old.status, new.status,
            case when t = 'handoff' then new.handoff_kind when t = 'closed' then new.closed_by end);
  return new;
end $$;

create trigger tc_conversation_status_after_ins after insert on conversations
  for each row execute function tc_conversation_status_after();
create trigger tc_conversation_status_after_upd after update of status on conversations
  for each row when (old.status is distinct from new.status) execute function tc_conversation_status_after();

-- One row per AI answer: how much knowledge it found, how long it took, what happened.
create table ai_turns (
  id bigserial primary key,
  conversation_id uuid not null references conversations(id) on delete cascade,
  site_id uuid not null references sites(id) on delete cascade,
  question text not null,
  kb_hits int not null default 0,
  latency_ms int,
  outcome text not null check (outcome in ('answered', 'handoff', 'error')),
  created_at timestamptz not null default now()
);
create index ai_turns_site_idx on ai_turns(site_id, created_at);

-- Widget funnel per site and day: pages where the chat loaded, and times it was opened.
create table widget_daily (
  site_id uuid not null references sites(id) on delete cascade,
  day date not null,
  loads int not null default 0,
  opens int not null default 0,
  primary key (site_id, day)
);

-- AI insights per chat (topic, intent, outcome...) can be switched off per website.
alter table site_ai add column insights_enabled boolean not null default true;
alter table usage_events drop constraint usage_events_kind_check;
alter table usage_events add constraint usage_events_kind_check check (kind in ('chat', 'embedding', 'insights'));

-- Fill in what can be worked out for chats from before this migration.
update conversations c set
  first_agent_reply_at = (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_type = 'agent'),
  first_handoff_at = c.handoff_at,
  closed_at = case when c.status = 'closed' then coalesce(c.last_message_at, c.created_at) end,
  closed_by = case
    when c.status <> 'closed' then null
    when exists (select 1 from messages m where m.conversation_id = c.id and m.body = 'The visitor ended the chat.') then 'visitor'
    else 'agent' end,
  handoff_kind = case
    when c.handoff_at is null then null
    when c.handoff_summary = 'Visitor asked for a person' then 'visitor_request'
    when c.handoff_summary like 'The AI could not answer%' then 'ai_error'
    when c.handoff_summary = 'AI is not set up for this website' then 'ai_off'
    when c.handoff_summary = 'Monthly AI budget reached' then 'budget'
    when not exists (select 1 from messages m where m.conversation_id = c.id and m.sender_type = 'ai') then 'no_ai'
    else 'ai_decision' end,
  entry_page = left(v.meta->>'pageUrl', 500),
  device = case
    when v.meta->>'userAgent' ~* 'ipad|tablet' then 'tablet'
    when v.meta->>'userAgent' ~* 'mobi|iphone|android' then 'mobile'
    when v.meta->>'userAgent' is not null then 'desktop' end
from visitors v where v.id = c.visitor_id;

insert into conversation_events (conversation_id, site_id, type, to_status, created_at)
  select id, site_id, 'created', case when handoff_kind = 'no_ai' then 'waiting_human'::conversation_status else 'ai' end, created_at
  from conversations;
insert into conversation_events (conversation_id, site_id, type, from_status, to_status, reason, created_at)
  select id, site_id, 'handoff', 'ai', 'waiting_human', handoff_kind, handoff_at
  from conversations where handoff_at is not null and handoff_kind <> 'no_ai';
insert into conversation_events (conversation_id, site_id, type, to_status, reason, created_at)
  select id, site_id, 'closed', 'closed', closed_by, closed_at from conversations where status = 'closed';
