create extension if not exists pgcrypto;
create extension if not exists vector;

create type member_role as enum ('owner', 'admin', 'agent');
create type conversation_status as enum ('ai', 'waiting_human', 'human', 'closed');
create type sender_type as enum ('visitor', 'agent', 'ai', 'system');

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text not null,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table memberships (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role member_role not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index memberships_user_idx on memberships(user_id);

create table refresh_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index refresh_tokens_user_idx on refresh_tokens(user_id);

create table sites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  name text not null,
  site_key text not null unique,
  allowed_domains text[] not null default '{}',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index sites_workspace_idx on sites(workspace_id);

create table visitors (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  name text,
  email text,
  meta jsonb not null default '{}',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index visitors_site_idx on visitors(site_id);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  visitor_id uuid not null references visitors(id) on delete cascade,
  status conversation_status not null default 'ai',
  assignee_id uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_message_at timestamptz
);
create index conversations_site_status_idx on conversations(site_id, status, last_message_at desc);
create index conversations_visitor_idx on conversations(visitor_id);

create table messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  sender_type sender_type not null,
  sender_user_id uuid references users(id) on delete set null,
  body text not null,
  client_id text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index messages_conversation_idx on messages(conversation_id, created_at);
create unique index messages_client_id_idx on messages(conversation_id, client_id) where client_id is not null;

create table audit_log (
  id bigserial primary key,
  workspace_id uuid references workspaces(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  action text not null,
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index audit_log_workspace_idx on audit_log(workspace_id, created_at desc);
