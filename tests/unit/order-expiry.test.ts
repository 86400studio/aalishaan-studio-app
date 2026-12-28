import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const client = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/server/supabase", () => ({
  createPrivilegedClient: () => ({ ok: true, client }),
}));

import type { ExpireStep, WorkSettled, WorkTask } from "@/lib/schemas/messages";
import { runExpiry, type ExpiryDependencies } from "@/lib/server/jobs/tasks";
import type { WorkResult, WorkStore } from "@/lib/server/jobs/store";
import { privilegedPaymentStore } from "@/lib/server/payments/client";
import type { PaymentStore } from "@/lib/server/payments/store";

/**
 * `expire_order` — S1.8 (D-20, D-68). The rules themselves are the database's (0011 `order_expire`; tests/integration/
 * order-expiry.test.ts). Proven here: Razorpay is asked before an order may expire, only an empty answer lets it, and
 * a live payment is recorded for the studio instead and looked at again later — never confirmed, never dropped.
 */

const TASK: WorkTask = {
  id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  lease: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  kind: "expire_order",
  entity_type: "order",
  entity_id: "9b2f0c1e-1d2a-4c55-8f0e-0c8f2a7f6b11",
  payload: { v: 1 },
  attempt: 1,
  max_attempts: 5,
};
const PA_ID = "5b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const PROVIDER_ORDER = "order_PLACEHOLDER001";

const settled = (code: string): WorkResult<ExpireStep> => ({
  ok: true,
  value: { step: "settled", outcome: "succeeded", status: "done", code },
});
const ASK: WorkResult<ExpireStep> = {
  ok: true,
  value: {
    step: "ask",
    payment_attempt_id: PA_ID,
    provider_order_id: PROVIDER_ORDER,
  },
};

type Outcome = Awaited<ReturnType<ExpiryDependencies["fetchPayments"]>>;
const listing = (...statuses: string[]): Outcome => ({
  outcome: "found",
  payments: statuses.map((status, n) => ({
    id: `pay_PLACEHOLDER000${n}`,
    status,
    amountPaise: BigInt(4400000),
    currency: "INR",
  })),
});

function doubles(answer: Outcome, steps: WorkResult<ExpireStep>[]) {
  const expireOrder = vi.fn<WorkStore["expireOrder"]>();
  for (const step of steps) expireOrder.mockResolvedValueOnce(step);
  const settle = vi.fn<WorkStore["settle"]>(async (_task, outcome, code) => ({
    ok: true,
    value: { outcome, status: "queued", code } as WorkSettled,
  }));
  const recordProviderCheck = vi.fn<PaymentStore["recordProviderCheck"]>(
    async () => ({
      ok: true,
      value: {
        held: true,
        paymentStatus: "pending",
        needsReview: true,
        paymentHold: "capture_unverified",
      },
    }),
  );
  const fetchPayments = vi.fn<ExpiryDependencies["fetchPayments"]>(
    async () => answer,
  );
  const deps = {
    store: { expireOrder, settle } as unknown as WorkStore,
    payments: { recordProviderCheck },
    config: { razorpayKeyId: "rzp_test_x", razorpayKeySecret: "s" },
    fetchPayments,
    report: vi.fn(),
  } as unknown as ExpiryDependencies;
  return { deps, expireOrder, settle, recordProviderCheck, fetchPayments };
}

describe("expire_order", () => {
  it("an order that is no longer overdue and unpaid ends without a question to Razorpay", async () => {
    const d = doubles(listing(), [settled("already_paid")]);
    expect(await runExpiry(TASK, d.deps)).toEqual(settled("already_paid"));
    expect(d.expireOrder.mock.calls).toEqual([[TASK, false]]);
    expect(d.fetchPayments).not.toHaveBeenCalled();
  });

  it.each([
    ["no payment", listing()],
    ["only a failed one", listing("failed")],
  ])("%s at Razorpay: the order may expire", async (_label, answer) => {
    const d = doubles(answer, [ASK, settled("expired")]);
    expect(await runExpiry(TASK, d.deps)).toEqual(settled("expired"));
    expect(d.expireOrder.mock.calls.map(([, clear]) => clear)).toEqual([
      false,
      true,
    ]);
    // Asked about this very order, with this deployment's own credentials.
    expect(d.fetchPayments.mock.calls).toEqual([
      [PROVIDER_ORDER, { keyId: "rzp_test_x", keySecret: "s" }],
    ]);
    expect(d.recordProviderCheck).not.toHaveBeenCalled();
  });

  it.each(["captured", "authorized"])(
    "a payment %s there is recorded for the studio; its signed event has ten minutes, and the order is never expired as clear",
    async (status) => {
      const d = doubles(listing("failed", status), [ASK]);
      await runExpiry(TASK, d.deps);
      // The live payment, and not the failed one, on the checkout's own attempt.
      expect(d.recordProviderCheck.mock.calls).toEqual([
        [
          PA_ID,
          [expect.objectContaining({ id: "pay_PLACEHOLDER0001", status })],
        ],
      ]);
      expect(d.expireOrder.mock.calls.map(([, clear]) => clear)).toEqual([
        false,
      ]);
      expect(d.settle.mock.calls[0].slice(1)).toEqual([
        "retry",
        "payment_live",
        600,
      ]);
    },
  );

  it("denied: a live payment that could not be recorded expires nothing either", async () => {
    const d = doubles(listing("captured"), [ASK]);
    d.recordProviderCheck.mockResolvedValue({
      ok: false,
      refusal: "unavailable",
    });
    await runExpiry(TASK, d.deps);
    expect(d.expireOrder).toHaveBeenCalledTimes(1);
    expect(d.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "provider_unavailable",
    ]);
  });

  it("the database asking a second time is an answer nobody expects: tried again, nothing expired", async () => {
    const d = doubles(listing(), [ASK, ASK]);
    await runExpiry(TASK, d.deps);
    expect(d.expireOrder).toHaveBeenCalledTimes(2);
    expect(d.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "unexpected_answer",
    ]);
  });

  it("a payment still in progress is waited for", async () => {
    const d = doubles(listing("created"), [ASK]);
    await runExpiry(TASK, d.deps);
    expect(d.expireOrder).toHaveBeenCalledTimes(1);
    expect(d.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "payment_in_flight",
      600,
    ]);
  });

  it("denied: when Razorpay does not answer, nothing expires", async () => {
    const d = doubles({ outcome: "unavailable" }, [ASK]);
    await runExpiry(TASK, d.deps);
    expect(d.expireOrder).toHaveBeenCalledTimes(1);
    expect(d.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "provider_unavailable",
    ]);
  });

  it("what Razorpay lists is recorded within the run's own limit: a database that does not answer is no answer", async () => {
    const given: AbortSignal[] = [];
    client.rpc.mockReturnValue({
      abortSignal: (signal: AbortSignal) => {
        given.push(signal);
        // As the client answers a call that was cut off: an error without a code, never a throw.
        return new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ data: null, error: { code: "" } }),
          ),
        );
      },
    });
    const payments = privilegedPaymentStore(20);
    if (payments === null) throw new Error("no store");
    const d = doubles(listing("captured"), [ASK]);
    await runExpiry(TASK, { ...d.deps, payments });
    expect(client.rpc.mock.calls.map(([name]) => name)).toEqual([
      "payment_record_provider_check",
    ]);
    expect(given.map(({ aborted }) => aborted)).toEqual([true]);
    expect(d.expireOrder).toHaveBeenCalledTimes(1);
    expect(d.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "provider_unavailable",
    ]);
  });
});
