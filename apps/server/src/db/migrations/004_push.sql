-- Phones of agents for push notifications, their alert settings, and handoff timing for re-alerts.
create table devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  push_token text not null unique,
  platform text not null check (platform in ('ios', 'android', 'web')),
  app_version text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index devices_user_idx on devices(user_id);

create table notification_prefs (
  user_id uuid primary key references users(id) on delete cascade,
  mode text not null default 'handoffs' check (mode in ('all', 'handoffs', 'mine', 'off')),
  quiet_start time,
  quiet_end time,
  timezone text not null default 'Europe/London',
  updated_at timestamptz not null default now()
);

alter table conversations add column handoff_at timestamptz;
alter table conversations add column realerted_at timestamptz;
