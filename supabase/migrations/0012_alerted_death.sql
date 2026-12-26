-- 0012_alerted_death — S1.8, after the independent review's early round (finding 5): that the owner was told is noted
-- for the death that was told, not for the row (docs/database-changes/S1.8-0012-alerted-death.md;
-- docs/TECH-ARCHITECTURE.md §4, row 0012).
--
-- Why a second S1.8 migration: 0011 is applied on TEST and is never edited. Its work_mark_alerted(uuid[]) knows a dead
-- row by its id alone. A row that was put back and died again between a run's look at the list (work_unalerted) and its
-- mark was marked for the old death, and nobody was told of the new one.
--
-- What changes (one function's signature and body — no table, column, index, policy or row):
--   * work_mark_alerted(uuid[]) is replaced by work_mark_alerted(uuid[], timestamptz[]): each row with its time of
--     death, exactly as work_unalerted answered it. A row is marked only while that death is still its last change.
--     updated_at names the death: 0002's trigger writes the start of the transaction that buried the row, and nothing
--     changes a dead row while it is on the list (0011).
--
-- House style of 0004–0011: plpgsql, pinned empty search_path, never SECURITY DEFINER, EXECUTE revoked from public /
-- anon / authenticated and granted to service_role only; the refusal is a fixed message under class ZW; no EXCEPTION
-- block; no BEGIN/COMMIT (the CLI applies the file as one unit).
--
-- Change class: reversible. The only caller is the worker's adapter (src/lib/server/jobs/store.ts), changed with this
-- file; the database goes first. Applied to TEST by the owner-authorised trusted process and to PROD by the human
-- owner only, after 0011. The paired schema-recovery artifact is supabase/rollbacks/0012_alerted_death.down.sql.

drop function public.work_mark_alerted(uuid[]);

create or replace function public.work_mark_alerted(p_ids uuid[], p_died_at timestamptz[])
returns integer
language plpgsql
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  if coalesce(cardinality(p_ids) not between 1 and 200, true)
     or cardinality(p_died_at) is distinct from cardinality(p_ids) then
    raise exception 'work: invalid_request' using errcode = 'ZW001';
  end if;
  -- One statement: a row that somebody else is changing is waited for, then judged again as it is by then.
  update public.pending_work w
     set alerted_at = clock_timestamp()
    from unnest(p_ids, p_died_at) as told (id, died_at)
   where w.id = told.id and w.updated_at = told.died_at and w.status = 'dead' and w.alerted_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$fn$;

comment on function public.work_mark_alerted(uuid[], timestamptz[]) is
  'S1.8 (0012): records that the owner has been told of the given deaths — each row''s id with its time of death exactly as work_unalerted answered it; called only after the alert has left. A row that is not dead any more, has died again since, or was marked before, is left as it is: a later death stays on the list. Answers how many were marked. EXECUTE for service_role only; pinned empty search_path; not SECURITY DEFINER.';

revoke execute on function public.work_mark_alerted(uuid[], timestamptz[]) from public, anon, authenticated;
grant execute on function public.work_mark_alerted(uuid[], timestamptz[]) to service_role;
