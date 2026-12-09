-- Uploaded files (PDF, Word, text) become knowledge sources; their extracted text is kept in content.
alter table kb_sources drop constraint kb_sources_kind_check;
alter table kb_sources add constraint kb_sources_kind_check check (kind in ('text', 'qa', 'url', 'file'));
alter table kb_sources add column file_name text;
alter table kb_sources add column updated_at timestamptz not null default now();
