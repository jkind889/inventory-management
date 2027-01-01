-- One connection per account. Pending consent never displaces an existing
-- connection until Claude successfully exchanges its single-use code.
create table app.mcp_grants (
  user_id uuid primary key references app.profiles(user_id) on delete cascade,
  code_hash text,
  challenge text,
  code_until timestamptz,
  access_hash text,
  access_until timestamptz,
  refresh_hash text,
  refresh_until timestamptz,
  check (num_nonnulls(code_hash, challenge, code_until) in (0, 3)),
  check (num_nonnulls(access_hash, access_until, refresh_hash, refresh_until) in (0, 4))
);
alter table app.mcp_grants enable row level security;
alter table app.mcp_grants force row level security;
revoke all on app.mcp_grants from public, anon, authenticated;
grant select, insert, update, delete on app.mcp_grants to inventory_runtime;
create policy owner_access on app.mcp_grants for all to inventory_runtime
  using (user_id = nullif((select current_setting('app.user_id', true)), '')::uuid)
  with check (user_id = nullif((select current_setting('app.user_id', true)), '')::uuid);
