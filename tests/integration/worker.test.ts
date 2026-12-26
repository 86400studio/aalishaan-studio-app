import { randomBytes, randomUUID } from "node:crypto";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { readStaffFixtures } from "../../scripts/testing/lib/staff.mjs";
import { resolveTestTarget } from "../../scripts/testing/lib/supabase-target.mjs";

import type { DeadLetter, WorkTask } from "@/lib/schemas/messages";
import type { RpcCall } from "@/lib/server/checkout/store";
import { createWorkStore, type WorkStore } from "@/lib/server/jobs/store";
import { runWorker } from "@/lib/server/jobs/worker";

/**
 * The queue on the real TEST database — S1.8 (0011_messages `work_*` and 0012_alerted_death; docs/database-changes/
 * S1.8-0011-messages.md, S1.8-0012-alerted-death.md).
 * Every task here has a kind of this run's own (`it_<run id>_…`): no deployed worker knows it, and this file claims no
 * other kind and marks no other dead letter as told, so nobody's real work is touched. Only the kinds of this run are
 * paused, never `all`.
 *
 * Retained, synthetic: the tasks, their history, their pause rows and the audit rows. None is left queued or dead. The
 * support fixture signs in once and out again.
 */

const NO_SESSION = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
};
const target = resolveTestTarget(process.env);
if (!target.ok) throw new Error(target.reasons.join("; "));
const { url, secretKey, publishableKey } = target.target;
const privileged = createClient(url, secretKey, NO_SESSION);
const rpc: RpcCall = async (name, args) => {
  const { data, error } = await privileged.rpc(name, args);
  return { data, error: error ? { code: error.code } : null };
};
const work = createWorkStore(rpc);
const runId = randomBytes(6).toString("hex");
const kindOf = (name: string) => `it_${runId}_${name}`;

const probe = await privileged.rpc("work_is_paused", { p_kind: "it_probe" });
if (probe.error)
  throw new Error(
    `0011_messages is not applied on TEST (work_is_paused: ${probe.error.code}) — apply it first (docs/database-changes/S1.8-0011-messages.md)`,
  );
if (probe.data !== false)
  throw new Error(
    "all pending work is paused on TEST — resume it before the suite (docs/database-changes/S1.8-0011-messages.md)",
  );
// 0012's function refuses two empty lists itself (ZW001); without 0012 PostgREST finds no such signature.
const probe12 = await privileged.rpc("work_mark_alerted", {
  p_ids: [],
  p_died_at: [],
});
if (probe12.error?.code !== "ZW001")
  throw new Error(
    `0012_alerted_death is not applied on TEST (work_mark_alerted: ${probe12.error?.code ?? "no refusal"}) — apply it first (docs/database-changes/S1.8-0012-alerted-death.md)`,
  );

async function add(kind: string, maxAttempts = 5): Promise<string> {
  const { data, error } = await privileged
    .from("pending_work")
    .insert({
      kind,
      entity_type: "order",
      entity_id: randomUUID(),
      dedupe_key: `${kind}:${randomUUID()}`,
      payload: { v: 1 },
      max_attempts: maxAttempts,
    })
    .select("id")
    .single();
  if (error) throw new Error(`pending_work: ${error.code}`);
  return data.id as string;
}
const row = async (id: string) => {
  const { data, error } = await privileged
    .from("pending_work")
    .select("status,attempts,last_error,lease_id,alerted_at")
    .eq("id", id)
    .single();
  if (error) throw new Error(error.code);
  return data;
};
const history = async (id: string) => {
  const { data, error } = await privileged
    .from("work_history")
    .select("attempt,outcome,detail")
    .eq("pending_work_id", id)
    .order("created_at");
  if (error) throw new Error(error.code);
  return data;
};
async function claim(kind: string): Promise<WorkTask | null> {
  const claimed = await work.claim(`it:${runId}`, [kind], 120);
  if (!claimed.ok) throw new Error(claimed.refusal);
  return claimed.value.task;
}
/** The lease as it is once its worker has been gone for long enough. */
const runOut = async (id: string) => {
  const { error } = await privileged
    .from("pending_work")
    .update({
      lease_expires_at: new Date(Date.now() - 3_600_000).toISOString(),
    })
    .eq("id", id);
  expect(error).toBeNull();
};
/** Due on any clock: the database's own decides, never this machine's. */
const dueNow = async (id: string) => {
  const { error } = await privileged
    .from("pending_work")
    .update({ run_after: "2026-01-01T00:00:00.000Z" })
    .eq("id", id);
  expect(error).toBeNull();
};

afterAll(async () => {
  const { error } = await privileged
    .from("pending_work")
    .update({
      status: "done",
      lease_id: null,
      lease_expires_at: null,
      alerted_at: null,
    })
    .like("kind", `it\\_${runId}\\_%`)
    .neq("status", "done");
  expect(error).toBeNull();
});

describe("claims", () => {
  it("concurrent workers never take the same task", async () => {
    const kind = kindOf("race");
    const ids = await Promise.all(Array.from({ length: 4 }, () => add(kind)));
    const taken = (
      await Promise.all(Array.from({ length: 8 }, () => claim(kind)))
    ).flatMap((task) => (task ? [task.id] : []));
    // A contender may find every row locked and go away with none: the rest is there for the next one.
    for (let next = await claim(kind); next; next = await claim(kind))
      taken.push(next.id);
    expect([...taken].sort()).toEqual([...ids].sort());
  });

  it("a claim that ran out is accounted for once, and the worker that held it can settle nothing", async () => {
    const kind = kindOf("crash");
    const id = await add(kind, 2);
    const gone = await claim(kind);
    if (gone === null) throw new Error("not claimed");
    expect(await claim(kind)).toBeNull();
    await runOut(id);
    await Promise.all(Array.from({ length: 4 }, () => claim(kind)));
    expect(await history(id)).toEqual([
      { attempt: 1, outcome: "retry", detail: "lease_expired" },
    ]);
    expect(await work.settle(gone, "succeeded", "done")).toEqual({
      ok: false,
      refusal: "lease_lost",
    });
    await dueNow(id);
    const second = await claim(kind);
    expect(second).toMatchObject({ id, attempt: 2 });
    expect(second?.lease).not.toBe(gone.lease);
    await runOut(id);
    const last = await work.claim(`it:${runId}`, [kind], 120);
    expect(last).toMatchObject({
      ok: true,
      value: { task: null, expired_leases: 1, dead_leases: 1 },
    });
    expect((await row(id)).status).toBe("dead");
  });

  it("a paused kind waits and spends nothing; resumed, it is attempt 1", async () => {
    const kind = kindOf("pause");
    const id = await add(kind);
    const pause = (paused: boolean) =>
      privileged.rpc("work_set_pause", {
        p_scope: kind,
        p_paused: paused,
        p_reason: "integration test",
      });
    expect((await pause(true)).error).toBeNull();
    expect(await claim(kind)).toBeNull();
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect((await pause(false)).error).toBeNull();
    expect(await claim(kind)).toMatchObject({ id, attempt: 1 });
  });

  it("a person puts a dead task back with a reason; denied: a task that is not dead", async () => {
    const kind = kindOf("requeue");
    const id = await add(kind, 1);
    const requeue = () =>
      privileged.rpc("work_requeue", {
        p_work: id,
        p_reason: "integration test",
      });
    expect((await requeue()).error?.code).toBe("ZW012");
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    const task = await claim(kind);
    if (task === null) throw new Error("not claimed");
    expect(await work.settle(task, "retry", "still_failing")).toMatchObject({
      ok: true,
      value: { outcome: "dead" },
    });
    expect((await requeue()).error).toBeNull();
    expect(await claim(kind)).toMatchObject({ id, attempt: 1 });
    const audit = await privileged
      .from("audit_log")
      .select("reason")
      .match({ action: "work.requeued", entity_id: id });
    expect(audit.data).toEqual([{ reason: "integration test" }]);
  });
});

/**
 * The real store, looking at the dead letters of these kinds only: TEST may hold others nobody has been told of, and
 * they are not this test's to mark.
 */
const onlyOf = (kinds: readonly string[]): WorkStore => ({
  ...work,
  unalerted: async (limit) => {
    const found = await work.unalerted(limit);
    return found.ok
      ? { ok: true, value: found.value.filter((d) => kinds.includes(d.kind)) }
      : found;
  },
});

describe("a run over the real queue", () => {
  it("does what is due, puts a failure off, buries what can never succeed, and tells the owner of that alone — once", async () => {
    const [good, bad, never] = [kindOf("good"), kindOf("bad"), kindOf("never")];
    const [a, b, c] = [await add(good), await add(bad), await add(never, 1)];
    const alarm = vi.fn<(dead: readonly DeadLetter[]) => Promise<boolean>>(
      async () => false,
    );
    const run = () =>
      runWorker({
        store: onlyOf([good, bad, never]),
        handlers: {
          [good]: (task) => work.settle(task, "succeeded", "done"),
          [bad]: async () => {
            throw new Error("not kept");
          },
          [never]: (task) => work.settle(task, "retry", "still_failing"),
        },
        worker: `it:${runId}`,
        now: () => performance.now(),
        report: () => {},
        alarm,
      });
    const result = await run();
    expect(result).toMatchObject({
      ok: true,
      summary: { claimed: 3, succeeded: 1, retried: 1, dead: 1 },
    });
    expect((await row(a)).status).toBe("done");
    expect(await row(b)).toMatchObject({
      status: "queued",
      attempts: 1,
      last_error: "unexpected_error",
    });
    // The first alert did not leave, so the next run tells again; once it has left, nobody is told twice.
    const letter = {
      id: c,
      kind: never,
      code: "still_failing",
      died_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d$/),
    };
    expect(alarm.mock.calls).toEqual([[[letter]]]);
    expect(await row(c)).toMatchObject({ status: "dead", alerted_at: null });
    alarm.mockResolvedValue(true);
    await run();
    expect(alarm.mock.calls.at(-1)).toEqual([[letter]]);
    expect((await row(c)).alerted_at).not.toBeNull();
    await run();
    expect(alarm).toHaveBeenCalledTimes(2);
    // Put back, it is news again should it die once more.
    const { error } = await privileged.rpc("work_requeue", {
      p_work: c,
      p_reason: "integration test",
    });
    expect(error).toBeNull();
    expect((await row(c)).alerted_at).toBeNull();
    const audit = await privileged
      .from("audit_log")
      .select("reason")
      .match({ action: "work.dead", entity_id: c });
    expect(audit.data).toEqual([{ reason: "still_failing" }]);
  });

  it("a mark that comes late never hides a new death", async () => {
    const kind = kindOf("again");
    const id = await add(kind, 1);
    const store = onlyOf([kind]);
    const die = async () => {
      const task = await claim(kind);
      if (task === null) throw new Error("not claimed");
      expect(await work.settle(task, "retry", "still_failing")).toMatchObject({
        ok: true,
        value: { outcome: "dead" },
      });
    };
    const listed = async () => {
      const found = await store.unalerted(100);
      if (!found.ok) throw new Error(found.refusal);
      return found.value;
    };
    await die();
    // One run has read the list and is telling the owner; meanwhile a person puts the work back.
    const told = await listed();
    expect(told.map((letter) => letter.id)).toEqual([id]);
    const { error } = await privileged.rpc("work_requeue", {
      p_work: id,
      p_reason: "integration test",
    });
    expect(error).toBeNull();
    expect(await work.markAlerted(told)).toEqual({ ok: true, value: 0 });
    // It dies once more before that run marks: the mark is the old death's.
    await die();
    expect(await work.markAlerted(told)).toEqual({ ok: true, value: 0 });
    expect(await row(id)).toMatchObject({ status: "dead", alerted_at: null });
    const again = await listed();
    expect(again).toEqual([{ ...told[0], died_at: expect.any(String) }]);
    expect(again[0].died_at).not.toBe(told[0].died_at);
    expect(await work.markAlerted(again)).toEqual({ ok: true, value: 1 });
    expect(await listed()).toEqual([]);
  });
});

/** Every function of 0011 and 0012 that can be called, with arguments that would change nothing even if it ran. */
const CLAIM = { p_work: randomUUID(), p_lease: randomUUID() };
const HASH = "0".repeat(64);
const CALLS: [name: string, args: Record<string, unknown>][] = [
  ["work_is_paused", { p_kind: "probe" }],
  // A reason this short is refused before anything is read or written.
  ["work_set_pause", { p_scope: "all", p_paused: true, p_reason: "no" }],
  ["work_settle", { ...CLAIM, p_outcome: "dead", p_code: "denied" }],
  ["work_claim", { p_worker: "x", p_kinds: ["probe"], p_lease_seconds: 60 }],
  ["work_requeue", { p_work: CLAIM.p_work, p_reason: "no" }],
  ["work_unalerted", { p_limit: 1 }],
  [
    "work_mark_alerted",
    { p_ids: [CLAIM.p_work], p_died_at: ["2026-01-01T00:00:00+00:00"] },
  ],
  ["work_held", { ...CLAIM, p_kind: "probe" }],
  ["message_prepare_confirmation", { ...CLAIM, p_terms: {} }],
  ["message_begin_send", { ...CLAIM, p_request_sha256: HASH }],
  ["message_finish_send", { ...CLAIM, p_result: "unknown", p_code: "denied" }],
  ["receipt_facts", { p_order: CLAIM.p_work }],
  ["receipt_prepare", CLAIM],
  [
    "receipt_finish",
    { ...CLAIM, p_template_version: 1, p_sha256: HASH, p_byte_size: 1 },
  ],
  ["order_receipt_view", { p_token_hash: HASH }],
  ["expiry_enqueue_due", { p_limit: 1 }],
  ["order_expire", { ...CLAIM, p_provider_clear: false }],
];

/**
 * The refusal is the FUNCTION's own grant: Postgres names the function. A table's denial carries the same code, so the
 * code alone would also pass with EXECUTE still granted — the tables refuse both roles too.
 */
async function denied(client: SupabaseClient, name: string, status: number[]) {
  const args = CALLS.find(([listed]) => listed === name)?.[1];
  const result = await client.rpc(name, args);
  expect(result.error?.code, name).toBe("42501");
  expect(result.error?.message ?? "", name).toContain(
    `permission denied for function ${name}`,
  );
  expect(status, name).toContain(result.status);
  expect(result.data, name).toBeNull();
}

describe("denied: the publishable key runs none of the functions", () => {
  const anon = createClient(url, publishableKey, NO_SESSION);
  it.each(CALLS)("%s", (name) => denied(anon, name, [401, 403]));
});

describe("denied: a signed-in staff member (role authenticated) runs none of them either", () => {
  let session: SupabaseClient;
  beforeAll(async () => {
    const fixtures = readStaffFixtures(process.env);
    if (!fixtures.ok)
      throw new Error(
        `the TEST staff fixtures are not configured: ${fixtures.reasons.join("; ")} — run pnpm db:test:staff-users --apply`,
      );
    const support = fixtures.fixtures.find(({ role }) => role === "support");
    if (!support) throw new Error("no support fixture");
    session = createClient(url, publishableKey, NO_SESSION);
    const { error } = await session.auth.signInWithPassword({
      email: support.email,
      password: support.password,
    });
    if (error)
      throw new Error(
        `the support fixture could not sign in (${error.code ?? error.status}) — run pnpm db:test:staff-users --apply`,
      );
  });
  afterAll(async () => {
    await session?.auth.signOut({ scope: "local" });
  });
  it.each(CALLS)("%s", (name) => denied(session, name, [403]));
});
