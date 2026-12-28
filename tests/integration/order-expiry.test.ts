import { randomBytes, randomUUID } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildSeedPlan } from "../../scripts/testing/lib/catalogue.mjs";
import { resolveTestTarget } from "../../scripts/testing/lib/supabase-target.mjs";

import type { WorkTask } from "@/lib/schemas/messages";
import { createCheckoutStore, type RpcCall } from "@/lib/server/checkout/store";
import {
  deriveConfirmationToken,
  issueConfirmationToken,
} from "@/lib/server/checkout/tokens";
import { createWorkStore } from "@/lib/server/jobs/store";
import { createPaymentStore } from "@/lib/server/payments/store";

/**
 * The expiry of unpaid orders on the real TEST database — S1.8 (0011_messages `expiry_enqueue_due`, `order_expire`;
 * D-20, D-68). Proven: the order's own stored deadline decides, on the database's clock, under the payments' locks; a
 * payment that arrives after it — or races it — is a review, never a confirmation; a paid order never goes back.
 *
 * `expiry_enqueue_due` itself is not called here: it would queue every overdue order on TEST, which is not this file's
 * to touch. It is proven on a private database (the change record), and by the approved Preview run. Razorpay is never
 * contacted: its answer is the flag the worker passes on.
 *
 * No worker may run on TEST meanwhile: it would take this file's tasks from under it. Before `pnpm test` the Preview's
 * schedule is off and nobody triggers a worker (docs/HANDOFF.md "The pending-work worker").
 *
 * Retained, synthetic and marked with the run id: the orders, their payments, events, audit rows and tasks. The kind is
 * paused for one moment, then resumed.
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
  p_kind: "expire_order",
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
/**
 * A pending order through 0004's own functions, linked to a made-up provider order. The link always leaves a deadline
 * behind, so an order with "none" is linked by hand: a state no function of the shop makes.
 */
async function place(deadline?: Date | "none") {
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
  if (deadline instanceof Date) {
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
  if (deadline === "none") {
    const linked = await privileged
      .from("payment_attempts")
      .update({
        provider_order_state: "linked",
        provider_order_id: providerOrderId,
        provider_order_created_at: claim.value.serverTime.toISOString(),
      })
      .match({ id: paId, provider_order_state: "requested" })
      .select("id");
    if (linked.error || linked.data.length !== 1)
      throw new Error("link by hand refused");
  } else {
    const linked = await checkout.linkProviderOrder(
      paId,
      providerOrderId,
      claim.value.serverTime,
    );
    if (!linked.ok) throw new Error(`link refused: ${linked.refusal}`);
  }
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

const orderRow = async (id: string) => {
  const { data, error } = await privileged
    .from("orders")
    .select("payment_status,fulfilment_status,needs_review,confirmed_at")
    .eq("id", id)
    .single();
  if (error) throw new Error(error.code);
  return data;
};
const taskRow = async (kind: string, orderId: string) => {
  const { data, error } = await privileged
    .from("pending_work")
    .select("id,status,attempts,last_error")
    .match({ kind, entity_id: orderId })
    .maybeSingle();
  if (error) throw new Error(error.code);
  return data;
};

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

/** Past on any clock: the database's own decides, never this machine's. */
const PAST = () => new Date("2026-01-01T00:00:00.000Z");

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

/** The order's expiry task, held by this file. Written as claimed: it is never there for a worker to take. */
async function expiry(order: Placed): Promise<WorkTask> {
  const lease = randomUUID();
  const { data, error } = await privileged
    .from("pending_work")
    .insert({
      kind: "expire_order",
      entity_type: "order",
      entity_id: order.id,
      dedupe_key: `expire_order:order:${order.id}`,
      payload: { v: 1 },
      status: "claimed",
      attempts: 1,
      claimed_by: `it:${runId}`,
      lease_id: lease,
      lease_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
    .select("id")
    .single();
  if (error) throw new Error(error.code);
  return {
    id: data.id as string,
    lease,
    kind: "expire_order",
    entity_type: "order",
    entity_id: order.id,
    payload: { v: 1 },
    attempt: 1,
    max_attempts: 5,
  };
}
const audits = async (orderId: string, action: string) => {
  const { data, error } = await privileged
    .from("audit_log")
    .select("action")
    .match({ entity_type: "order", entity_id: orderId, action });
  if (error) throw new Error(error.code);
  return data.length;
};
const settled = (code: string, outcome = "succeeded") => ({
  ok: true,
  value: { step: "settled", outcome, code },
});

open("an unpaid order past its deadline", () => {
  it("is asked about first, then expires once, with one audit row; a later capture is a review, never a confirmation", async () => {
    const order = await place(PAST());
    const task = await expiry(order);
    expect(await work.expireOrder(task, false)).toMatchObject({
      ok: true,
      value: {
        step: "ask",
        payment_attempt_id: order.paId,
        provider_order_id: order.providerOrderId,
      },
    });
    expect((await orderRow(order.id)).payment_status).toBe("pending");
    expect(await work.expireOrder(task, true)).toMatchObject(
      settled("expired"),
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "expired",
      fulfilment_status: "pending_payment",
      needs_review: false,
    });
    expect(await audits(order.id, "payment.expired")).toBe(1);
    // The task is over: its lease settles nothing more.
    expect(await work.expireOrder(task, true)).toEqual({
      ok: false,
      refusal: "lease_lost",
    });

    expect((await deliver(order, "captured")).outcome).toBe(
      "review:order_not_payable",
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "expired",
      needs_review: true,
      confirmed_at: null,
    });
    expect(await taskRow("send_confirmation", order.id)).toBeNull();
    expect(await taskRow("receipt_pdf", order.id)).toBeNull();
  });

  it("denied: before its deadline nothing expires it, whatever the caller says", async () => {
    const order = await place();
    expect(await work.expireOrder(await expiry(order), true)).toEqual({
      ok: false,
      refusal: "state_conflict",
    });
    expect((await orderRow(order.id)).payment_status).toBe("pending");
  });

  it("denied: an order that was paid stays paid", async () => {
    const order = await place();
    expect((await deliver(order, "captured")).outcome).toBe("confirmed");
    expect(await work.expireOrder(await expiry(order), true)).toMatchObject(
      settled("no_longer_pending"),
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "captured",
      fulfilment_status: "confirmed",
    });
  });

  it("an authorised payment holds it for a person, who is told: it does not expire", async () => {
    const order = await place(PAST());
    await deliver(order, "authorized");
    expect(await work.expireOrder(await expiry(order), true)).toMatchObject(
      settled("under_review", "dead"),
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "pending",
      needs_review: true,
    });
  });

  it("a payment a verified return reported, which Razorpay does not list, is a review for a person — never an expiry", async () => {
    const order = await place(PAST());
    const reported = await payments.returnState(
      order.hash,
      `pay_IW${runId}R001`,
    );
    expect(reported.ok).toBe(true);
    expect(await work.expireOrder(await expiry(order), true)).toMatchObject(
      settled("review_raised", "dead"),
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "pending",
      needs_review: true,
    });
    expect(
      await audits(order.id, "payment.review.payment_state_conflict"),
    ).toBe(1);
  });

  it("an order without a deadline is a review for a person — never an expiry, and Razorpay is not asked", async () => {
    const order = await place("none");
    expect(await work.expireOrder(await expiry(order), false)).toMatchObject(
      settled("review_raised", "dead"),
    );
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: "pending",
      needs_review: true,
    });
    expect(await audits(order.id, "payment.review.expiry_missing")).toBe(1);
    expect(await audits(order.id, "payment.expired")).toBe(0);
  });

  it("denied: paused between the claim and the decision, nothing expires and the attempt is given back", async () => {
    const order = await place(PAST());
    const task = await expiry(order);
    expect(
      await whilePaused("expire_order", () => work.expireOrder(task, true)),
    ).toMatchObject(settled("paused", "paused"));
    expect((await orderRow(order.id)).payment_status).toBe("pending");
    expect(await taskRow("expire_order", order.id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });

  it("a signed event that waits to be processed puts it off", async () => {
    const order = await place(PAST());
    const event = await deliver(order, "captured", false);
    expect(await work.expireOrder(await expiry(order), true)).toMatchObject({
      ok: true,
      value: { step: "settled", outcome: "retry", code: "event_waiting" },
    });
    expect((await orderRow(order.id)).payment_status).toBe("pending");
    // Not left waiting: this file's event is processed as the webhook would have.
    expect(await payments.processEvent(event.row)).toMatchObject({ ok: true });
  });

  const LATE = /^review:(late_capture|order_not_payable)$/;
  /** Whatever came first: the payment is on record for a person, and the order was never confirmed. */
  const neverConfirmed = async (order: Placed) => {
    expect(await orderRow(order.id)).toMatchObject({
      needs_review: true,
      confirmed_at: null,
    });
    expect(await taskRow("send_confirmation", order.id)).toBeNull();
  };

  it("a delivery that races the expiry never confirms and never loses the payment", async () => {
    for (let round = 0; round < 3; round += 1) {
      const order = await place(PAST());
      const task = await expiry(order);
      const [expired, captured] = await Promise.all([
        work.expireOrder(task, true),
        deliver(order, "captured"),
      ]);
      expect(expired.ok).toBe(true);
      expect(captured.outcome).toMatch(LATE);
      await neverConfirmed(order);
    }
  }, 60_000);

  it("nor does the capture's own decision, started at the same moment: the two take the same locks", async () => {
    for (let round = 0; round < 3; round += 1) {
      const order = await place(PAST());
      const task = await expiry(order);
      const { row } = await deliver(order, "captured", false);
      const [expired, decided] = await Promise.all([
        work.expireOrder(task, true),
        payments.processEvent(row),
      ]);
      // The event first: the order is under review. The expiry first: the stored event puts it off.
      if (!expired.ok || expired.value.step !== "settled")
        throw new Error("the expiry did not settle");
      expect(["event_waiting", "under_review"]).toContain(expired.value.code);
      if (!decided.ok) throw new Error(decided.refusal);
      expect(decided.value.outcome).toMatch(LATE);
      await neverConfirmed(order);
    }
  }, 60_000);
});
