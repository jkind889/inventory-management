-- Keep existing tokens, RLS and grants intact. The leading account column
-- also supports checking and revoking all sessions for one account.
alter table app.codex_grants
  drop constraint codex_grants_pkey,
  add column id uuid not null default gen_random_uuid(),
  add primary key (user_id, id);

-- The previous client could have a pending code alongside live tokens.
-- Exchanging that code must not rotate the older session's credentials.
insert into app.codex_grants (user_id, code_hash, challenge, code_until)
select user_id, code_hash, challenge, code_until from app.codex_grants
where code_hash is not null and access_hash is not null;

update app.codex_grants set code_hash = null, challenge = null, code_until = null
where code_hash is not null and access_hash is not null;
