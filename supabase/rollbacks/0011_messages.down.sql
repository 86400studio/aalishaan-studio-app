-- 0011_messages.down.sql — the schema-recovery artifact paired with supabase/migrations/0011_messages.sql (S1.8).
--
-- This file lives outside supabase/migrations/ on purpose: `supabase db push` discovers only that folder, so
-- forward discovery can never run it. It is a plan, not permission: it is run only on a written authorisation
-- that names this file and the project, after the checks in docs/database-changes/S1.8-0011-messages.md →
-- "Rollback plan", and only when forward-fixing is not possible — on TEST by the owner in the SQL editor or by the
-- builder under the owner's scoped delegation, on PROD by the human owner only.
--
-- Before it: stop the worker (pause 'all', then remove its schedule) and roll the application back to a version
-- without it — the S1.8 worker and receipt call functions this file removes.
--
-- **It deletes data.** Down-SQL of the earlier files reversed schema only; this one drops the message log
-- (public.messages: which confirmations were sent, to whom, and the provider's ids), the receipt metadata
-- (public.receipt_documents), the pauses, the leases and the note of which dead rows the owner was told of. Export
-- messages and receipt_documents first: without the log, a re-applied worker cannot know that a confirmation was
-- already sent. Rows of pending_work, work_history and audit_log stay, and orders stay as they are — an expired
-- order stays expired.
--
-- The private bucket `receipts` and its files are left alone: Supabase refuses SQL deletes in Storage. If they must
-- go, the owner removes them through the Storage page or API.
--
-- The migration-ledger row is not touched here; the reversal is recorded afterwards with
-- `supabase migration repair --status reverted 0011 --project-ref <REF>` for the same project, before any later
-- re-apply.

drop trigger if exists orders_queue_receipt on public.orders;
drop function if exists public.order_expire(uuid, uuid, boolean);
drop function if exists public.expiry_enqueue_due(integer);
drop index if exists public.orders_awaiting_payment_idx;
drop function if exists public.order_receipt_view(text);
drop function if exists public.receipt_finish(uuid, uuid, integer, text, integer);
drop function if exists public.receipt_prepare(uuid, uuid);
drop function if exists public.receipt_facts(uuid);
drop function if exists public.queue_receipt();
drop table if exists public.receipt_documents;
drop function if exists public.message_finish_send(uuid, uuid, text, text, text, integer);
drop function if exists public.message_begin_send(uuid, uuid, text);
drop function if exists public.message_prepare_confirmation(uuid, uuid, jsonb);
drop table if exists public.messages;
drop function if exists public.guard_message();
drop function if exists public.work_mark_alerted(uuid[]);
drop function if exists public.work_unalerted(integer);
drop function if exists public.work_requeue(uuid, text, uuid);
drop function if exists public.work_claim(text, text[], integer);
drop function if exists public.work_held(uuid, uuid, text);
drop function if exists public.work_settle(uuid, uuid, text, text, integer);
drop function if exists public.work_set_pause(text, boolean, text, uuid);
drop function if exists public.work_is_paused(text);
drop table if exists public.work_pauses;
drop index if exists public.provider_events_waiting_idx;
drop index if exists public.work_history_lease_key;
alter table public.work_history drop column if exists lease_id;
-- A row still claimed has no worker any more: it goes back to the queue.
update public.pending_work set status = 'queued', lease_id = null, lease_expires_at = null where lease_id is not null;
drop index if exists public.pending_work_unalerted_idx;
drop index if exists public.pending_work_lease_idx;
alter table public.pending_work
  drop constraint if exists pending_work_alerted_is_dead,
  drop column if exists alerted_at,
  drop constraint if exists pending_work_lease_is_whole,
  drop column if exists lease_expires_at,
  drop column if exists lease_id;
