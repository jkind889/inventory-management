-- A correction replaces the lines of a pending draft under the account lock.
-- Keep the existing owner policy and restrict deletion to pending lines.
create policy pending_draft_only on app.purchase_draft_lines as restrictive
  for delete to inventory_runtime using (exists (
    select 1 from app.purchase_drafts d
      where d.user_id = purchase_draft_lines.user_id and d.id = purchase_draft_lines.draft_id and d.status = 'pending'
  ));
grant delete on app.purchase_draft_lines to inventory_runtime;

alter table app.operations drop constraint operations_operation_type_check;
alter table app.operations add constraint operations_operation_type_check
  check (operation_type in ('purchase', 'expense', 'existing_item', 'item_review', 'photo_upload', 'photo_complete', 'photo_remove', 'photo_import', 'item_tags', 'subscription_create', 'subscription_edit', 'subscription_advance', 'subscription_stop', 'reminder_preferences', 'item_edit', 'bulk_edit', 'preferences', 'collection_import', 'collection_restore', 'draft_create', 'draft_approve', 'draft_dismiss', 'draft_replace', 'draft_preview'));
