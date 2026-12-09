-- LLM provider keys, per-site AI settings, answering skill, knowledge base, usage and leads.

create table llm_providers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  kind text not null,
  label text not null,
  base_url text not null,
  api_key_enc text not null,
  api_key_last4 text not null,
  created_at timestamptz not null default now()
);
create index llm_providers_workspace_idx on llm_providers(workspace_id);

create table site_ai (
  site_id uuid primary key references sites(id) on delete cascade,
  enabled boolean not null default false,
  provider_id uuid references llm_providers(id) on delete set null,
  model text,
  temperature real not null default 0.3,
  max_tokens int not null default 600,
  fallbacks jsonb not null default '[]',
  embedding_provider_id uuid references llm_providers(id) on delete set null,
  embedding_model text,
  monthly_token_budget int,
  updated_at timestamptz not null default now()
);

create table skills (
  site_id uuid primary key references sites(id) on delete cascade,
  content text not null,
  version int not null default 1,
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table skill_versions (
  id bigserial primary key,
  site_id uuid not null references sites(id) on delete cascade,
  version int not null,
  content text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (site_id, version)
);

create table kb_sources (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  kind text not null check (kind in ('text', 'qa', 'url')),
  title text not null,
  url text,
  content text,
  status text not null default 'pending' check (status in ('pending', 'indexing', 'ready', 'error')),
  error text,
  chunk_count int not null default 0,
  last_indexed_at timestamptz,
  created_at timestamptz not null default now()
);
create index kb_sources_site_idx on kb_sources(site_id);

create table kb_chunks (
  id bigserial primary key,
  site_id uuid not null references sites(id) on delete cascade,
  source_id uuid not null references kb_sources(id) on delete cascade,
  ordinal int not null,
  content text not null,
  embedding vector,
  embedding_model text,
  priority boolean not null default false,
  tsv tsvector generated always as (to_tsvector('english', content)) stored,
  created_at timestamptz not null default now()
);
create index kb_chunks_site_idx on kb_chunks(site_id);
create index kb_chunks_tsv_idx on kb_chunks using gin(tsv);

create table usage_events (
  id bigserial primary key,
  site_id uuid not null references sites(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete set null,
  kind text not null check (kind in ('chat', 'embedding')),
  provider_kind text not null,
  model text not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  created_at timestamptz not null default now()
);
create index usage_events_site_idx on usage_events(site_id, created_at desc);

create table leads (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete set null,
  visitor_id uuid references visitors(id) on delete set null,
  name text,
  email text,
  phone text,
  company text,
  notes text,
  created_at timestamptz not null default now()
);
create index leads_site_idx on leads(site_id, created_at desc);

alter table conversations add column handoff_summary text;
alter table conversations add column ai_failures int not null default 0;
