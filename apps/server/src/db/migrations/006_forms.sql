-- Forms the AI can fill in with the visitor (e.g. "Quote request") and send to the team.

-- Extra data for special messages, e.g. the summary card { kind: 'form', submissionId, ... }.
alter table messages add column meta jsonb;

create table site_forms (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  name text not null,                       -- "Quote request"
  enabled boolean not null default true,
  -- When the AI should offer it, in plain words.
  instructions text not null default '',
  -- [{ key, label, type: text|email|phone|longtext|choice, required, options: [{ value, label }] }]
  fields jsonb not null,
  -- How the team receives it: 'emailjs' (EmailJS REST API) or 'none' (only saved in the console).
  delivery text not null default 'none' check (delivery in ('emailjs', 'none')),
  -- EmailJS ids are not secret: { serviceId, templateId, publicKey, copyTemplateId }.
  emailjs jsonb not null default '{}',
  emailjs_private_key_enc text,
  emailjs_private_key_last4 text,
  -- Sent as "formType" so the email shows it came from the chat.
  form_type text not null default 'Request (via chat)',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index site_forms_site_idx on site_forms(site_id);

create table form_submissions (
  id uuid primary key default gen_random_uuid(),
  form_id uuid references site_forms(id) on delete set null,
  site_id uuid not null references sites(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete set null,
  visitor_id uuid references visitors(id) on delete set null,
  message_id uuid references messages(id) on delete set null,
  form_name text not null,
  data jsonb not null,
  visitor_copy boolean not null default false,
  -- draft: card shown, waiting for the visitor's Send; queued: confirmed, email not sent yet;
  -- sent: emailed (or saved only, for delivery 'none'); failed: gave up after retries; cancelled: visitor chose Edit.
  status text not null default 'draft' check (status in ('draft', 'queued', 'sent', 'failed', 'cancelled')),
  attempts int not null default 0,
  last_error text,
  page_url text,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  sent_at timestamptz
);
create index form_submissions_site_idx on form_submissions(site_id, created_at desc);
create index form_submissions_queue_idx on form_submissions(status) where status = 'queued';
-- One confirmed request per form per chat, so a visitor can't flood the inbox.
create unique index form_submissions_once_idx on form_submissions(conversation_id, form_id)
  where status in ('queued', 'sent', 'failed');
