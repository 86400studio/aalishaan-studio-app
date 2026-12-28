import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { WORK_REFUSALS, createWorkStore } from "@/lib/server/jobs/store";

vi.mock("server-only", () => ({}));

/**
 * 0011_messages — S1.8 (docs/database-changes/S1.8-0011-messages.md). Hermetic guards of the forward file and its down
 * file, in the style of the 0005–0010 guards: the house style, the grants, and that the down file takes away exactly
 * what the forward file made — after it has made sure that no email can be sent twice for it. What the functions DO is
 * proven on a real database: tests/integration/worker.test.ts, messages.test.ts, receipts.test.ts and
 * order-expiry.test.ts (on TEST, after the owner-approved apply); what the down file does, by the rehearsal in the
 * change record. 0012_alerted_death, which replaces one function of 0011, is guarded at the end.
 */

const read = (relative: string) =>
  readFileSync(path.join(process.cwd(), relative), "utf8").replace(
    /\r\n/g,
    "\n",
  );
const code = (sql: string) =>
  sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .replace(/comment on [^;']*? is\s+'(?:[^']|'')*';/gi, "")
    .toLowerCase();
const UP_0011 = read("supabase/migrations/0011_messages.sql");
const up = code(UP_0011);
const down = code(read("supabase/rollbacks/0011_messages.down.sql"));

const FUNCTIONS = [
  ...up.matchAll(/create or replace function public\.([a-z_]+)\(/g),
].map(([, name]) => name);

describe("0011_messages", () => {
  it("makes these functions and tables, and no other", () => {
    expect([...FUNCTIONS].sort()).toEqual([
      "expiry_enqueue_due",
      "guard_message",
      "message_begin_send",
      "message_finish_send",
      "message_prepare_confirmation",
      "order_expire",
      "order_receipt_view",
      "queue_receipt",
      "receipt_facts",
      "receipt_finish",
      "receipt_prepare",
      "work_claim",
      "work_held",
      "work_is_paused",
      "work_mark_alerted",
      "work_requeue",
      "work_set_pause",
      "work_settle",
      "work_unalerted",
    ]);
    expect(
      [...up.matchAll(/create table public\.([a-z_]+)/g)].map(([, t]) => t),
    ).toEqual(["work_pauses", "messages", "receipt_documents"]);
  });

  it("every function has an empty search_path and is the service role's alone", () => {
    expect(up.match(/set search_path = ''/g)).toHaveLength(FUNCTIONS.length);
    expect(up).not.toContain("security definer");
    for (const name of FUNCTIONS) {
      expect(up, name).toMatch(
        new RegExp(
          `revoke execute on function public\\.${name}\\([^)]*\\) from public, anon, authenticated;`,
        ),
      );
      expect(up, name).toMatch(
        new RegExp(
          `grant execute on function public\\.${name}\\([^)]*\\) to service_role;`,
        ),
      );
    }
    expect(up).not.toMatch(/ to (anon|authenticated|public)\b/);
  });

  it("every table is locked down, and nothing may be deleted by the app", () => {
    for (const table of ["work_pauses", "messages", "receipt_documents"]) {
      expect(up).toMatch(new RegExp(`lock_down_table\\('public\\.${table}'`));
      expect(up).toContain(
        `revoke all privileges on table public.${table} from service_role;`,
      );
    }
    expect(up).not.toMatch(/grant [^;]*\b(delete|truncate)\b/);
    expect(up).not.toMatch(
      /\bdelete from public\.(messages|receipt_documents|orders)\b/,
    );
    // The receipt metadata can only be added to.
    expect(up).toContain(
      "grant select, insert on table public.receipt_documents to service_role;",
    );
  });

  it("the bucket is private, also when one of its name is already there, and no storage policy opens it", () => {
    const inserts = [...up.matchAll(/insert into storage\.buckets[^;]*;/g)].map(
      ([statement]) => statement.replace(/\s+/g, " "),
    );
    expect(inserts).toEqual([
      "insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) " +
        "values ('receipts', 'receipts', false, 1048576, array['application/pdf']) " +
        "on conflict (id) do update set public = excluded.public, " +
        "file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;",
    ]);
    expect(up).not.toMatch(
      /create policy|update storage\.|alter table storage\./,
    );
  });

  it("opens no transaction, hides no error, and refuses with the codes the app knows", () => {
    expect(up).not.toMatch(/^\s*(begin|commit|rollback)\s*;/m);
    expect(up).not.toMatch(/\bexception\s+when\b/);
    const raised = new Set(
      [...up.matchAll(/errcode = '(zw\d{3})'/g)].map(([, c]) =>
        c.toUpperCase(),
      ),
    );
    expect([...raised].sort()).toEqual(Object.keys(WORK_REFUSALS).sort());
  });

  it("never confirms, refunds or captures: the only payment status it writes is “expired” (D-20, D-68)", () => {
    const written = [
      ...up.matchAll(/set\s+payment_status\s*=\s*'([a-z_]+)'/g),
    ].map(([, status]) => status);
    expect(written).toEqual(["expired"]);
  });

  it("the down file takes away exactly what this one made", () => {
    for (const name of FUNCTIONS)
      expect(down, name).toMatch(
        new RegExp(`drop function if exists public\\.${name}\\(`),
      );
    expect(down.match(/drop function /g)).toHaveLength(FUNCTIONS.length);
    expect(
      [...down.matchAll(/drop table if exists public\.([a-z_]+)/g)]
        .map(([, t]) => t)
        .sort(),
    ).toEqual(["messages", "receipt_documents", "work_pauses"]);
    expect(down).not.toMatch(/cascade|storage\./);
  });

  it("nor does it leave anything on the tables that were there before", () => {
    const own = ["work_pauses", "messages", "receipt_documents"];
    const names = (sql: string, pattern: RegExp) =>
      [...sql.matchAll(pattern)].map(([, name]) => name).sort();
    /** What the forward file does to one table that is not its own: "alter table …;" and nothing else. */
    const altered = [
      ...up.matchAll(/alter table public\.([a-z_]+)([^;]*);/g),
    ].filter(([, table]) => !own.includes(table));
    const added = altered.map(([, , change]) => change).join("\n");
    const columns = names(added, /add column ([a-z_]+)/g);
    const constraints = names(added, /add constraint ([a-z_]+)/g);
    expect(columns).toEqual([
      "alerted_at",
      "lease_expires_at",
      "lease_id",
      "lease_id",
    ]);
    expect(constraints).toHaveLength(2);
    expect(names(down, /drop column if exists ([a-z_]+)/g)).toEqual(columns);
    expect(names(down, /drop constraint if exists ([a-z_]+)/g)).toEqual(
      constraints,
    );
    /** Indexes and triggers go with their table, unless the table stays. */
    const onOthers = (what: RegExp) =>
      [...up.matchAll(what)]
        .filter(([, , table]) => !own.includes(table))
        .map(([, name]) => name)
        .sort();
    const indexes = onOthers(
      /create (?:unique )?index ([a-z_]+)\s+on public\.([a-z_]+)/g,
    );
    expect(indexes.length).toBeGreaterThan(0);
    expect(names(down, /drop index if exists public\.([a-z_]+)/g)).toEqual(
      indexes,
    );
    const triggers = onOthers(
      /create trigger ([a-z_]+)\s[^;]*?on public\.([a-z_]+)/g,
    );
    expect(triggers).toHaveLength(1);
    expect(
      names(down, /drop trigger if exists ([a-z_]+) on public\./g),
    ).toEqual(triggers);
  });

  it("the down file is one transaction: whoever runs it, all of it happens or none", () => {
    expect(down.trim()).toMatch(/^begin;[^]*\ncommit;$/);
    expect(down.match(/^\s*(begin|commit|rollback)\s*;/gm)).toHaveLength(2);
    expect(down).not.toMatch(/\bexception\s+when\b/);
  });

  it("it takes hold of every table it changes first, and waits for none", () => {
    const [statement, listed] =
      /^begin;\s*lock table ([^;]*?) in access exclusive mode nowait;/.exec(
        down.trim(),
      ) ?? [];
    expect(statement).toBeDefined();
    const locked = listed
      .split(",")
      .map((t) => t.trim().replace("public.", ""));
    const tableOf = (index: string) =>
      new RegExp(`index ${index}\\s+on public\\.([a-z_]+)`).exec(up)?.[1];
    const changed = [
      ...[
        ...down.matchAll(
          /(?:alter|drop) table (?:if exists )?public\.([a-z_]+)/g,
        ),
      ],
      ...[
        ...down.matchAll(
          /drop trigger if exists [a-z_]+ on public\.([a-z_]+)/g,
        ),
      ],
      ...[...down.matchAll(/(?<!grant )update public\.([a-z_]+)/g)],
    ].map(([, table]) => table);
    for (const [, index] of down.matchAll(
      /drop index if exists public\.([a-z_]+)/g,
    ))
      changed.push(tableOf(index) ?? index);
    // A dropped table's foreign key is a trigger on the table it points to.
    for (const [, table] of up.matchAll(/references public\.([a-z_]+)/g))
      changed.push(table);
    expect(locked.sort()).toEqual([...new Set(changed)].sort());
  });

  it("it stops while work could be going on, ends what is in doubt, and keeps both logs — before it drops anything", () => {
    const steps = [
      "lock table ",
      "begin\n  if to_regprocedure('public.work_mark_alerted(uuid[], timestamptz[])') is not null then\n    raise exception",
      "end if;\n  if not exists (select 1 from public.work_pauses p where p.scope = 'all' and p.paused) then\n    raise exception",
      "if exists (select 1 from public.pending_work w where w.lease_expires_at > clock_timestamp()) then\n    raise exception",
      "where w.lease_id is not null loop",
      "public.work_settle(v_lost.id, v_lost.lease_id, 'retry', 'lease_expired', null)",
      "join public.messages m on m.operation_key = w.dedupe_key\n     where m.status = 'unknown' and w.status <> 'done'),",
      "set status = 'dead', last_error = 'send_in_doubt'",
      "from doubt d\n     where w.id = d.id)",
      "insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason, external_ref)",
      "'send_in_doubt',\n         d.provider || ':' || d.provider_key\n    from doubt d;\nend;",
      "create table public.messages_0011 as table public.messages;",
      "create table public.receipt_documents_0011 as table public.receipt_documents;",
      "drop ",
    ].map((text) => down.indexOf(text));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  it("its two copies are nobody's but the owner's", () => {
    const made = [...down.matchAll(/create table ([a-z0-9_.]+)/g)].map(
      ([, table]) => table,
    );
    expect(made).toEqual([
      "public.messages_0011",
      "public.receipt_documents_0011",
    ]);
    for (const table of made)
      expect(down).toContain(`select public.lock_down_table('${table}');`);
    expect(down).toContain(
      `revoke all privileges on table ${made.join(", ")} from service_role;`,
    );
    expect(down).not.toMatch(/\bgrant\b/);
  });
});

describe("0012_alerted_death", () => {
  const NEW = "public.work_mark_alerted(uuid[], timestamptz[])";
  const OLD = "public.work_mark_alerted(uuid[])";
  const forward = code(read("supabase/migrations/0012_alerted_death.sql"));
  const BACK = read("supabase/rollbacks/0012_alerted_death.down.sql");
  const back = code(BACK);
  /** The statements of a file, its functions' bodies left out. */
  const statements = (sql: string) =>
    sql
      .replace(/as \$fn\$[^]*?\$fn\$;/g, ";")
      .split(";")
      .map((statement) => statement.trim().replace(/\s+/g, " "))
      .filter(Boolean);

  it("replaces one function and touches nothing else", () => {
    expect(statements(forward)).toEqual([
      `drop function ${OLD}`,
      "create or replace function public.work_mark_alerted(p_ids uuid[], p_died_at timestamptz[]) returns integer language plpgsql set search_path = ''",
      `revoke execute on function ${NEW} from public, anon, authenticated`,
      `grant execute on function ${NEW} to service_role`,
    ]);
    expect(forward).not.toMatch(/security definer|\bexception\s+when\b/);
    expect(forward.match(/errcode = '[^']+'/g)).toEqual(["errcode = 'zw001'"]);
    // Refused: no list, an empty one, more than 200 entries, or two lists of different length.
    expect(forward).toContain(
      "  if coalesce(cardinality(p_ids) not between 1 and 200, true)\n     or cardinality(p_died_at) is distinct from cardinality(p_ids) then\n    raise exception",
    );
  });

  it("marks a row only while the death that was told is still its last change", () => {
    expect(forward.match(/\bupdate\b/g)).toHaveLength(1);
    expect(forward).toMatch(
      /from unnest\(p_ids, p_died_at\) as told \(id, died_at\)\s+where w\.id = told\.id and w\.updated_at = told\.died_at and w\.status = 'dead' and w\.alerted_at is null;/,
    );
  });

  it("the app names its arguments", async () => {
    const calls: Record<string, unknown>[] = [];
    await createWorkStore(async (_name, args) => {
      calls.push(args);
      return { data: 0, error: null };
    }).markAlerted([]);
    const [, listed] =
      /function public\.work_mark_alerted\(([^)]*)\)/.exec(
        forward.slice(forward.indexOf("create or replace")),
      ) ?? [];
    expect(calls.map((args) => Object.keys(args))).toEqual([
      listed.split(", ").map((argument) => argument.split(" ")[0]),
    ]);
  });

  it("the down file puts 0011's function back word for word, in one transaction", () => {
    const start = UP_0011.indexOf(
      "create or replace function public.work_mark_alerted(",
    );
    const last = `grant execute on function ${OLD} to service_role;\n`;
    const original = UP_0011.slice(start, UP_0011.indexOf(last) + last.length);
    expect(original).toContain("where id = any (p_ids)");
    expect(BACK.slice(BACK.indexOf("\nbegin;"))).toBe(
      `\nbegin;\n\ndrop function ${NEW};\n\n${original}\ncommit;\n`,
    );
    expect(statements(back)).toHaveLength(6);
  });
});
