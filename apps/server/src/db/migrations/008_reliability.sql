-- When a refresh token was swapped for a new one. Two console tabs (or a phone that lost the reply) may
-- send the same token twice within a few seconds; that is not theft and must not sign everybody out.
alter table refresh_tokens add column rotated_at timestamptz;

-- Set while a form request is being sent, so a retry can't send the same request at the same time.
alter table form_submissions add column claimed_at timestamptz;
