-- Order email: a private receiving address per account and a log of messages.
-- Message bodies are never stored; they are fetched again when a retry needs them.
create table app.order_addresses (
  user_id uuid primary key references app.profiles(user_id) on delete cascade,
  -- Random and secret: knowing it is what routes a message to this account.
  local_part text not null unique check (local_part ~ '^orders-[a-f0-9]{32}$'),
  synced_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table app.order_emails (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.profiles(user_id) on delete cascade,
  provider_id text not null check (char_length(provider_id) between 1 and 200),
  sender text not null check (char_length(sender) <= 320),
  subject text not null check (char_length(subject) <= 300),
  received_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'drafted', 'not_order', 'failed')),
  -- A fixed reason code or a Gmail confirmation code, never message contents.
  note text check (char_length(note) <= 100),
  attempts smallint not null default 0 check (attempts >= 0),
  lease_until timestamptz,
  draft_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider_id),
  foreign key (user_id, draft_id) references app.purchase_drafts(user_id, id)
);
create index order_emails_owner_received on app.order_emails(user_id, received_at desc, id);
create index order_emails_owner_draft on app.order_emails(user_id, draft_id);

-- The total printed on the order, to compare with the lines during review.
alter table app.purchase_drafts add column listed_total_minor bigint
  check (listed_total_minor between 0 and 999999999999);

do $$
declare relation text;
begin
  foreach relation in array array['order_addresses', 'order_emails'] loop
    execute format('alter table app.%I enable row level security', relation);
    execute format('alter table app.%I force row level security', relation);
    execute format('revoke all on app.%I from public, anon, authenticated', relation);
    execute format('create trigger %I before update on app.%I for each row execute function app.touch_updated_at()', relation || '_updated', relation);
    execute format(
      'create policy owner_access on app.%I for all to inventory_runtime using (user_id = (select nullif(current_setting(''app.user_id'', true), '''')::uuid)) with check (user_id = (select nullif(current_setting(''app.user_id'', true), '''')::uuid))',
      relation
    );
  end loop;
end;
$$;
grant select, insert, update on app.order_addresses to inventory_runtime;
grant select, insert, update, delete on app.order_emails to inventory_runtime;

-- A webhook has no signed-in user. This narrow lookup turns secret addresses into
-- their accounts and returns nothing for unknown ones.
create function app.order_address_owners(local_parts text[]) returns table(user_id uuid)
language sql stable security definer set search_path = pg_catalog as $$
  select a.user_id from app.order_addresses a where a.local_part = any(local_parts) limit 10;
$$;
revoke all on function app.order_address_owners(text[]) from public, anon, authenticated;
grant execute on function app.order_address_owners(text[]) to inventory_runtime;
