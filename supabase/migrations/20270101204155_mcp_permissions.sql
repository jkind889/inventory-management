-- Existing tokens and unexchanged codes keep exactly their original access.
-- A pending Claude reconnect must not change the still active session.
alter table app.mcp_grants
  add column pending_scopes text[] not null default '{drafts}',
  add column scopes text[] not null default '{drafts}',
  add check (cardinality(pending_scopes) > 0 and pending_scopes <@ array['drafts','inventory.read','inventory.create','inventory.manage']),
  add check (cardinality(scopes) > 0 and scopes <@ array['drafts','inventory.read','inventory.create','inventory.manage']);

alter table app.codex_grants
  add column pending_scopes text[] not null default '{drafts}',
  add column scopes text[] not null default '{drafts}',
  add check (cardinality(pending_scopes) > 0 and pending_scopes <@ array['drafts','inventory.read','inventory.create','inventory.manage']),
  add check (cardinality(scopes) > 0 and scopes <@ array['drafts','inventory.read','inventory.create','inventory.manage']);

alter table app.operations drop constraint operations_operation_type_check;
alter table app.operations add constraint operations_operation_type_check
  check (operation_type in ('purchase', 'expense', 'existing_item', 'item_review', 'photo_upload', 'photo_complete', 'photo_remove', 'photo_import', 'item_tags', 'subscription_create', 'subscription_edit', 'subscription_advance', 'subscription_stop', 'reminder_preferences', 'item_edit', 'bulk_edit', 'preferences', 'collection_import', 'collection_restore', 'draft_create', 'draft_approve', 'draft_dismiss', 'draft_replace', 'draft_preview', 'mcp_preview', 'mcp_photo_approval'));
