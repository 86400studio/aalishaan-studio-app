-- 0011_messages — S1.8: the pending-work worker's leases and pauses, the message log, the private receipt and the
-- pending-order expiry (docs/database-changes/S1.8-0011-messages.md; docs/sprint-prompts/S1.8-worker-email-receipt.md
-- §H.3; docs/TECH-ARCHITECTURE.md §2 "Background work and idempotency", §4 row 0011, §7; decisions D-06, D-10, D-16,
-- D-20, D-61, D-68, D-69).
--
-- Why a migration at all: the outbox of 0002 holds work, but nothing claims it. The server reaches Postgres through
-- PostgREST only, where one request is one transaction — so a claim, a completion with its history row, a message's
-- write-ahead record and an order's expiry are each one function call. No external call (Razorpay, the email
-- provider, Storage) ever happens inside one.
--
-- What changes:
--   * pending_work gains the lease — the identity and the end of the one claim that may settle a row (lease_id,
--     lease_expires_at) — and the time its owner was told of a dead row (alerted_at); work_history gains the lease it
--     accounts for, unique, so an attempt is accounted once;
--   * work_pauses — the pause of one kind of work, or of all of it ('all'), with its reason; every change audited;
--   * messages — the transactional message log (one row per logical message): what identifies its request, how many
--     sends were started, and what the provider is known to have done: queued, unknown, accepted, bounced or failed.
--     Never "delivered", never "read". No link, no token, no rendered text;
--   * receipt_documents — the metadata of an order's one stored receipt PDF, and the private bucket `receipts` that
--     holds the file. No public URL, no storage policy: the server alone reads it, after the order's link has been
--     checked;
--   * one trigger on orders: an order whose payment becomes captured queues its receipt_pdf task in the same
--     transaction, whoever confirms it. The confirmation itself (payment_process_event, 0009) is not touched;
--   * nineteen functions (two of them trigger functions), in the house style of 0004–0010 (plpgsql, pinned empty
--     search_path, never SECURITY DEFINER, EXECUTE revoked from public / anon / authenticated and granted to
--     service_role only).
--
-- Rules these functions keep (the change record states each with its test):
--   * a claim takes one due row with FOR UPDATE SKIP LOCKED, counts the attempt and gives it a lease. Only the
--     holder of the current lease may settle the row; a lease that ran out is accounted for (its attempt is spent)
--     and the row goes back to the queue, or to the dead letters when its attempts are used up;
--   * every claim ends in exactly one work_history row. A pause gives the attempt back;
--   * a dead row is work that needs a person. Until its alerted_at is set nobody has been told: a run that was cut
--     off, or whose answer was lost, is made good by the next one;
--   * a pause is read when work is claimed and again before each external effect. A send already handed to the
--     provider is not recalled;
--   * a send is recorded as `unknown` BEFORE the provider is called and becomes `accepted` only on the provider's own
--     answer. A send whose outcome is unknown is repeated with the same key and the same request only while the
--     provider still remembers the key; after that it is left for a person, never sent again blindly. Only a message
--     the provider has refused every time, or was never given, may still change what it says — and then has a new key;
--   * an order expires only if it still awaits its payment, is under no review, its own stored deadline has passed by
--     the clock read after its lock was taken, no signed event of it is waiting, no payment of it is on record — and
--     the provider was asked and lists no payment that is live or unfinished. Everything else is left or flagged. An
--     expired order that is paid after all is payment_process_event's order_not_payable review (0009), never a
--     confirmation;
--   * lock order: the work row, then — for an expiry — the checkout's payment attempt row, then its order (0004's
--     order). The payment functions never wait for a work row, so the two cannot deadlock;
--   * refusals are fixed messages under a custom SQLSTATE (class ZW); no EXCEPTION block exists.
--
-- Applied to TEST by the owner-authorised trusted process and to PROD by the human owner only. No BEGIN/COMMIT (the
-- CLI applies the file as one unit). The paired schema-recovery artifact is supabase/rollbacks/0011_messages.down.sql.

-- (1) pending_work: the lease; work_history: the lease it accounts for ------------------------------------------

alter table public.pending_work
  add column lease_id         uuid,
  add column lease_expires_at timestamptz,
  add column alerted_at       timestamptz,
  -- A lease is the identity of one claim: it stands only on a claimed row, and always with its end. (A row claimed
  -- without one is not the worker's: it is never taken over.)
  add constraint pending_work_lease_is_whole
    check ((lease_id is null and lease_expires_at is null)
           or (status = 'claimed' and lease_id is not null and lease_expires_at is not null)),
  -- A row that is put back starts again: if it dies once more, its owner is told once more.
  add constraint pending_work_alerted_is_dead check (alerted_at is null or status = 'dead');

comment on column public.pending_work.lease_id is
  'S1.8: the identity of the current claim. Only a caller that presents it may settle the row; a new claim gets a new one. NULL unless the row is claimed.';
comment on column public.pending_work.lease_expires_at is
  'S1.8: when the current claim may be taken over. The worker''s run is cut off well before it. NULL unless the row is claimed.';
comment on column public.pending_work.alerted_at is
  'S1.8: when the owner was told that this dead row needs a person. NULL while nobody has been told, and on every row that is not dead.';

create index pending_work_lease_idx on public.pending_work (lease_expires_at) where lease_expires_at is not null;
create index pending_work_unalerted_idx on public.pending_work (updated_at) where status = 'dead' and alerted_at is null;

alter table public.work_history
  add column lease_id uuid;

comment on column public.work_history.lease_id is
  'S1.8: the claim this row accounts for — unique, so an attempt is accounted for once. NULL on rows written before S1.8.';

create unique index work_history_lease_key on public.work_history (lease_id) where lease_id is not null;

-- The expiry asks whether a signed event of the order still waits to be processed: only those rows are read.
create index provider_events_waiting_idx on public.provider_events (received_at)
  where processing_status in ('received', 'failed');

-- (2) pauses ------------------------------------------------------------------------------------------------------

create table public.work_pauses (
  scope      text        not null,
  paused     boolean     not null,
  reason     text        not null,
  changed_at timestamptz not null default now(),
  constraint work_pauses_pkey primary key (scope),
  -- 'all', or a pending_work kind.
  constraint work_pauses_scope_shape check (scope ~ '^[a-z][a-z0-9_]{1,60}$'),
  constraint work_pauses_reason_length check (char_length(reason) between 3 and 300)
);

comment on table public.work_pauses is
  'S1.8: the pauses of the pending-work worker — one row per scope that was ever paused: a kind of work, or ''all''. No row, or paused = false, is running. Written by work_set_pause only, which audits every change (the Admin control is S2.2''s).';

select public.lock_down_table('public.work_pauses');
revoke all privileges on table public.work_pauses from service_role;
grant select, insert, update on table public.work_pauses to service_role;

create or replace function public.work_is_paused(p_kind text)
returns boolean
language plpgsql
stable
set search_path = ''
as $fn$
begin
  return exists (select 1 from public.work_pauses p where p.paused and p.scope in ('all', p_kind));
end;
$fn$;

comment on function public.work_is_paused(text) is
  'S1.8: whether a kind of work is paused, by itself or with all work. Reads only; EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_is_paused(text) from public, anon, authenticated;
grant execute on function public.work_is_paused(text) to service_role;

create or replace function public.work_set_pause(
  p_scope    text,
  p_paused   boolean,
  p_reason   text,
  p_staff_id uuid default null)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_before boolean;
begin
  if coalesce(p_scope !~ '^[a-z][a-z0-9_]{1,60}$', true)
     or p_paused is null
     or coalesce(char_length(btrim(p_reason)) not between 3 and 300, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;

  insert into public.work_pauses (scope, paused, reason)
  values (p_scope, false, btrim(p_reason))
  on conflict (scope) do nothing;
  select p.paused into v_before from public.work_pauses p where p.scope = p_scope for update;

  if v_before is distinct from p_paused then
    update public.work_pauses
       set paused = p_paused, reason = btrim(p_reason), changed_at = now()
     where scope = p_scope;
    insert into public.audit_log (actor_type, actor_id, action, entity_type, entity_id, previous, next, reason)
    values (
      case when p_staff_id is null then 'system' else 'staff' end,
      p_staff_id,
      case when p_paused then 'work.paused' else 'work.resumed' end,
      'work_pause',
      p_scope,
      jsonb_build_object('paused', v_before),
      jsonb_build_object('paused', p_paused),
      btrim(p_reason));
  end if;

  return jsonb_build_object(
    'scope', p_scope, 'paused', p_paused, 'changed', v_before is distinct from p_paused);
end;
$fn$;

comment on function public.work_set_pause(text, boolean, text, uuid) is
  'S1.8: pauses or resumes one kind of work, or all of it (''all''), with a reason and one audit row (work.paused / work.resumed) per change; the same state again changes nothing. Paused work stays queued and spends no attempt. The caller authorises the person: before S2.2''s Admin control, the operator runs it by hand (docs/HANDOFF.md). EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_set_pause(text, boolean, text, uuid) from public, anon, authenticated;
grant execute on function public.work_set_pause(text, boolean, text, uuid) to service_role;

-- (3) claim, settle, requeue ----------------------------------------------------------------------------------------

create or replace function public.work_settle(
  p_work          uuid,
  p_lease         uuid,
  p_outcome       text,
  p_code          text,
  p_retry_seconds integer default null)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work    public.pending_work%rowtype;
  v_outcome text;
  v_status  text;
  v_delay   integer;
begin
  if p_work is null or p_lease is null
     or coalesce(p_outcome not in ('succeeded', 'retry', 'dead', 'paused'), true)
     or coalesce(p_code !~ '^[a-z][a-z0-9_]{1,59}$', true)
     or (p_retry_seconds is not null and p_retry_seconds not between 1 and 86400) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;

  select w.* into v_work from public.pending_work w where w.id = p_work for update;
  if not found or v_work.status <> 'claimed' or v_work.lease_id is distinct from p_lease then
    raise exception 'work: lease_lost' using errcode = 'ZW010';
  end if;

  -- The attempt was counted when the row was claimed: the last allowed one cannot be retried.
  v_outcome := case when p_outcome = 'retry' and v_work.attempts >= v_work.max_attempts then 'dead' else p_outcome end;
  v_status := case v_outcome when 'succeeded' then 'done' when 'dead' then 'dead' else 'queued' end;
  v_delay := coalesce(p_retry_seconds, case v_work.attempts
    when 1 then 60 when 2 then 300 when 3 then 1800 when 4 then 7200 else 21600 end);

  insert into public.work_history (pending_work_id, attempt, outcome, detail, lease_id)
  values (v_work.id, v_work.attempts, v_outcome, p_code, p_lease);

  update public.pending_work
     set status = v_status,
         -- A pause gives the attempt back: it was never made.
         attempts = case when v_outcome = 'paused' then v_work.attempts - 1 else v_work.attempts end,
         run_after = case when v_outcome = 'retry' then clock_timestamp() + make_interval(secs => v_delay)
                          else v_work.run_after end,
         lease_id = null,
         lease_expires_at = null,
         last_error = case when v_outcome = 'succeeded' then null else p_code end
   where id = v_work.id;

  if v_outcome = 'dead' then
    insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason, external_ref)
    values (
      'system',
      'work.dead',
      'pending_work',
      v_work.id::text,
      jsonb_build_object('status', 'claimed'),
      jsonb_build_object('status', 'dead', 'kind', v_work.kind, 'attempts', v_work.attempts,
                         'entity_type', v_work.entity_type, 'entity_id', v_work.entity_id),
      p_code,
      null);
  end if;

  return jsonb_build_object('outcome', v_outcome, 'status', v_status, 'code', p_code);
end;
$fn$;

comment on function public.work_settle(uuid, uuid, text, text, integer) is
  'S1.8: ends one claim — succeeded (done), retry (queued again after a delay: the given one, or 1 minute, 5 minutes, 30 minutes, 2 hours, then 6 hours by attempt; dead when the attempts are used up), dead, or paused (queued again, the attempt given back) — with its one work_history row, in one transaction. Only the holder of the current lease may: anything else is refused (ZW010) and changes nothing. A dead row also writes one audit row work.dead. The code is an enumerated word, never a provider''s text. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_settle(uuid, uuid, text, text, integer) from public, anon, authenticated;
grant execute on function public.work_settle(uuid, uuid, text, text, integer) to service_role;

create or replace function public.work_claim(
  p_worker        text,
  p_kinds         text[],
  p_lease_seconds integer)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work  public.pending_work%rowtype;
  v_lost  record;
  v_taken integer := 0;
  v_dead  integer := 0;
begin
  if coalesce(p_worker !~ '^[a-z0-9][a-z0-9:_.-]{0,119}$', true)
     or coalesce(cardinality(p_kinds) not between 1 and 20, true)
     or array_position(p_kinds, null) is not null
     or coalesce(p_lease_seconds not between 60 and 900, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;

  -- (a) claims whose lease ran out: their worker is gone. The attempt was made as far as anyone can know, so it is
  --     accounted for and spent; the row goes back to the queue, or to the dead letters.
  for v_lost in
    select w.id, w.lease_id
      from public.pending_work w
     where w.lease_expires_at <= clock_timestamp() and w.kind = any (p_kinds)
     order by w.lease_expires_at
     limit 20
       for update skip locked
  loop
    if public.work_settle(v_lost.id, v_lost.lease_id, 'retry', 'lease_expired', null) ->> 'status' = 'dead' then
      v_dead := v_dead + 1;
    end if;
    v_taken := v_taken + 1;
  end loop;

  -- (b) one due row of a kind the caller handles and nobody has paused: the kinds in the caller's own order, then the
  --     oldest due. A kind the caller does not name is never touched: it waits for a deployment that knows it.
  select w.* into v_work
    from public.pending_work w
   where w.status = 'queued'
     and w.run_after <= clock_timestamp()
     and w.kind = any (p_kinds)
     and not exists (select 1 from public.work_pauses p where p.paused and p.scope in ('all', w.kind))
   order by array_position(p_kinds, w.kind), w.run_after, w.created_at, w.id
   limit 1
     for update skip locked;
  if not found then
    return jsonb_build_object('task', null, 'expired_leases', v_taken, 'dead_leases', v_dead);
  end if;

  update public.pending_work
     set status = 'claimed',
         attempts = attempts + 1,
         claimed_at = clock_timestamp(),
         claimed_by = p_worker,
         lease_id = gen_random_uuid(),
         lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds)
   where id = v_work.id
   returning * into v_work;

  return jsonb_build_object(
    'task', jsonb_build_object(
      'id', v_work.id,
      'lease', v_work.lease_id,
      'kind', v_work.kind,
      'entity_type', v_work.entity_type,
      'entity_id', v_work.entity_id,
      'payload', v_work.payload,
      'attempt', v_work.attempts,
      'max_attempts', v_work.max_attempts),
    'expired_leases', v_taken,
    'dead_leases', v_dead);
end;
$fn$;

comment on function public.work_claim(text, text[], integer) is
  'S1.8: takes one due unit of pending work of the given kinds — the kinds in the order they are given, the oldest due first within one; FOR UPDATE SKIP LOCKED, so concurrent workers never take the same row — counts its attempt and gives it a new lease. First it accounts for claims of those kinds whose lease ran out (at most 20 a call): one work_history row lease_expired each, and the row is queued again or dead. A paused kind is not taken; a kind the caller does not name is never touched. Answers the task or null, how many leases had run out and how many of those rows are dead now. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_claim(text, text[], integer) from public, anon, authenticated;
grant execute on function public.work_claim(text, text[], integer) to service_role;

create or replace function public.work_requeue(
  p_work     uuid,
  p_reason   text,
  p_staff_id uuid default null)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work public.pending_work%rowtype;
begin
  if p_work is null or coalesce(char_length(btrim(p_reason)) not between 3 and 300, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  select w.* into v_work from public.pending_work w where w.id = p_work for update;
  if not found or v_work.status <> 'dead' then
    raise exception 'work: state_conflict' using errcode = 'ZW012';
  end if;
  update public.pending_work
     set status = 'queued', attempts = 0, run_after = clock_timestamp(), alerted_at = null
   where id = v_work.id;
  insert into public.audit_log (actor_type, actor_id, action, entity_type, entity_id, previous, next, reason)
  values (
    case when p_staff_id is null then 'system' else 'staff' end,
    p_staff_id,
    'work.requeued',
    'pending_work',
    v_work.id::text,
    jsonb_build_object('status', 'dead', 'attempts', v_work.attempts, 'last_error', v_work.last_error),
    jsonb_build_object('status', 'queued', 'attempts', 0, 'kind', v_work.kind),
    btrim(p_reason));
  return jsonb_build_object('id', v_work.id, 'status', 'queued');
end;
$fn$;

comment on function public.work_requeue(uuid, text, uuid) is
  'S1.8: puts one dead unit of work back in the queue with fresh attempts, a reason and one audit row (work.requeued); if it dies again, its owner is told again. Safe for a message whose acceptance is unknown: message_begin_send refuses to send it again once the provider may have forgotten its key. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_requeue(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.work_requeue(uuid, text, uuid) to service_role;

-- The owner is told from what is stored, never from what one run saw: whatever became of the run that buried a row,
-- the row stays on this list until somebody has been told.
create or replace function public.work_unalerted(p_limit integer)
returns jsonb
language plpgsql
stable
set search_path = ''
as $fn$
begin
  if coalesce(p_limit not between 1 and 200, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  return (
    select coalesce(
             jsonb_agg(
               jsonb_build_object(
                 'id', d.id,
                 'kind', d.kind,
                 'code', case when d.last_error ~ '^[a-z][a-z0-9_]{1,59}$' then d.last_error else 'unknown' end,
                 -- Nothing changes a row while it is on this list: its last change is its end.
                 'died_at', d.updated_at)
               order by d.updated_at desc, d.id),
             '[]'::jsonb)
      from (
        select w.id, w.kind, w.last_error, w.updated_at
          from public.pending_work w
         where w.status = 'dead' and w.alerted_at is null
         order by w.updated_at desc, w.id
         limit p_limit) d);
end;
$fn$;

comment on function public.work_unalerted(integer) is
  'S1.8: the dead rows whose owner has not been told yet, the newest first, at most the given number: the id, the kind, the enumerated code and the time of death of each — nothing of the order. Reads only; EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_unalerted(integer) from public, anon, authenticated;
grant execute on function public.work_unalerted(integer) to service_role;

create or replace function public.work_mark_alerted(p_ids uuid[])
returns integer
language plpgsql
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  if coalesce(cardinality(p_ids) not between 1 and 200, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  update public.pending_work
     set alerted_at = clock_timestamp()
   where id = any (p_ids) and status = 'dead' and alerted_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$fn$;

comment on function public.work_mark_alerted(uuid[]) is
  'S1.8: records that the owner has been told of the given dead rows — called only after the alert has left. A row that is not dead any more, or was marked before, is left as it is. Answers how many were marked. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_mark_alerted(uuid[]) from public, anon, authenticated;
grant execute on function public.work_mark_alerted(uuid[]) to service_role;

-- The claim a domain function works under: the row, locked, still held by this lease, of the expected kind and about
-- an order. Shared by the functions below.
create or replace function public.work_held(p_work uuid, p_lease uuid, p_kind text)
returns public.pending_work
language plpgsql
set search_path = ''
as $fn$
declare
  v_work public.pending_work%rowtype;
begin
  if p_work is null or p_lease is null then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  select w.* into v_work from public.pending_work w where w.id = p_work for update;
  if not found or v_work.status <> 'claimed' or v_work.lease_id is distinct from p_lease then
    raise exception 'work: lease_lost' using errcode = 'ZW010';
  end if;
  if v_work.kind <> p_kind or v_work.entity_type <> 'order' or v_work.entity_id is null then
    raise exception 'work: task_mismatch' using errcode = 'ZW011';
  end if;
  return v_work;
end;
$fn$;

comment on function public.work_held(uuid, uuid, text) is
  'S1.8: the claimed row a domain function works under, locked — refused when the lease is not the current one (ZW010) or the row is not of the expected kind about an order (ZW011). EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_held(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.work_held(uuid, uuid, text) to service_role;

-- (4) the message log ------------------------------------------------------------------------------------------------

create table public.messages (
  id                  uuid        not null default gen_random_uuid(),
  -- One logical message: the dedupe key of the work that asked for it.
  operation_key       text        not null,
  order_id            uuid        not null,
  channel             text        not null default 'email',
  template_id         text        not null,
  template_version    integer     not null,
  template_status     text        not null,
  sender              text        not null,
  recipient           text,
  recipient_policy    text        not null,
  link_origin         text        not null,
  provider            text        not null,
  provider_key        text        not null,
  request_sha256      text,
  status              text        not null default 'queued',
  attempts            integer     not null default 0,
  last_attempt_at     timestamptz,
  unknown_since       timestamptz,
  accepted_at         timestamptz,
  provider_message_id text,
  last_error          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint messages_pkey primary key (id),
  constraint messages_operation_key_key unique (operation_key),
  constraint messages_provider_key_key unique (provider, provider_key),
  constraint messages_order_id_fkey foreign key (order_id) references public.orders (id) on delete restrict,
  constraint messages_operation_key_length check (char_length(operation_key) between 1 and 200),
  constraint messages_channel_allowed check (channel in ('email')),
  constraint messages_template_id_shape check (template_id ~ '^[a-z][a-z0-9-]{1,59}$'),
  constraint messages_template_version_positive check (template_version >= 1),
  constraint messages_template_status_allowed check (template_status in ('pending_owner_approval', 'approved')),
  constraint messages_sender_length check (char_length(sender) between 3 and 320),
  constraint messages_recipient_length check (recipient is null or char_length(recipient) between 3 and 254),
  constraint messages_recipient_policy_allowed check (recipient_policy in ('customer', 'test_inbox')),
  constraint messages_link_origin_shape check (link_origin ~ '^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
  constraint messages_provider_allowed check (provider in ('resend')),
  constraint messages_provider_key_length check (char_length(provider_key) between 1 and 200),
  constraint messages_request_sha256_shape check (request_sha256 is null or request_sha256 ~ '^[0-9a-f]{64}$'),
  constraint messages_status_allowed check (status in ('queued', 'unknown', 'accepted', 'bounced', 'failed')),
  constraint messages_attempts_nonnegative check (attempts >= 0),
  constraint messages_provider_message_id_length
    check (provider_message_id is null or char_length(provider_message_id) between 1 and 200),
  constraint messages_last_error_shape check (last_error is null or last_error ~ '^[a-z][a-z0-9_]{1,59}$'),
  -- Accepted and bounced are the provider's own answers: never without the provider's id and the time of acceptance.
  constraint messages_accepted_is_evidenced
    check (status not in ('accepted', 'bounced') or (provider_message_id is not null and accepted_at is not null)),
  constraint messages_unknown_is_dated check (status <> 'unknown' or unknown_since is not null),
  constraint messages_attempted_is_fingerprinted
    check (attempts = 0 or (request_sha256 is not null and last_attempt_at is not null))
);

create index messages_order_id_idx on public.messages (order_id);
create unique index messages_provider_message_key
  on public.messages (provider, provider_message_id) where provider_message_id is not null;

comment on table public.messages is
  'S1.8: the transactional message log — one row per logical message, created before anything is sent. What identifies the request — the template and its version, the sender, the intended recipient and the policy that decides who really receives it, the origin its link uses, the provider key and the SHA-256 of the exact request — is frozen from the first send on, unless the provider has refused every send: then nothing of it is out, and it may be put right. Status is what is known: queued (nothing sent), unknown (a send was started; its outcome is not known), accepted (the provider said so — never "delivered" or "read"), bounced (the provider said so; S2.18), failed (refused, nothing sent). Never the link, its token or the rendered text. Written by the message_* functions only.';
comment on column public.messages.recipient is
  'S1.8: the customer''s address as it was when the message was prepared — PII; an erasure (S2.12) may set it to NULL, nothing else changes it. With recipient_policy test_inbox the message went to the environment''s test inbox instead, whose address is not stored.';
comment on column public.messages.provider_key is
  'S1.8: the idempotency key every send of this request carries: one key for one request. Resend remembers a key for 24 hours.';
comment on column public.messages.unknown_since is
  'S1.8: when the first send with an unknown outcome was started: the start of the time in which the same key may be tried again.';

create trigger messages_set_updated_at
  before update on public.messages for each row execute function public.set_updated_at();

create or replace function public.guard_message()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_unsent boolean;
begin
  if tg_op = 'DELETE' then
    raise exception 'public.messages keeps every message: DELETE is not allowed' using errcode = '42501';
  end if;
  -- Nothing of it can be with the provider: it was never sent, or every send was refused by the provider's own answer.
  v_unsent := old.status in ('queued', 'failed') and old.unknown_since is null;
  if (new.id, new.operation_key, new.order_id, new.channel, new.created_at)
     is distinct from
     (old.id, old.operation_key, old.order_id, old.channel, old.created_at)
     or (not v_unsent
         and ((new.template_id, new.template_version, new.template_status, new.sender, new.recipient_policy,
               new.link_origin, new.provider, new.provider_key, new.request_sha256)
              is distinct from
              (old.template_id, old.template_version, old.template_status, old.sender, old.recipient_policy,
               old.link_origin, old.provider, old.provider_key, old.request_sha256)
              or (new.recipient is distinct from old.recipient and new.recipient is not null)))
     or (old.provider_message_id is not null and new.provider_message_id is distinct from old.provider_message_id)
     or (old.accepted_at is not null and new.accepted_at is distinct from old.accepted_at)
     or new.attempts < old.attempts then
    raise exception 'public.messages: what identifies a message never changes' using errcode = '23514';
  end if;
  if new.status is distinct from old.status
     and not (
       (old.status = 'queued' and new.status in ('unknown', 'failed'))
       or (old.status = 'unknown' and new.status in ('queued', 'accepted', 'failed'))
       or (old.status = 'accepted' and new.status = 'bounced')
       or (old.status = 'failed' and new.status = 'queued' and v_unsent)
     ) then
    raise exception 'public.messages: a message does not go from % to %', old.status, new.status
      using errcode = '23514';
  end if;
  return new;
end;
$fn$;

comment on function public.guard_message() is
  'S1.8: BEFORE UPDATE OR DELETE trigger function on messages — a message is never deleted; once a send of it may have been taken, what identifies its request never changes (the recipient may only be erased); and its status only moves queued → unknown / failed, unknown → queued / accepted / failed, failed → queued, accepted → bounced. Pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.guard_message() from public, anon, authenticated;
grant execute on function public.guard_message() to service_role;

create trigger messages_guard
  before update or delete on public.messages for each row execute function public.guard_message();

select public.lock_down_table('public.messages');
revoke all privileges on table public.messages from service_role;
grant select, insert, update on table public.messages to service_role;

create or replace function public.message_prepare_confirmation(p_work uuid, p_lease uuid, p_terms jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work     public.pending_work;
  v_order    public.orders%rowtype;
  v_message  public.messages%rowtype;
  v_new      boolean;
  v_email    text;
  v_snapshot jsonb;
begin
  if p_terms is null or jsonb_typeof(p_terms) is distinct from 'object'
     or (select count(*) from jsonb_object_keys(p_terms)) <> 7
     or not (p_terms ?& array['template_id', 'template_version', 'template_status', 'sender', 'recipient_policy',
                              'link_origin', 'provider'])
     or coalesce((p_terms ->> 'template_version') !~ '^[1-9][0-9]{0,3}$', true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  v_work := public.work_held(p_work, p_lease, 'send_confirmation');

  select o.* into v_order from public.orders o where o.id = v_work.entity_id;
  if not found or v_order.payment_status <> 'captured' or v_order.confirmed_at is null
     or v_order.fulfilment_status in ('pending_payment', 'cancelled') then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'order_not_confirmed', null);
  end if;
  select s.snapshot into v_snapshot from public.purchase_snapshots s where s.order_id = v_order.id;
  if v_snapshot is null then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'snapshot_missing', null);
  end if;

  select m.* into v_message from public.messages m where m.operation_key = v_work.dedupe_key for update;
  v_new := not found;
  if v_new or (v_message.status in ('queued', 'failed') and v_message.unknown_since is null) then
    -- Nothing of it can be with the provider, so it says what is right now: this deployment's template, sender and
    -- origin and the order's own contact. A wrong sender or address the provider refused is put right by the next try.
    -- From the moment a send may have been taken, no later deployment changes any of it.
    select c.email into v_email from public.customers_contact c where c.id = v_order.customer_id;
    if v_email is null then
      return jsonb_build_object('step', 'settled')
             || public.work_settle(p_work, p_lease, 'dead', 'recipient_missing', null);
    end if;
    if v_new then
      insert into public.messages (
        operation_key, order_id, template_id, template_version, template_status, sender, recipient, recipient_policy,
        link_origin, provider, provider_key)
      values (
        v_work.dedupe_key, v_order.id, p_terms ->> 'template_id', (p_terms ->> 'template_version')::integer,
        p_terms ->> 'template_status', p_terms ->> 'sender', v_email, p_terms ->> 'recipient_policy',
        p_terms ->> 'link_origin', p_terms ->> 'provider', 'aalishaan-message-' || gen_random_uuid()::text)
      returning * into v_message;
    else
      update public.messages
         set template_id = p_terms ->> 'template_id',
             template_version = (p_terms ->> 'template_version')::integer,
             template_status = p_terms ->> 'template_status',
             sender = p_terms ->> 'sender',
             recipient = v_email,
             recipient_policy = p_terms ->> 'recipient_policy',
             link_origin = p_terms ->> 'link_origin',
             provider = p_terms ->> 'provider',
             status = 'queued'
       where id = v_message.id
      returning * into v_message;
    end if;
  elsif v_message.status in ('accepted', 'bounced') then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'succeeded', 'already_accepted', null);
  elsif v_message.recipient is null then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'recipient_missing', null);
  end if;

  return jsonb_build_object(
    'step', 'render',
    'message', jsonb_build_object(
      'template_id', v_message.template_id,
      'template_version', v_message.template_version,
      'sender', v_message.sender,
      'recipient', v_message.recipient,
      'recipient_policy', v_message.recipient_policy,
      'link_origin', v_message.link_origin,
      'provider', v_message.provider,
      'provider_key', v_message.provider_key),
    'order', jsonb_build_object(
      'order_number', v_order.order_number,
      'confirmed_at', v_order.confirmed_at,
      'synthetic', v_order.synthetic,
      'token_salt', v_order.confirmation_token_salt,
      'token_hash', v_order.confirmation_token_hash,
      'items', v_snapshot -> 'items',
      'totals', v_snapshot -> 'totals'));
end;
$fn$;

comment on function public.message_prepare_confirmation(uuid, uuid, jsonb) is
  'S1.8: the first step of an order''s confirmation message, under the lease of its send_confirmation task: creates the message once, or finds it, and answers what the request is rendered from. While nothing of it can be with the provider — it was never sent, or every send was refused — it is written from the caller''s terms and the order''s contact as they are now; once a send may have been taken it is answered as it was, whatever the caller''s terms are. Settles the task instead when there is nothing to send: the message already accepted; or — dead — the order not confirmed, or its snapshot or recipient missing. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.message_prepare_confirmation(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.message_prepare_confirmation(uuid, uuid, jsonb) to service_role;

create or replace function public.message_begin_send(p_work uuid, p_lease uuid, p_request_sha256 text)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work    public.pending_work;
  v_message public.messages%rowtype;
  v_key     text;
  v_now     timestamptz;
begin
  if coalesce(p_request_sha256 !~ '^[0-9a-f]{64}$', true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  v_work := public.work_held(p_work, p_lease, 'send_confirmation');
  select m.* into v_message from public.messages m where m.operation_key = v_work.dedupe_key for update;
  if not found or v_message.status not in ('queued', 'unknown') then
    raise exception 'work: state_conflict' using errcode = 'ZW012';
  end if;

  -- The pause is read again here, right before the send: after this call the message is with the provider.
  if public.work_is_paused(v_work.kind) then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'paused', 'paused', null);
  end if;
  if v_message.request_sha256 is not null and v_message.request_sha256 is distinct from p_request_sha256 then
    -- While a send may have been taken, the message is always the same request. Another one under the same key would be
    -- refused by the provider — or, once the key is forgotten, be a second email.
    if v_message.unknown_since is not null then
      return jsonb_build_object('step', 'settled')
             || public.work_settle(p_work, p_lease, 'dead', 'request_changed', null);
    end if;
    -- Every send so far was refused, and this is another request: it has a key of its own.
    v_key := 'aalishaan-message-' || gen_random_uuid()::text;
  end if;
  -- Resend remembers a key for 24 hours. Once it may have forgotten this one, a repeat of a send whose outcome is
  -- unknown could be a second email: from an hour before then a person looks at the provider instead.
  v_now := clock_timestamp();
  if v_message.unknown_since is not null and v_now >= v_message.unknown_since + interval '23 hours' then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'acceptance_unknown', null);
  end if;

  -- The record comes before the send: if the worker dies now, the message says honestly that its outcome is unknown.
  update public.messages
     set status = 'unknown',
         provider_key = coalesce(v_key, provider_key),
         request_sha256 = p_request_sha256,
         attempts = attempts + 1,
         last_attempt_at = v_now,
         unknown_since = coalesce(unknown_since, v_now),
         last_error = null
   where id = v_message.id
   returning * into v_message;

  return jsonb_build_object('step', 'send', 'provider_key', v_message.provider_key, 'attempt', v_message.attempts);
end;
$fn$;

comment on function public.message_begin_send(uuid, uuid, text) is
  'S1.8: the write-ahead record of one send, called right before the provider is: the pause is read once more, the request''s SHA-256 is stored, and the message becomes unknown until the provider''s answer is recorded. While an earlier send may have been taken, the request must be the same one and keeps its key; when every earlier send was refused it may be another one, which gets a new key. Settles the task instead when it is paused, when the request changed after a send that may have been taken (dead) or when an unknown outcome is 23 hours old, an hour before Resend forgets the key (dead: acceptance_unknown — never sent again blindly). EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.message_begin_send(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.message_begin_send(uuid, uuid, text) to service_role;

create or replace function public.message_finish_send(
  p_work                uuid,
  p_lease               uuid,
  p_result              text,
  p_code                text,
  p_provider_message_id text default null,
  p_retry_seconds       integer default null)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work    public.pending_work;
  v_message public.messages%rowtype;
  v_only    boolean;
begin
  if coalesce(p_result not in ('accepted', 'not_accepted', 'refused', 'unknown', 'conflict'), true)
     or coalesce(p_code !~ '^[a-z][a-z0-9_]{1,59}$', true)
     or (p_result = 'accepted') is distinct from (p_provider_message_id is not null)
     or (p_provider_message_id is not null and p_provider_message_id !~ '^[A-Za-z0-9_-]{8,120}$') then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  v_work := public.work_held(p_work, p_lease, 'send_confirmation');
  select m.* into v_message from public.messages m where m.operation_key = v_work.dedupe_key for update;
  if not found or v_message.status <> 'unknown' then
    raise exception 'work: state_conflict' using errcode = 'ZW012';
  end if;

  if p_result = 'accepted' then
    update public.messages
       set status = 'accepted', provider_message_id = p_provider_message_id, accepted_at = clock_timestamp(),
           last_error = null
     where id = v_message.id;
    return public.work_settle(p_work, p_lease, 'succeeded', p_code, null);
  end if;

  -- "Nothing was sent" is only said when this send was the first uncertain one: an earlier send whose outcome is
  -- unknown may still have been accepted, whatever this answer says.
  v_only := v_message.unknown_since = v_message.last_attempt_at;
  if p_result in ('not_accepted', 'refused') and v_only then
    update public.messages
       set status = case when p_result = 'refused' then 'failed' else 'queued' end,
           unknown_since = null,
           last_error = p_code
     where id = v_message.id;
  else
    update public.messages set last_error = p_code where id = v_message.id;
  end if;

  return public.work_settle(
    p_work, p_lease, case when p_result in ('refused', 'conflict') then 'dead' else 'retry' end, p_code,
    p_retry_seconds);
end;
$fn$;

comment on function public.message_finish_send(uuid, uuid, text, text, text, integer) is
  'S1.8: records what is known after a send, and settles its task in the same transaction: accepted (with the provider''s id — the only way to accepted), not_accepted (the provider took nothing; retried), refused (it will not take this request: dead, until a person has put it right and requeued it), unknown (no usable answer; retried with the same key) or conflict (the provider holds another request under this key: dead). "Nothing was sent" is recorded only when no earlier send is still unknown. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.message_finish_send(uuid, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.message_finish_send(uuid, uuid, text, text, text, integer) to service_role;

-- (5) the private receipt ----------------------------------------------------------------------------------------------

-- Private: no public URL, and no policy on storage.objects for it, so anon and authenticated can neither list, read
-- nor write it (0001's rule). The limit and the type bound what the server itself may store. A bucket of this name that
-- is already there (the down file leaves it) is made exactly this, private above all.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 1048576, array['application/pdf'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create table public.receipt_documents (
  id               uuid        not null default gen_random_uuid(),
  order_id         uuid        not null,
  template_version integer     not null,
  object_path      text        not null,
  sha256           text        not null,
  byte_size        integer     not null,
  created_at       timestamptz not null default now(),
  constraint receipt_documents_pkey primary key (id),
  constraint receipt_documents_order_id_key unique (order_id),
  constraint receipt_documents_object_path_key unique (object_path),
  constraint receipt_documents_order_id_fkey foreign key (order_id) references public.orders (id) on delete restrict,
  constraint receipt_documents_template_version_positive check (template_version >= 1),
  -- The path is made of the order's internal id only: no order number, no name, no token.
  constraint receipt_documents_object_path_shape
    check (object_path = 'orders/' || order_id::text || '/receipt-v' || template_version::text || '.pdf'),
  constraint receipt_documents_sha256_shape check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint receipt_documents_byte_size_bounded check (byte_size between 1 and 1048576)
);

comment on table public.receipt_documents is
  'S1.8: the one receipt PDF of a confirmed order — where it is in the private bucket receipts, its SHA-256 and its size. A row exists only once the file is stored; append-only. The file is served by /order/[token]/receipt alone, after the order''s link has been checked. Not a tax invoice (S2.15).';

create trigger receipt_documents_append_only
  before update or delete on public.receipt_documents for each row execute function public.refuse_change();

select public.lock_down_table('public.receipt_documents');
revoke all privileges on table public.receipt_documents from service_role;
grant select, insert on table public.receipt_documents to service_role;

create or replace function public.queue_receipt()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  insert into public.pending_work (kind, entity_type, entity_id, dedupe_key, payload)
  values ('receipt_pdf', 'order', new.id, 'receipt_pdf:order:' || new.id::text, jsonb_build_object('v', 1))
  on conflict (dedupe_key) do nothing;
  return null;
end;
$fn$;

comment on function public.queue_receipt() is
  'S1.8: AFTER UPDATE trigger function on orders — an order whose payment has just become captured queues its one receipt_pdf task, in the transaction that confirmed it. Pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.queue_receipt() from public, anon, authenticated;
grant execute on function public.queue_receipt() to service_role;

create trigger orders_queue_receipt
  after update on public.orders for each row
  when (new.payment_status = 'captured' and old.payment_status is distinct from 'captured')
  execute function public.queue_receipt();

-- What a receipt shows, of a confirmed order only: the snapshot's facts, never the contact or the full address.
create or replace function public.receipt_facts(p_order uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $fn$
begin
  return (
    select jsonb_build_object(
             'order_number', o.order_number,
             'confirmed_at', o.confirmed_at,
             'synthetic', o.synthetic,
             'currency', o.currency,
             'subtotal_paise', o.subtotal_paise,
             'shipping_paise', o.shipping_paise,
             'tax_paise', o.tax_paise,
             'total_paise', o.total_paise,
             'pincode', s.snapshot #>> '{address,pincode}',
             -- How the payment that confirmed the order was made, as the signed captured event states it.
             'payment_method', (
               select e.payload #>> '{payload,payment,entity,method}'
                 from public.audit_log a
                 join public.provider_events e
                   on e.id = case when a.next ->> 'event' ~ '^[0-9a-f-]{36}$' then (a.next ->> 'event')::uuid end
                where a.entity_type = 'order' and a.entity_id = o.id::text
                  and a.action = 'payment.captured.confirmed'
                order by a.created_at
                limit 1),
             'items', s.snapshot -> 'items')
      from public.orders o
      join public.purchase_snapshots s on s.order_id = o.id
     where o.id = p_order and o.payment_status = 'captured' and o.confirmed_at is not null);
end;
$fn$;

comment on function public.receipt_facts(uuid) is
  'S1.8: what the receipt of a confirmed order shows — its number, the time its payment was confirmed, its totals, the PIN code it goes to, how it was paid (from the signed captured event; NULL when that does not say) and its items as the purchase snapshot holds them. No name, contact or address. NULL while the order is not confirmed. The page and the PDF are both made from this one answer. Reads only; EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.receipt_facts(uuid) from public, anon, authenticated;
grant execute on function public.receipt_facts(uuid) to service_role;

create or replace function public.receipt_prepare(p_work uuid, p_lease uuid)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work  public.pending_work;
  v_facts jsonb;
begin
  v_work := public.work_held(p_work, p_lease, 'receipt_pdf');
  if public.work_is_paused(v_work.kind) then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'paused', 'paused', null);
  end if;
  if exists (select 1 from public.receipt_documents d where d.order_id = v_work.entity_id) then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'succeeded', 'already_stored', null);
  end if;
  v_facts := public.receipt_facts(v_work.entity_id);
  if v_facts is null then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'order_not_confirmed', null);
  end if;
  return jsonb_build_object('step', 'render', 'order_id', v_work.entity_id, 'receipt', v_facts);
end;
$fn$;

comment on function public.receipt_prepare(uuid, uuid) is
  'S1.8: the first step of a receipt_pdf task, under its lease: what the PDF is rendered from — or the task settled when it is paused, already stored, or its order is not confirmed. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.receipt_prepare(uuid, uuid) from public, anon, authenticated;
grant execute on function public.receipt_prepare(uuid, uuid) to service_role;

create or replace function public.receipt_finish(
  p_work             uuid,
  p_lease            uuid,
  p_template_version integer,
  p_sha256           text,
  p_byte_size        integer)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work public.pending_work;
begin
  if coalesce(p_template_version < 1, true) or coalesce(p_sha256 !~ '^[0-9a-f]{64}$', true)
     or coalesce(p_byte_size not between 1 and 1048576, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  v_work := public.work_held(p_work, p_lease, 'receipt_pdf');
  insert into public.receipt_documents (order_id, template_version, object_path, sha256, byte_size)
  values (
    v_work.entity_id, p_template_version,
    'orders/' || v_work.entity_id::text || '/receipt-v' || p_template_version::text || '.pdf',
    p_sha256, p_byte_size);
  return public.work_settle(p_work, p_lease, 'succeeded', 'stored', null);
end;
$fn$;

comment on function public.receipt_finish(uuid, uuid, integer, text, integer) is
  'S1.8: records the stored PDF of an order''s receipt and settles its task, together. The path is the order''s own, made here: a repeat after a crash stores the same file at the same place. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.receipt_finish(uuid, uuid, integer, text, integer) from public, anon, authenticated;
grant execute on function public.receipt_finish(uuid, uuid, integer, text, integer) to service_role;

create or replace function public.order_receipt_view(p_token_hash text)
returns jsonb
language plpgsql
stable
set search_path = ''
as $fn$
begin
  if coalesce(p_token_hash !~ '^[0-9a-f]{64}$', true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  return (
    select jsonb_build_object(
             'receipt', public.receipt_facts(o.id),
             'document', case
               when d.id is not null then jsonb_build_object(
                 'state', 'stored', 'object_path', d.object_path, 'sha256', d.sha256, 'byte_size', d.byte_size)
               when w.status in ('queued', 'claimed') then jsonb_build_object('state', 'waiting')
               else jsonb_build_object('state', 'missing')
             end)
      from public.orders o
      left join public.receipt_documents d on d.order_id = o.id
      left join public.pending_work w on w.dedupe_key = 'receipt_pdf:order:' || o.id::text
     where o.confirmation_token_hash = p_token_hash);
end;
$fn$;

comment on function public.order_receipt_view(text) is
  'S1.8: the receipt behind a confirmation link, by the SHA-256 of the presented token: what it shows (NULL while the order is not confirmed) and where its PDF stands — stored (with its private path, for the server only), waiting (its task is queued or being made) or missing (its task ended without a file, or never existed). NULL when no order has this token; reads only. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.order_receipt_view(text) from public, anon, authenticated;
grant execute on function public.order_receipt_view(text) to service_role;

-- (6) the pending-order expiry -----------------------------------------------------------------------------------------

-- The orders the job looks at: those still awaiting payment and under no review — never the whole history.
create index orders_awaiting_payment_idx on public.orders (expires_at)
  where payment_status = 'pending' and not needs_review;

create or replace function public.expiry_enqueue_due(p_limit integer)
returns integer
language plpgsql
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  if coalesce(p_limit not between 1 and 200, true) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  insert into public.pending_work (kind, entity_type, entity_id, dedupe_key, payload, max_attempts)
  select 'expire_order', 'order', due.id, 'expire_order:order:' || due.id::text, jsonb_build_object('v', 1), 10
    from (
      select o.id, o.expires_at
        from public.orders o
       where o.payment_status = 'pending'
         and o.fulfilment_status = 'pending_payment'
         and not o.needs_review
         -- Its own stored deadline has passed — or it can be paid and has none, which a person must see.
         and (o.expires_at <= now()
              or (o.expires_at is null and exists (
                    select 1 from public.payment_attempts pa
                     where pa.order_id = o.id and pa.provider_order_state = 'linked')))
         and not exists (
           select 1 from public.pending_work w where w.dedupe_key = 'expire_order:order:' || o.id::text)
       order by o.expires_at nulls first, o.id
       limit p_limit) due
   order by due.expires_at nulls first, due.id
  on conflict (dedupe_key) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$fn$;

comment on function public.expiry_enqueue_due(integer) is
  'S1.8 (D-20): queues one expire_order task for each order that still awaits its payment past its own stored deadline, under no review, oldest first, at most the given number a call — and for an order that can be paid and has no deadline. One task per order, ever, by its key. An order with no provider order cannot be paid and is left alone. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.expiry_enqueue_due(integer) from public, anon, authenticated;
grant execute on function public.expiry_enqueue_due(integer) to service_role;

create or replace function public.order_expire(p_work uuid, p_lease uuid, p_provider_clear boolean)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  v_work   public.pending_work;
  v_pa     public.payment_attempts%rowtype;
  v_order  public.orders%rowtype;
  v_now    timestamptz;
  v_reason text;
begin
  if p_provider_clear is null then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  v_work := public.work_held(p_work, p_lease, 'expire_order');
  if public.work_is_paused(v_work.kind) then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'paused', 'paused', null);
  end if;

  -- The locks every writer of an order's payments takes, in their order (0005): the checkout's payment-attempt row,
  -- then its order. A capture being processed now finishes first, and is seen below.
  select pa.* into v_pa
    from public.payment_attempts pa
   where pa.order_id = v_work.entity_id and pa.provider_order_state is not null
     for update;
  select o.* into v_order from public.orders o where o.id = v_work.entity_id for update;
  if v_order.id is null or v_pa.id is null then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'order_not_found', null);
  end if;
  -- The clock is read once the locks are held: time spent waiting for them counts.
  v_now := clock_timestamp();

  if v_order.payment_status <> 'pending' or v_order.fulfilment_status <> 'pending_payment' then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'succeeded', 'no_longer_pending', null);
  elsif v_order.needs_review then
    -- A hold or a review: a person, or the payment's own signed event, decides — never the clock. Money may have been
    -- taken for an order that is not confirmed, so the task ends as one that needs a person.
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'under_review', null);
  elsif v_order.expires_at is null then
    v_reason := 'expiry_missing';
  elsif v_now < v_order.expires_at then
    raise exception 'work: state_conflict' using errcode = 'ZW012';
  elsif v_pa.provider_order_state <> 'linked' then
    raise exception 'work: state_conflict' using errcode = 'ZW012';
  elsif exists (
    -- A signed event of this order that is stored and not processed yet may be its capture, received in time.
    select 1 from public.provider_events e
     where e.provider = 'razorpay' and e.signature_ok and e.processing_status in ('received', 'failed')
       and e.payload #>> '{payload,payment,entity,order_id}' = v_pa.provider_order_id
  ) then
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'retry', 'event_waiting', null);
  elsif not p_provider_clear then
    return jsonb_build_object(
      'step', 'ask', 'payment_attempt_id', v_pa.id, 'provider_order_id', v_pa.provider_order_id);
  elsif exists (
    -- The provider lists nothing live, but a payment of this order is on record that has not failed — one a verified
    -- Checkout return reported. The two contradict each other: a person decides.
    select 1 from public.payment_attempts p
     where p.order_id = v_order.id and p.provider_order_state is null and p.status <> 'failed'
  ) then
    v_reason := 'payment_state_conflict';
  end if;

  if v_reason is not null then
    update public.orders set needs_review = true, payment_hold = null where id = v_order.id;
    insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason)
    values (
      'system', 'payment.review.' || v_reason, 'order', v_order.id::text,
      jsonb_build_object('payment_status', 'pending', 'needs_review', false, 'payment_hold', v_order.payment_hold),
      jsonb_build_object('payment_status', 'pending', 'needs_review', true, 'payment_hold', null),
      'expiry');
    return jsonb_build_object('step', 'settled')
           || public.work_settle(p_work, p_lease, 'dead', 'review_raised', null);
  end if;

  update public.orders set payment_status = 'expired' where id = v_order.id;
  insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason)
  values (
    'system', 'payment.expired', 'order', v_order.id::text,
    jsonb_build_object('payment_status', 'pending'),
    jsonb_build_object('payment_status', 'expired', 'expires_at', v_order.expires_at),
    'deadline_passed');
  return jsonb_build_object('step', 'settled')
         || public.work_settle(p_work, p_lease, 'succeeded', 'expired', null);
end;
$fn$;

comment on function public.order_expire(uuid, uuid, boolean) is
  'S1.8 (D-20, D-68, D-69): expires one unpaid order past its own stored deadline, under the lease of its expire_order task and the payment functions'' own locks. Called first with p_provider_clear = false: it answers ask, with the provider order to ask about, or settles the task when there is nothing to expire: paid or closed meanwhile (succeeded), or under a review or a hold (dead: it needs a person). Called again with true only after the provider answered that it lists no live and no unfinished payment for that order: every rule is judged again and the order becomes expired, with one audit row payment.expired. A signed event of the order waiting to be processed puts the task off. A deadline that is missing (expiry_missing), or a payment on record the provider does not list (payment_state_conflict), is a review for a person (dead: review_raised), never an expiry. It never touches fulfilment, items or a payment''s row, and never refunds. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.order_expire(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.order_expire(uuid, uuid, boolean) to service_role;
