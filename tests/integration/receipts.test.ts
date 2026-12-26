import { createHash, randomBytes, randomUUID } from "node:crypto";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildSeedPlan } from "../../scripts/testing/lib/catalogue.mjs";
import { readStaffFixtures } from "../../scripts/testing/lib/staff.mjs";
import { resolveTestTarget } from "../../scripts/testing/lib/supabase-target.mjs";

import type { WorkTask } from "@/lib/schemas/messages";
import { createCheckoutStore, type RpcCall } from "@/lib/server/checkout/store";
import {
  deriveConfirmationToken,
  issueConfirmationToken,
} from "@/lib/server/checkout/tokens";
import { createWorkStore } from "@/lib/server/jobs/store";
import { runReceipt } from "@/lib/server/jobs/tasks";
import { createPaymentStore } from "@/lib/server/payments/store";
import { renderReceiptPdf } from "@/lib/server/receipts/pdf";
import { downloadReceipt, readOrderReceipt } from "@/lib/server/receipts/read";
import {
  keepReceipt,
  readReceipt,
  receiptFilesIn,
  receiptPath,
  RECEIPTS_BUCKET,
} from "@/lib/server/receipts/storage";

/**
 * The private receipt on the real TEST project — S1.8 (0011_messages; docs/database-changes/S1.8-0011-messages.md): the
 * task renders, stores and records one file; the order's link alone gives it; neither the publishable key nor a
 * signed-in staff member can read, list, write or sign it; a file already there is recorded only when it is the order's
 * own receipt, and never replaced.
 *
 * No worker may run on TEST meanwhile: it would take this file's tasks from under it. Before `pnpm test` the Preview's
 * schedule is off and nobody triggers a worker (docs/HANDOFF.md "The pending-work worker").
 *
 * Retained, synthetic and marked with the run id: the orders with their payments, their tasks, their receipt rows and
 * one small PDF each in the private bucket `receipts`. One file is removed again: the wrong one this file itself put at
 * an order's path. The kind is paused for one moment, then resumed; the support fixture signs in once and out again.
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
const privileged = createClient(
  target.target.url,
  target.target.secretKey,
  NO_SESSION,
);
const rpc: RpcCall = async (name, args) => {
  const { data, error } = await privileged.rpc(name, args);
  return { data, error: error ? { code: error.code } : null };
};
const checkout = createCheckoutStore(rpc);
const payments = createPaymentStore(rpc);
const work = createWorkStore(rpc);

const probe = await privileged.rpc("work_is_paused", {
  p_kind: "receipt_pdf",
});
if (probe.error)
  throw new Error(
    `0011_messages is not applied on TEST (work_is_paused: ${probe.error.code}) — apply it first (docs/database-changes/S1.8-0011-messages.md)`,
  );
if (probe.data !== false)
  throw new Error(
    "this kind of work is paused on TEST — resume it before the suite (docs/database-changes/S1.8-0011-messages.md)",
  );
const rule = await privileged
  .from("business_rules")
  .select("sales_open,synthetic,shipping_paise")
  .lte("effective_from", new Date().toISOString())
  .order("effective_from", { ascending: false })
  .order("version", { ascending: false })
  .limit(1)
  .single();
if (rule.error) throw new Error(`no business rule (${rule.error.code})`);
/** Orders are made by the checkout's own functions, which need TEST's rule open and synthetic. */
const open = describe.skipIf(!(rule.data.sales_open && rule.data.synthetic));

const runId = randomBytes(6).toString("hex");
const hex = () => randomBytes(32).toString("hex");
const TOKEN_SECRET = "T".repeat(43);
const variant = buildSeedPlan().variants.find((v) =>
  v.variant_code.endsWith(":antique-gold"),
);
if (!variant) throw new Error("no seeded variant");
const TOTAL =
  BigInt(variant.price_paise) + BigInt(rule.data.shipping_paise ?? 0);

const orders: string[] = [];
let sequence = 0;
/** A pending order through 0004's own functions, linked to a made-up provider order. */
async function place(deadline?: Date) {
  sequence += 1;
  const issued = issueConfirmationToken(TOKEN_SECRET);
  const hash = hex();
  const created = await checkout.createPendingOrder({
    attemptHash: hash,
    payloadMac: hex(),
    tokenHash: issued.hash,
    tokenSalt: issued.salt,
    expectedTotalPaise: TOTAL,
    fields: {
      name: `Worker Test ${runId}`,
      email: `worker-${runId}-${sequence}@example.test`,
      phone: "9000000000",
      pincode: "400001",
      line1: `${sequence} Worker Lane`,
      line2: null,
      city: "Mumbai",
      state: "Maharashtra",
    },
    items: [{ variant_code: variant!.variant_code, quantity: 1 }],
  });
  if (!created.ok) throw new Error(`create refused: ${created.refusal}`);
  const paId = created.value.paymentAttemptId;
  const found = await privileged
    .from("orders")
    .select("id")
    .eq("checkout_attempt_hash", hash)
    .single();
  if (found.error) throw new Error(found.error.code);
  const id = found.data.id as string;
  orders.push(id);
  const claim = await checkout.claimProviderCreate(paId);
  if (!claim.ok) throw new Error(`claim refused: ${claim.refusal}`);
  if (deadline !== undefined) {
    // 0004's guard lets a deadline be set once, and the link then leaves it as it is.
    const set = await privileged
      .from("orders")
      .update({ expires_at: deadline.toISOString() })
      .eq("id", id)
      .is("expires_at", null)
      .select("id");
    if (set.error || set.data.length !== 1) throw new Error("deadline refused");
  }
  const providerOrderId = `order_IW${runId}${String(sequence).padStart(4, "0")}`;
  const linked = await checkout.linkProviderOrder(
    paId,
    providerOrderId,
    claim.value.serverTime,
  );
  if (!linked.ok) throw new Error(`link refused: ${linked.refusal}`);
  return {
    id,
    paId,
    providerOrderId,
    hash,
    token: deriveConfirmationToken(TOKEN_SECRET, issued.salt),
    tokenHash: issued.hash,
  };
}
type Placed = Awaited<ReturnType<typeof place>>;

/** One signed event of the order, recorded and — unless said otherwise — processed, as the webhook does. */
async function deliver(
  order: Placed,
  kind: "captured" | "authorized",
  process = true,
) {
  sequence += 1;
  const n = String(sequence).padStart(4, "0");
  const type = `payment.${kind}`;
  const payload = {
    entity: "event",
    event: type,
    contains: ["payment"],
    payload: {
      payment: {
        entity: {
          id: `pay_IW${runId}${n}`,
          entity: "payment",
          amount: Number(TOTAL),
          currency: "INR",
          status: kind,
          order_id: order.providerOrderId,
          captured: kind === "captured",
          method: "upi",
        },
      },
    },
  };
  const recorded = await payments.recordEvent(
    `evt_iw_${runId}_${n}`,
    type,
    payload,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  if (!recorded.ok) throw new Error(`record refused: ${recorded.refusal}`);
  const row = recorded.value.eventRowId;
  if (!process) return { row, outcome: "stored" };
  const done = await payments.processEvent(row);
  if (!done.ok) throw new Error(`process refused: ${done.refusal}`);
  return { row, outcome: done.value.outcome };
}

const taskRow = async (kind: string, orderId: string) => {
  const { data, error } = await privileged
    .from("pending_work")
    .select("id,status,attempts,last_error")
    .match({ kind, entity_id: orderId })
    .maybeSingle();
  if (error) throw new Error(error.code);
  return data;
};

/**
 * Takes ONE given task of this run, as a worker holds it. `work_claim` would take whatever is oldest on TEST, which is
 * not this file's to touch; the claim itself is proven on probe kinds in worker.test.ts.
 */
async function hold(kind: string, orderId: string): Promise<WorkTask> {
  const row = await taskRow(kind, orderId);
  if (row === null) throw new Error(`no ${kind} task`);
  const lease = randomUUID();
  const { data, error } = await privileged
    .from("pending_work")
    .update({
      status: "claimed",
      attempts: (row.attempts as number) + 1,
      claimed_by: `it:${runId}`,
      lease_id: lease,
      lease_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
    .match({ id: row.id, status: "queued" })
    .select("id,kind,entity_type,entity_id,payload,attempts,max_attempts");
  if (error || data.length !== 1)
    throw new Error(`the ${kind} task was not queued`);
  const { attempts, ...rest } = data[0];
  return { ...rest, lease, attempt: attempts } as WorkTask;
}

// No task of this run's orders is left for the deployed worker.
afterAll(async () => {
  if (orders.length === 0) return;
  const { error } = await privileged
    .from("pending_work")
    .update({
      status: "done",
      lease_id: null,
      lease_expires_at: null,
      alerted_at: null,
    })
    .in("entity_id", orders)
    .neq("status", "done");
  expect(error).toBeNull();
  // And no pending order of this run is left for its expiry to be queued: a finished task holds the key.
  for (const id of orders)
    if ((await taskRow("expire_order", id)) === null) {
      const marked = await privileged.from("pending_work").insert({
        kind: "expire_order",
        entity_type: "order",
        entity_id: id,
        dedupe_key: `expire_order:order:${id}`,
        payload: { v: 1 },
        status: "done",
      });
      expect(marked.error).toBeNull();
    }
});

/** The server's own adapter, over this file's client. */
const files = receiptFilesIn(privileged.storage.from(RECEIPTS_BUCKET));
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
/** Does something while one kind of work is paused, and resumes it whatever happens. */
async function whilePaused<T>(kind: string, act: () => Promise<T>): Promise<T> {
  const pause = async (paused: boolean) => {
    const { error } = await privileged.rpc("work_set_pause", {
      p_scope: kind,
      p_paused: paused,
      p_reason: "integration test",
    });
    expect(error).toBeNull();
  };
  await pause(true);
  try {
    return await act();
  } finally {
    await pause(false);
  }
}
const make = (task: WorkTask) =>
  runReceipt(task, {
    store: work,
    render: renderReceiptPdf,
    keep: (orderId, pdf) => keepReceipt(orderId, 1, pdf, files),
  });
const read = (token: unknown) => readOrderReceipt(token, () => work);
const download = (token: string) =>
  downloadReceipt(token, {
    read,
    file: (document) => readReceipt(document, files),
    report: () => {},
  });

/** The Customer support fixture of S1.2, signed in: the database role `authenticated`. */
async function signedInSupport(
  url: string,
  publishableKey: string,
): Promise<SupabaseClient> {
  const fixtures = readStaffFixtures(process.env);
  if (!fixtures.ok)
    throw new Error(
      `the TEST staff fixtures are not configured: ${fixtures.reasons.join("; ")} — run pnpm db:test:staff-users --apply`,
    );
  const support = fixtures.fixtures.find(({ role }) => role === "support");
  if (!support) throw new Error("no support fixture");
  const session = createClient(url, publishableKey, NO_SESSION);
  const { error } = await session.auth.signInWithPassword({
    email: support.email,
    password: support.password,
  });
  if (error)
    throw new Error(
      `the support fixture could not sign in (${error.code ?? error.status}) — run pnpm db:test:staff-users --apply`,
    );
  return session;
}

open("a confirmed order's receipt", () => {
  it("is made, stored and recorded once, and the order's link downloads exactly that file", async () => {
    const order = await place();
    await deliver(order, "captured");
    expect(await read(order.token)).toMatchObject({
      status: "ok",
      row: {
        document: { state: "waiting" },
        receipt: { pincode: "400001", payment_method: "upi" },
      },
    });
    expect((await download(order.token)).status).toBe(303);

    const end = await make(await hold("receipt_pdf", order.id));
    expect(end).toMatchObject({ ok: true, value: { outcome: "succeeded" } });
    const found = await read(order.token);
    if (found.status !== "ok" || found.row.document.state !== "stored")
      throw new Error("the receipt is not stored");
    const { document } = found.row;
    expect(document.object_path).toBe(receiptPath(order.id, 1));
    // The receipt's own task leaves the email's alone.
    expect((await taskRow("send_confirmation", order.id))?.status).toBe(
      "queued",
    );

    const response = await download(order.token);
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    expect([sha(bytes), bytes.byteLength]).toEqual([
      document.sha256,
      document.byte_size,
    ]);
  });

  /** What the worker makes for the order, up to the point where it would store it. */
  async function rendered(task: WorkTask): Promise<Uint8Array> {
    const answer = await work.prepareReceipt(task);
    if (!answer.ok || answer.value.step !== "render")
      throw new Error("nothing to render");
    return renderReceiptPdf(answer.value.receipt);
  }

  it("cut off between the file and its record: the next worker makes the same file, finds it there and records it", async () => {
    const order = await place();
    await deliver(order, "captured");
    const first = await hold("receipt_pdf", order.id);
    const there = await rendered(first);
    const path = receiptPath(order.id, 1);
    expect(await files.create(path, there)).toBe(true);
    // A file is created once: nothing the next worker does can put another in its place.
    expect(await files.create(path, there)).toBe(false);
    await work.settle(first, "retry", "lease_expired", 1);
    expect(await make(await hold("receipt_pdf", order.id))).toMatchObject({
      ok: true,
      value: { outcome: "succeeded" },
    });
    expect(await read(order.token)).toMatchObject({
      row: { document: { state: "stored", sha256: sha(there) } },
    });
    const kept = await (await download(order.token)).arrayBuffer();
    expect(sha(new Uint8Array(kept))).toBe(sha(there));
  });

  it("denied: another order's receipt at this order's path is never recorded and never downloaded; a person removes it and puts the task back", async () => {
    const order = await place();
    const other = await place();
    await deliver(order, "captured");
    await deliver(other, "captured");
    const wrong = await rendered(await hold("receipt_pdf", other.id));
    const path = receiptPath(order.id, 1);
    expect(await files.create(path, wrong)).toBe(true);
    expect(await make(await hold("receipt_pdf", order.id))).toMatchObject({
      ok: true,
      value: { outcome: "dead", code: "file_mismatch" },
    });
    expect(await taskRow("receipt_pdf", order.id)).toMatchObject({
      status: "dead",
      last_error: "file_mismatch",
    });
    // No record of it: the order's link shows the receipt on the page and gives no file.
    const rows = await privileged
      .from("receipt_documents")
      .select("id", { count: "exact", head: true })
      .eq("order_id", order.id);
    expect([rows.error, rows.count]).toEqual([null, 0]);
    expect(await read(order.token)).toMatchObject({
      row: { document: { state: "missing" } },
    });
    expect((await download(order.token)).status).toBe(303);
    // And the file is still there for the person who looks.
    const left = await files.read(path);
    expect(left && sha(left)).toBe(sha(wrong));

    // Then as docs/HANDOFF.md §4 tells that person: this one file goes, and the task is put back.
    const removed = await privileged.storage
      .from(RECEIPTS_BUCKET)
      .remove([path]);
    expect([removed.error, removed.data?.length]).toEqual([null, 1]);
    const back = await privileged.rpc("work_requeue", {
      p_work: (await taskRow("receipt_pdf", order.id))?.id,
      p_reason: "integration test",
    });
    expect(back.error).toBeNull();
    const again = await hold("receipt_pdf", order.id);
    const own = await rendered(again);
    expect(await make(again)).toMatchObject({
      ok: true,
      value: { outcome: "succeeded" },
    });
    const response = await download(order.token);
    expect(response.status).toBe(200);
    expect(sha(new Uint8Array(await response.arrayBuffer()))).toBe(sha(own));
  });

  it("denied: paused between the claim and the rendering, no file is made and the attempt is given back", async () => {
    const order = await place();
    await deliver(order, "captured");
    const task = await hold("receipt_pdf", order.id);
    const end = await whilePaused("receipt_pdf", () => make(task));
    expect(end).toMatchObject({ ok: true, value: { outcome: "paused" } });
    expect(await files.read(receiptPath(order.id, 1))).toBeNull();
    expect(await taskRow("receipt_pdf", order.id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });

  it("denied: an order that is not paid has no receipt, and no task for one", async () => {
    const order = await place();
    expect(await read(order.token)).toMatchObject({
      status: "ok",
      row: { receipt: null },
    });
    expect((await download(order.token)).status).toBe(303);
    expect(await taskRow("receipt_pdf", order.id)).toBeNull();
    const nobody = deriveConfirmationToken(TOKEN_SECRET, hex());
    expect((await download(nobody)).status).toBe(404);
  });

  it("denied: neither the publishable key nor a signed-in staff member can read, list, sign, upload or remove anything in the bucket, or read its tables", async () => {
    const order = await place();
    await deliver(order, "captured");
    await make(await hold("receipt_pdf", order.id));
    const path = receiptPath(order.id, 1);
    if (!target.ok) throw new Error("no target");
    const { url, publishableKey } = target.target;
    const anon = createClient(url, publishableKey, NO_SESSION);
    const staff = await signedInSupport(url, publishableKey);
    const nothing = async (who: string, client: SupabaseClient) => {
      const closed = client.storage.from(RECEIPTS_BUCKET);
      expect((await closed.download(path)).error, who).not.toBeNull();
      expect(
        (await closed.createSignedUrl(path, 60)).error,
        who,
      ).not.toBeNull();
      expect((await closed.list(`orders/${order.id}`)).data ?? [], who).toEqual(
        [],
      );
      const uploaded = await closed.upload(
        `orders/${randomUUID()}/receipt-v1.pdf`,
        new Uint8Array([37]),
        { contentType: "application/pdf" },
      );
      expect(uploaded.error, who).not.toBeNull();
      await closed.remove([path]);
      const open = await fetch(closed.getPublicUrl(path).data.publicUrl);
      expect(open.ok, who).toBe(false);
      // Still there, unchanged, for the server.
      expect((await download(order.token)).status, who).toBe(200);
      for (const table of ["receipt_documents", "messages", "work_pauses"]) {
        const { error } = await client.from(table).select("*").limit(1);
        expect(error?.code, `${who}: ${table}`).toBe("42501");
      }
    };
    try {
      await nothing("anon", anon);
      await nothing("authenticated", staff);
    } finally {
      await staff.auth.signOut({ scope: "local" });
    }
  }, 60_000);
});
