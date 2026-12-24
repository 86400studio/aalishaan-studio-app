-- 0012_alerted_death.down.sql — the schema-recovery artifact paired with supabase/migrations/0012_alerted_death.sql
-- (S1.8).
--
-- This file lives outside supabase/migrations/ on purpose: `supabase db push` discovers only that folder, so
-- forward discovery can never run it. It is a plan, not permission: it is run only on a written authorisation
-- that names this file and the project, after the checks in docs/database-changes/S1.8-0012-alerted-death.md →
-- "Rollback plan", and only when forward-fixing is not possible — on TEST by the owner in the SQL editor or by the
-- builder under the owner's scoped delegation, on PROD by the human owner only.
--
-- It puts 0011's work_mark_alerted(uuid[]) back word for word and deletes nothing. Finding 5 of the review is then open
-- again: a mark that comes late can hide a new death. The application goes back first — one that passes the time of
-- death finds no such function, marks nothing and repeats its alerts.
--
-- **The newest first:** 0011's down file refuses to run while 0012 is applied.
--
-- The migration-ledger row is not touched here; the reversal is recorded afterwards with
-- `supabase migration repair --status reverted 0012 --project-ref <REF>` for the same project, before any later
-- re-apply.

begin;

drop function public.work_mark_alerted(uuid[], timestamptz[]);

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

commit;
