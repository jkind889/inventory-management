-- Purchases waiting for review. Nothing here counts as an item or spending:
-- approval creates those records through the existing purchase/expense model.
create table app.purchase_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.profiles(user_id) on delete cascade,
  source text not null check (source in ('manual', 'email', 'mcp')),
  -- Unknown values stay null so the review screen can show what is missing.
  merchant text check (merchant = btrim(merchant) and char_length(merchant) between 1 and 200),
  order_number text check (order_number = btrim(order_number) and char_length(order_number) between 1 and 100),
  occurred_on date,
  currency text check (currency in ('USD','EUR','GBP','CAD','AUD')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'dismissed')),
  revision integer not null default 1 check (revision > 0),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Ignore case, spacing, and punctuation when matching messages about one order.
  merchant_key text generated always as (nullif(regexp_replace(lower(merchant), '[^[:alnum:]]', '', 'g'), '')) stored,
  order_key text generated always as (nullif(regexp_replace(lower(order_number), '[^[:alnum:]]', '', 'g'), '')) stored,
  unique (user_id, id),
  check ((status = 'pending') = (reviewed_at is null))
);
-- Covers reviewed drafts too: a later shipping email must not reopen an order.
create unique index purchase_drafts_owner_order on app.purchase_drafts(user_id, merchant_key, order_key)
  where merchant_key is not null and order_key is not null;
create index purchase_drafts_owner_status on app.purchase_drafts(user_id, status, created_at desc, id);

create table app.purchase_draft_lines (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.profiles(user_id) on delete cascade,
  draft_id uuid not null,
  position smallint not null check (position between 1 and 100),
  name text check (name = btrim(name) and char_length(name) between 1 and 200),
  amount_minor bigint check (amount_minor between 0 and 999999999999),
  suggested_category_id uuid,
  check (name is not null or amount_minor is not null),
  unique (draft_id, position),
  foreign key (user_id, draft_id) references app.purchase_drafts(user_id, id) on delete cascade,
  foreign key (user_id, suggested_category_id) references app.categories(user_id, id)
);
create index purchase_draft_lines_owner_draft on app.purchase_draft_lines(user_id, draft_id);
create index purchase_draft_lines_owner_category on app.purchase_draft_lines(user_id, suggested_category_id);

create trigger purchase_drafts_updated before update on app.purchase_drafts
  for each row execute function app.touch_updated_at();

do $$
declare relation text;
begin
  foreach relation in array array['purchase_drafts', 'purchase_draft_lines'] loop
    execute format('alter table app.%I enable row level security', relation);
    execute format('alter table app.%I force row level security', relation);
    execute format('revoke all on app.%I from public, anon, authenticated', relation);
    execute format('grant select, insert, update on app.%I to inventory_runtime', relation);
    execute format(
      'create policy owner_access on app.%I for all to inventory_runtime using (user_id = (select nullif(current_setting(''app.user_id'', true), '''')::uuid)) with check (user_id = (select nullif(current_setting(''app.user_id'', true), '''')::uuid))',
      relation
    );
  end loop;
end;
$$;

alter table app.operations drop constraint operations_operation_type_check;
alter table app.operations add constraint operations_operation_type_check
  check (operation_type in ('purchase', 'expense', 'existing_item', 'item_review', 'photo_upload', 'photo_complete', 'photo_remove', 'photo_import', 'item_tags', 'subscription_create', 'subscription_edit', 'subscription_advance', 'subscription_stop', 'reminder_preferences', 'item_edit', 'bulk_edit', 'preferences', 'collection_import', 'collection_restore', 'draft_create', 'draft_approve', 'draft_dismiss'));
