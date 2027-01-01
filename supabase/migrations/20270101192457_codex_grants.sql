-- A separate grant keeps existing Claude sessions and the previous deployment
-- working during rollout. LIKE copies checks and the primary key, but not FKs.
create table app.codex_grants (
  like app.mcp_grants including constraints including indexes,
  foreign key (user_id) references app.profiles(user_id) on delete cascade
);
alter table app.codex_grants enable row level security;
alter table app.codex_grants force row level security;
revoke all on app.codex_grants from public, anon, authenticated;
grant select, insert, update, delete on app.codex_grants to inventory_runtime;
create policy owner_access on app.codex_grants for all to inventory_runtime
  using (user_id = nullif((select current_setting('app.user_id', true)), '')::uuid)
  with check (user_id = nullif((select current_setting('app.user_id', true)), '')::uuid);
