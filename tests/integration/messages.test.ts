import { randomBytes, randomUUID } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildSeedPlan } from "../../scripts/testing/lib/catalogue.mjs";
import { resolveTestTarget } from "../../scripts/testing/lib/supabase-target.mjs";

import type { SendResult, WorkTask } from "@/lib/schemas/messages";
import { createCheckoutStore, type RpcCall } from "@/lib/server/checkout/store";
import {
  deriveConfirmationToken,
  issueConfirmationToken,
} from "@/lib/server/checkout/tokens";
import type { EmailConfig } from "@/lib/server/email/config";
import { createWorkStore } from "@/lib/server/jobs/store";
import { runConfirmation } from "@/lib/server/jobs/tasks";
import { createPaymentStore } from "@/lib/server/payments/store";

/**
 * The message log and the confirmation email's task on the real TEST database — S1.8 (0011_messages; docs/
 * database-changes/S1.8-0011-messages.md). The provider is a double that keeps its idempotency keys as Resend does: NO
 * EMAIL IS SENT BY THIS FILE. The database is real, and so are the task's code and its adapter. Proven: one message per
 * order however often a worker is cut off; what identifies it is frozen once a send may have been taken, and can be put
 * right while the provider has taken nothing; no link or token in the log; a send that may have been taken is repeated
 * with the same request only, and never after the provider may have forgotten its key; a pause stops the send itself.
 *
 * No worker may run on TEST meanwhile: it would take this file's tasks from under it. Before `pnpm test` the Preview's
 * schedule is off and nobody triggers a worker (docs/HANDOFF.md "The pending-work worker").
 *
 * Retained, synthetic and marked with the run id: the orders with their contacts and payments, their message rows,
 * tasks and history. Every task of this run is closed at the end. The kind is paused for one moment, then resumed.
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
  p_kind: "send_confirmation",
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

const CONFIG: EmailConfig = {
  apiKey: "re_PLACEHOLDER_NOT_USED",
  sender: "Aalishaan Studio <orders@example.test>",
  recipientPolicy: "test_inbox",
  testRecipient: "inbox@example.test",
  linkOrigin:
    "https://aalishaan-studio-0a1b2c3d4-86400studios-projects.vercel.app",
  orderTokenSecret: TOKEN_SECRET,
};

function provider() {
  const taken = new Map<string, { body: string; id: string }>();
  const inbox: string[] = [];
  const send = async (request: {
    body: string;
    idempotencyKey: string;
  }): Promise<SendResult> => {
    const known = taken.get(request.idempotencyKey);
    if (known)
      return known.body === request.body
        ? { result: "accepted", code: "accepted", messageId: known.id }
        : { result: "conflict", code: "provider_key_conflict" };
    const id = `it-${randomUUID()}`;
    taken.set(request.idempotencyKey, { body: request.body, id });
    inbox.push(request.body);
    return { result: "accepted", code: "accepted", messageId: id };
  };
  return { inbox, send };
}

const messageRows = async (orderId: string) => {
  const { data, error } = await privileged
    .from("messages")
    .select("*")
    .eq("order_id", orderId);
  if (error) throw new Error(error.code);
  return data as Record<string, unknown>[];
};
/** The task as the next worker finds it once the lease of a worker that is gone has run out. */
async function abandon(task: WorkTask) {
  const settled = await work.settle(task, "retry", "lease_expired", 1);
  expect(settled).toMatchObject({ ok: true, value: { status: "queued" } });
}
async function confirmed() {
  const order = await place();
  expect((await deliver(order, "captured")).outcome).toBe("confirmed");
  return order;
}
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
/** A dead task as a person puts it back. */
const requeue = async (orderId: string) => {
  const row = await taskRow("send_confirmation", orderId);
  const { error } = await privileged.rpc("work_requeue", {
    p_work: row?.id,
    p_reason: "integration test",
  });
  expect(error).toBeNull();
};
const answer = (result: SendResult) => async (): Promise<SendResult> => result;
const mail = (
  task: WorkTask,
  send: Parameters<typeof runConfirmation>[1]["send"],
  config = CONFIG,
) => runConfirmation(task, { store: work, config, send });

open("the confirmation email's one message", () => {
  it("a confirmed order has exactly its two tasks; the email is accepted once and the task is done", async () => {
    const order = await confirmed();
    expect((await taskRow("send_confirmation", order.id))?.status).toBe(
      "queued",
    );
    expect((await taskRow("receipt_pdf", order.id))?.status).toBe("queued");
    const { inbox, send } = provider();
    const end = await mail(await hold("send_confirmation", order.id), send);
    expect(end).toMatchObject({ ok: true, value: { outcome: "succeeded" } });
    expect(inbox).toHaveLength(1);
    expect(JSON.parse(inbox[0]).to).toEqual(["inbox@example.test"]);
    expect(inbox[0]).toContain(`/order/${order.token}`);
    const rows = await messageRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "accepted",
      attempts: 1,
      template_id: "order-confirmation",
      template_version: 1,
      template_status: "pending_owner_approval",
      recipient_policy: "test_inbox",
    });
    // Neither the link nor its token is in the log.
    expect(JSON.stringify(rows)).not.toContain(order.token);
    expect((await taskRow("send_confirmation", order.id))?.status).toBe("done");
  });

  it("cut off after the provider took it: a newer deployment leaves it to a person, its own sends the same request — one email", async () => {
    const order = await confirmed();
    const { inbox, send } = provider();
    const first = await hold("send_confirmation", order.id);
    await expect(
      mail(first, async (request) => {
        await send(request);
        throw new Error("the process ended here");
      }),
    ).rejects.toThrow();
    expect((await messageRows(order.id))[0].status).toBe("unknown");
    await abandon(first);
    // The worker that was cut off cannot settle any more.
    expect(
      await work.finishSend(first, {
        result: "accepted",
        code: "accepted",
        messageId: "it-late-answer",
      }),
    ).toEqual({ ok: false, refusal: "lease_lost" });
    // A newer deployment: the link in that request leads to an address that is not its own. It sends and changes nothing.
    const newer = vi.fn(send);
    await mail(await hold("send_confirmation", order.id), newer, {
      ...CONFIG,
      linkOrigin:
        "https://aalishaan-studio-zyxwv9876-86400studios-projects.vercel.app",
    });
    expect(newer).not.toHaveBeenCalled();
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "dead",
      last_error: "link_not_allowed",
    });
    expect((await messageRows(order.id))[0]).toMatchObject({
      status: "unknown",
      attempts: 1,
      link_origin: CONFIG.linkOrigin,
    });
    // Put back by a person for the deployment that began it, whose sender was changed since.
    await requeue(order.id);
    const end = await mail(await hold("send_confirmation", order.id), send, {
      ...CONFIG,
      sender: "Somebody Else <other@example.test>",
    });
    expect(end).toMatchObject({ ok: true, value: { outcome: "succeeded" } });
    expect(inbox).toHaveLength(1);
    const rows = await messageRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "accepted",
      attempts: 2,
      sender: CONFIG.sender,
      link_origin: CONFIG.linkOrigin,
    });
  });

  it("a request that is no longer the same is not sent while the first may have been taken", async () => {
    const order = await confirmed();
    const { send } = provider();
    const first = await hold("send_confirmation", order.id);
    await mail(first, async () => ({
      result: "unknown",
      code: "provider_unreachable",
      retrySeconds: 1,
    }));
    const second = vi.fn(send);
    await mail(await hold("send_confirmation", order.id), second, {
      ...CONFIG,
      testRecipient: "another-inbox@example.test",
    });
    expect(second).not.toHaveBeenCalled();
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "dead",
      last_error: "request_changed",
    });
  });

  it("a message the provider refused for certain is put right: the corrected sender and the new deployment's own link go out, once, under a new key", async () => {
    const order = await confirmed();
    await mail(
      await hold("send_confirmation", order.id),
      answer({ result: "refused", code: "provider_refused" }),
    );
    const [refused] = await messageRows(order.id);
    expect(refused).toMatchObject({
      status: "failed",
      unknown_since: null,
      last_error: "provider_refused",
    });
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "dead",
      last_error: "provider_refused",
    });
    await requeue(order.id);
    const { inbox, send } = provider();
    const sender = "Aalishaan Studio <right@example.test>";
    const linkOrigin =
      "https://aalishaan-studio-zyxwv9876-86400studios-projects.vercel.app";
    const end = await mail(await hold("send_confirmation", order.id), send, {
      ...CONFIG,
      sender,
      linkOrigin,
    });
    expect(end).toMatchObject({ ok: true, value: { outcome: "succeeded" } });
    expect(inbox).toHaveLength(1);
    expect(JSON.parse(inbox[0]).from).toBe(sender);
    expect(inbox[0]).toContain(`${linkOrigin}/order/${order.token}`);
    expect(inbox[0]).not.toContain(CONFIG.linkOrigin);
    const rows = await messageRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "accepted",
      sender,
      link_origin: linkOrigin,
      attempts: 2,
    });
    expect(rows[0].provider_key).not.toBe(refused.provider_key);
  });

  it("“nothing was sent” is recorded only while no earlier send is in doubt", async () => {
    const order = await confirmed();
    const denied = { result: "not_accepted", code: "provider_denied" } as const;
    const attempt = async (result: SendResult) => {
      await mail(
        await hold("send_confirmation", order.id),
        answer({ ...result, retrySeconds: 1 } as SendResult),
      );
      const [{ status, unknown_since }] = await messageRows(order.id);
      return { status, inDoubt: unknown_since !== null };
    };
    expect(await attempt(denied)).toEqual({ status: "queued", inDoubt: false });
    expect(
      await attempt({ result: "unknown", code: "provider_unreachable" }),
    ).toEqual({ status: "unknown", inDoubt: true });
    expect(await attempt(denied)).toEqual({ status: "unknown", inDoubt: true });
  });

  it("a key the provider holds for another request ends the task, and the message stays in doubt", async () => {
    const order = await confirmed();
    await mail(
      await hold("send_confirmation", order.id),
      answer({ result: "conflict", code: "provider_key_conflict" }),
    );
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "dead",
      last_error: "provider_key_conflict",
    });
    expect((await messageRows(order.id))[0].status).toBe("unknown");
  });

  it("denied: paused between the claim and the send, nothing is sent and the attempt is given back", async () => {
    const order = await confirmed();
    const task = await hold("send_confirmation", order.id);
    const send = vi.fn(provider().send);
    const end = await whilePaused("send_confirmation", () => mail(task, send));
    expect(end).toMatchObject({ ok: true, value: { outcome: "paused" } });
    expect(send).not.toHaveBeenCalled();
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
    expect((await messageRows(order.id))[0]).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });

  it("denied: past the provider's memory of the key, an unknown send is left to a person — also when it is put back", async () => {
    const order = await confirmed();
    const first = await hold("send_confirmation", order.id);
    await mail(first, async () => ({
      result: "unknown",
      code: "provider_unreachable",
      retrySeconds: 1,
    }));
    const long = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const aged = await privileged
      .from("messages")
      .update({ unknown_since: long })
      .eq("order_id", order.id)
      .select("id");
    expect(aged.error).toBeNull();
    const send = vi.fn();
    await mail(await hold("send_confirmation", order.id), send);
    expect(send).not.toHaveBeenCalled();
    expect(await taskRow("send_confirmation", order.id)).toMatchObject({
      status: "dead",
      last_error: "acceptance_unknown",
    });
    expect((await messageRows(order.id))[0].status).toBe("unknown");
    await requeue(order.id);
    await mail(await hold("send_confirmation", order.id), send);
    expect(send).not.toHaveBeenCalled();
    expect((await taskRow("send_confirmation", order.id))?.last_error).toBe(
      "acceptance_unknown",
    );
  });

  it("denied: the log cannot be deleted from, and what identifies a message cannot be changed", async () => {
    const order = await confirmed();
    await mail(await hold("send_confirmation", order.id), provider().send);
    const removed = await privileged
      .from("messages")
      .delete()
      .eq("order_id", order.id)
      .select("id");
    expect(removed.error?.code).toBe("42501");
    const changed = await privileged
      .from("messages")
      .update({ sender: "Changed <x@example.test>" })
      .eq("order_id", order.id)
      .select("id");
    expect(changed.error?.code).toBe("23514");
    expect((await messageRows(order.id))[0]).toMatchObject({
      sender: CONFIG.sender,
    });
  });
});
