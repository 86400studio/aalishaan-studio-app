import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * 0010_payment_return_evidence — S1.7, after the independent review's round 5 (finding 1; docs/database-changes/
 * S1.7-0010-payment-return-evidence.md). Hermetic guards of the forward file and its down file, in the style of the
 * 0006–0009 guards: one new STABLE read, payment_return_verified(text), in the house style and the grants; its
 * predicate is the one row payment_return_state writes for a verified return, and its lookup is payment_return_state's
 * own; it writes, locks and changes nothing; the down file drops it and nothing more.
 *
 * What the function DOES against a real database — and what the checkout flow then answers over it — is
 * tests/integration/payments.test.ts → "0010 — …" (run on TEST after the owner-approved apply).
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8").replace(/\r\n/g, "\n");

const up = read("supabase/migrations/0010_payment_return_evidence.sql");
const down = read("supabase/rollbacks/0010_payment_return_evidence.down.sql");
const m9 = read("supabase/migrations/0009_payment_observations.sql");

/** The SQL without its comments, lower-cased. */
function statementsOnly(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase();
}
/** The statements without the `comment on … is '…';` texts, which describe the rule in words. */
const withoutComments = (sql: string) =>
  statementsOnly(sql).replace(/comment on [^;']*? is\s+'(?:[^']|'')*';/g, "");
/** The statements outside the function body (`as $fn$ … $fn$;`). */
const outsideBodies = (sql: string) =>
  withoutComments(sql).replace(/as \$fn\$[\s\S]*?\$fn\$;/g, "as $fn$ … $fn$;");
/** Whitespace folded to single spaces, for comparing a clause however it is wrapped. */
const folded = (text: string) => text.replace(/\s+/g, " ").trim();

const code = withoutComments(up);
const HEAD = "create or replace function public.payment_return_verified(";
const SIGNATURE = "public.payment_return_verified(text)";

/** A function's text as written, from its head to the close of its body. */
function functionText(sql: string, head: string): string {
  const start = sql.indexOf(head);
  expect(start, head).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("\n$fn$;\n", start);
  expect(end, head).toBeGreaterThan(start);
  return sql.slice(start, end);
}

const body = functionText(up, HEAD);
const bodyCode = folded(statementsOnly(body));
const return9 = functionText(
  m9,
  "create or replace function public.payment_return_state(",
);

/** Every file under a directory, recursively. */
function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

describe("supabase/migrations/0010_payment_return_evidence.sql — the house style", () => {
  it("creates exactly one function, a boolean read by the attempt's hash", () => {
    expect(
      [...code.matchAll(/create or replace function (public\.\w+)\s*\(/g)].map(
        (match) => match[1],
      ),
    ).toEqual(["public.payment_return_verified"]);
    expect(up).toContain(
      "create or replace function public.payment_return_verified(p_attempt_hash text)\nreturns boolean\nlanguage plpgsql\nstable\nset search_path = ''\nas $fn$",
    );
  });

  it("hardens it: plpgsql, STABLE, pinned empty search_path, never SECURITY DEFINER, EXECUTE for service_role only", () => {
    expect(code).not.toContain("security definer");
    expect(code.match(/language plpgsql/g)).toHaveLength(1);
    expect(code.match(/\bstable\b/g)).toHaveLength(1);
    expect(code.match(/set search_path = ''/g)).toHaveLength(1);
    expect(code).toContain(
      `revoke execute on function ${SIGNATURE} from public, anon, authenticated;`,
    );
    expect(code).toContain(
      `grant execute on function ${SIGNATURE} to service_role;`,
    );
    const grants = code.match(/grant [^;]+;/g) ?? [];
    expect(grants).toEqual([
      `grant execute on function ${SIGNATURE} to service_role;`,
    ]);
  });

  it("offers no generic SQL entry point and catches no error", () => {
    expect(code).not.toMatch(/\bexecute\s+format\b/);
    expect(code).not.toMatch(/\bexecute\s+'/);
    expect(code).not.toMatch(/\bexecute\s+\w+\s*;/);
    expect(code).not.toMatch(/\bexception\s+when\b/);
    expect(code).not.toMatch(/\bwhen\s+others\b/);
  });

  it("is a plain read: no insert, update, delete, lock or sequence inside it, and it raises only the shared invalid_request", () => {
    for (const verb of [
      /\binsert\b/,
      /\bupdate\b/,
      /\bdelete\b/,
      /\btruncate\b/,
      /\bfor update\b/,
      /\bfor share\b/,
      /\block table\b/,
      /\bnextval\b/,
      /\bperform\b/,
    ])
      expect(bodyCode, String(verb)).not.toMatch(verb);
    expect(bodyCode.match(/raise exception/g)).toHaveLength(1);
    expect(bodyCode).toContain(
      "raise exception 'payment: invalid_request' using errcode = 'zp001';",
    );
  });

  it("changes no table, column, index, policy, trigger or row outside the function body, and opens no transaction", () => {
    const statements = outsideBodies(up)
      .split(";")
      .map((s) => folded(s))
      .filter(Boolean);
    expect(statements).toEqual([
      "create or replace function public.payment_return_verified(p_attempt_hash text) returns boolean language plpgsql stable set search_path = '' as $fn$ … $fn$",
      `revoke execute on function ${SIGNATURE} from public, anon, authenticated`,
      `grant execute on function ${SIGNATURE} to service_role`,
    ]);
    const comments = up.match(/comment on [^;']*? is\s+'(?:[^']|'')*';/g) ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(`comment on function ${SIGNATURE} is`);
    expect(comments[0]).toContain("0010");
    expect(comments[0]).toContain(
      "EXECUTE for service_role only; pinned empty search_path; STABLE; not SECURITY DEFINER.",
    );
  });

  it("never reads the sales gate", () => {
    expect(code).not.toContain("business_rules");
  });
});

describe("payment_return_verified — the evidence is the verified return's own row, found as payment_return_state finds the order", () => {
  it("validates the hash exactly as payment_return_state does", () => {
    expect(bodyCode).toContain(
      "if coalesce(p_attempt_hash !~ '^[0-9a-f]{64}$', true) then",
    );
    expect(folded(statementsOnly(return9))).toContain(
      "if coalesce(p_attempt_hash !~ '^[0-9a-f]{64}$', true)",
    );
  });

  it("looks the order up through its checkout row, as payment_return_state does — no such attempt answers NULL", () => {
    expect(bodyCode).toContain(
      "from public.orders o join public.payment_attempts pa on pa.order_id = o.id and pa.provider_order_state is not null where o.checkout_attempt_hash = p_attempt_hash",
    );
    expect(folded(statementsOnly(return9))).toContain(
      "from public.orders o join public.payment_attempts pa on pa.order_id = o.id and pa.provider_order_state is not null where o.checkout_attempt_hash = p_attempt_hash",
    );
    // A scalar subquery over that lookup: one row (true or false) for an attempt, none — NULL — otherwise.
    expect(bodyCode).toMatch(/return \( select exists \(/);
  });

  it("matches only the row payment_return_state writes: the order, the action, actor system, reason checkout_signature, naming a payment row of this order", () => {
    expect(bodyCode).toContain(
      "select 1 from public.audit_log a where a.entity_type = 'order' and a.entity_id = o.id::text and a.action = 'payment.return.verified' and a.actor_type = 'system' and a.reason = 'checkout_signature' and exists ( select 1 from public.payment_attempts p where p.order_id = o.id and p.provider_order_state is null and p.provider = 'razorpay' and p.provider_payment_id = a.external_ref))",
    );
  });

  it("and that writer — payment_return_state as 0009 left it — still writes exactly that row, once per payment", () => {
    const writer = folded(statementsOnly(return9));
    expect(writer).toContain(
      "insert into public.audit_log (actor_type, action, entity_type, entity_id, previous, next, reason, external_ref) values ( 'system', 'payment.return.verified', 'order', v_order_id::text, null, jsonb_build_object('payment_status', v_order.payment_status, 'payment', jsonb_build_object('status', v_status)), 'checkout_signature', p_verified_payment_id);",
    );
    expect(writer.match(/'payment\.return\.verified'/g)).toHaveLength(2);
  });

  it("no application code names the action: the app can neither write that row nor read it but through the function", () => {
    for (const file of filesUnder(path.join(ROOT, "src")))
      expect(
        readFileSync(file, "utf8"),
        path.relative(ROOT, file),
      ).not.toContain("payment.return.verified");
  });
});

describe("supabase/rollbacks/0010_payment_return_evidence.down.sql — schema recovery only", () => {
  it("drops the one function and nothing more", () => {
    expect(
      folded(statementsOnly(down))
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean),
    ).toEqual(["drop function if exists public.payment_return_verified(text)"]);
  });

  it("says plainly what it drops and keeps, what the application then does, its place in the order, and the ledger repair", () => {
    const prose = down.replace(/\n-- ?/g, " ").toLowerCase();
    expect(prose).toContain("outside supabase/migrations/");
    expect(prose).toContain("schema, never data");
    expect(prose).toContain("deletes nothing");
    expect(prose).toContain("round 5, finding 1, reopens on reload only");
    expect(prose).toContain(
      "0009's down file never runs while 0010 is applied",
    );
    expect(prose).toContain("migration repair --status reverted 0010");
  });
});
