-- 0011_messages.down.sql — the schema-recovery artifact paired with supabase/migrations/0011_messages.sql (S1.8).
--
-- This file lives outside supabase/migrations/ on purpose: `supabase db push` discovers only that folder, so
-- forward discovery can never run it. It is a plan, not permission: it is run only on a written authorisation
-- that names this file and the project, after the checks in docs/database-changes/S1.8-0011-messages.md →
-- "Rollback plan", and only when forward-fixing is not possible — on TEST by the owner in the SQL editor or by the
-- builder under the owner's scoped delegation, on PROD by the human owner only.
--
-- Before it: stop the worker (pause 'all', stop its schedules, wait until no claim is live) and roll the application
-- back to a version without it — the S1.8 worker and receipt call functions this file removes.
--
-- **All of it or nothing.** The file opens a transaction of its own, because a down file is run by hand and not by
-- `db push`. It ends at once, with nothing changed, while one of its tables is in use, while 0012 is still applied (it
-- goes back first), while not all work is paused, or while a worker still holds a claim.
--
-- **It keeps the message log and the receipts' records**, as two copies that only the database's owner can read:
-- public.messages_0011 (it holds customers' email addresses) and public.receipt_documents_0011. 0011 applied again
-- starts with both tables empty, and the worker runs again only after the copies have been put back (the record says
-- how). Lost for good are the pauses, the leases and the note of which dead rows the owner was told of. Rows of
-- pending_work, work_history and audit_log stay, and orders stay as they are — an expired order stays expired.
--
-- **An email that may already have been taken is not left in the queue.** Without the log a new worker would send it
-- under a new key: a second email. Its task becomes a dead letter, `send_in_doubt`, with one audit row that keeps the
-- key and the time of the doubtful send.
--
-- The private bucket `receipts` and its files are left alone: Supabase refuses SQL deletes in Storage. If they must
-- go, the owner removes them through the Storage page or API.
--
-- The migration-ledger row is not touched here; the reversal is recorded afterwards with
-- `supabase migration repair --status reverted 0011 --project-ref <REF>` for the same project, before any later
-- re-apply.

begin;

-- Every table this file changes, at once and without waiting: a waiting lock would hold up each payment and order page
-- behind it, and could end a payment that already holds one of them. "Could not obtain lock" means: run it again.
lock table public.orders, public.provider_events, public.pending_work, public.work_history, public.messages,
  public.receipt_documents, public.work_pauses in access exclusive mode nowait;

do $before$
declare
  v_lost record;
begin
  if to_regprocedure('public.work_mark_alerted(uuid[], timestamptz[])') is not null then
    raise exception '0011 down: 0012 is still applied; take it back first (0012_alerted_death.down.sql)';
  end if;
  if not exists (select 1 from public.work_pauses p where p.scope = 'all' and p.paused) then
    raise exception '0011 down: all work must be paused first (work_set_pause)';
  end if;
  if exists (select 1 from public.pending_work w where w.lease_expires_at > clock_timestamp()) then
    raise exception '0011 down: a worker still holds a claim; wait until it has ended or run out';
  end if;

  -- A claim that ran out ends as work_claim would end it: its attempt is spent, with its one history row.
  for v_lost in select w.id, w.lease_id from public.pending_work w where w.lease_id is not null loop
    perform public.work_settle(v_lost.id, v_lost.lease_id, 'retry', 'lease_expired', null);
  end loop;

  with doubt as (
    select w.id, w.kind, w.status, w.attempts, w.entity_type, w.entity_id, w.last_error,
           m.provider, m.provider_key, m.unknown_since
      from public.pending_work w
      join public.messages m on m.operation_key = w.dedupe_key
     where m.status = 'unknown' and w.status <> 'done'),
  buried as (
    update public.pending_work w
       set status = 'dead', last_error = 'send_in_doubt', alerted_at = null
      from doubt d
     where w.id = d.id)
  insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason, external_ref)
  select 'system', 'work.dead', 'pending_work', d.id::text,
         jsonb_build_object('status', d.status, 'last_error', d.last_error, 'unknown_since', d.unknown_since),
         jsonb_build_object('status', 'dead', 'kind', d.kind, 'attempts', d.attempts,
                            'entity_type', d.entity_type, 'entity_id', d.entity_id),
         'send_in_doubt',
         d.provider || ':' || d.provider_key
    from doubt d;
end;
$before$;

-- A copy that is already there was never put back: the file ends here.
create table public.messages_0011 as table public.messages;
create table public.receipt_documents_0011 as table public.receipt_documents;
select public.lock_down_table('public.messages_0011');
select public.lock_down_table('public.receipt_documents_0011');
revoke all privileges on table public.messages_0011, public.receipt_documents_0011 from service_role;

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
drop index if exists public.pending_work_unalerted_idx;
drop index if exists public.pending_work_lease_idx;
alter table public.pending_work
  drop constraint if exists pending_work_alerted_is_dead,
  drop column if exists alerted_at,
  drop constraint if exists pending_work_lease_is_whole,
  drop column if exists lease_expires_at,
  drop column if exists lease_id;

commit;
