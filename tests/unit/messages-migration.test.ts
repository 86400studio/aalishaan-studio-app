import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { WORK_REFUSALS } from "@/lib/server/jobs/store";

vi.mock("server-only", () => ({}));

/**
 * 0011_messages — S1.8 (docs/database-changes/S1.8-0011-messages.md). Hermetic guards of the forward file and its down
 * file, in the style of the 0005–0010 guards: the house style, the grants, and that the down file takes away exactly
 * what the forward file made. What the functions DO is proven on a real database: tests/integration/worker.test.ts,
 * messages.test.ts, receipts.test.ts and order-expiry.test.ts (on TEST, after the owner-approved apply).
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
const up = code(read("supabase/migrations/0011_messages.sql"));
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
});
