import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { resumeStep } from "@/components/checkout/outcome";
import type { CheckoutActionResult } from "@/lib/schemas/checkout";
import type { PaymentHold } from "@/lib/schemas/order-confirmation";
import {
  resumeCheckout,
  submitCheckout,
  type FlowDependencies,
} from "@/lib/server/checkout/flow";
import type { CheckoutConfig, SalesGate } from "@/lib/server/checkout/gate";
import type { AttemptState, CheckoutStore } from "@/lib/server/checkout/store";
import {
  attemptHash,
  deriveConfirmationToken,
  providerReceipt,
} from "@/lib/server/checkout/tokens";
import type { PaymentsGate } from "@/lib/server/payments/config";
import {
  checkProviderPayments,
  livePaymentsOf,
  standingOf,
} from "@/lib/server/payments/reconcile";
import type {
  ObservedPayment,
  PaymentRefusal,
  PaymentResult,
  PaymentStore,
  ProviderCheckRecord,
  ReturnState,
} from "@/lib/server/payments/store";
import {
  fetchRazorpayOrderPayments,
  RAZORPAY_READ_TIMEOUT_MS,
  RAZORPAY_TIMEOUT_MS,
  type OrderPaymentsOutcome,
  type RazorpayPayment,
} from "@/lib/server/razorpay";

/**
 * What the provider holds for an order, and what the checkout does with the answer — S1.7 (src/lib/server/razorpay.ts
 * `fetchRazorpayOrderPayments`, src/lib/server/payments/reconcile.ts, the "relaunch" and "notPayable" halves of
 * src/lib/server/checkout/flow.ts). Every network and database call is a double. What is proven here:
 *   - the read is one GET to the fixed endpoint of OUR stored order id, and an id of any other shape makes no request;
 *   - an answer that cannot be had or trusted IN FULL is "not known" — never "no payment", never a partial list;
 *   - a payment window opens again only when the provider lists nothing or only failed payments. A captured or an
 *     authorised payment is recorded as a hold and answered `confirming`; a payment in flight or no usable answer is
 *     `uncertain`. Neither ever carries launch data, and neither confirms an order;
 *   - a pending linked order under review cannot be reopened by a later provider listing;
 *   - the order's link leaves the server only when a verified payment stands on record AND the token derived now is
 *     the one the order was issued with;
 *   - no answer and no log line carries a secret, the attempt key, the token salt or hash, or an upstream body.
 * Since the independent review of 2026-11-26 (round 1): the read keeps each payment's observed amount and currency
 * (finding 4), the check hands the database EVERY distinct live payment in one call (finding 3), an order under
 * review beside a payment on record is "being confirmed" — never "held" beside a usable form (finding 1) — and a
 * clear answer for an order whose fulfilment moved on is never a launch (finding 5).
 * Placeholder values only.
 */

const CONFIG: CheckoutConfig = {
  context: "preview",
  projectRef: "abcdefghijklmnopqrst",
  razorpayKeyId: "rzp_test_PLACEHOLDER0001",
  razorpayKeySecret: "placeholder-key-secret",
  orderTokenSecret: "S".repeat(43),
  turnstileSiteKey: "1x00000000000000000000AA",
  turnstileSecret: "placeholder-turnstile-secret",
  turnstileHostnames: ["deploy-1.vercel.app"],
};
const CREDENTIALS = {
  keyId: CONFIG.razorpayKeyId,
  keySecret: CONFIG.razorpayKeySecret,
};
const BASIC = Buffer.from(
  "rzp_test_PLACEHOLDER0001:placeholder-key-secret",
).toString("base64");

const PA_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const ORDER_ID = "order_PLACEHOLDER001";
const OTHER_ORDER = "order_PLACEHOLDER002";
const NOW = new Date("2026-11-11T10:00:00.000Z");
const KEY = "k".repeat(43);
const CONTEXT = { address: "203.0.113.7" };

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
/** The order's link: the token the double derives, and the salt and hash the order was issued with. */
const TOKEN = "t".repeat(43);
const TOKEN_HASH = sha256(TOKEN);
const SALT = "a".repeat(64);
const ORDER_PATH = `/order/${TOKEN}`;
const UPSTREAM = "upstream detail 123";
const CUSTOMER = {
  email: "asha.rao@example.com",
  contact: "+919876543210",
  vpa: "asha@exampleupi",
};

/** The order's stored amount: the checkout row's and the order's total. */
const TOTAL = BigInt(4200000);
/** Payments as the read answers them: the id, the status and the money the provider observed (the order's, here). */
const paid = (
  id: string,
  status: string,
  amountPaise: bigint = TOTAL,
  currency = "INR",
): RazorpayPayment => ({ id, status, amountPaise, currency });
/** A live payment as the check hands it to the database. */
const observed = ({
  id,
  status,
  amountPaise,
  currency,
}: RazorpayPayment): ObservedPayment => ({
  id,
  status: status as ObservedPayment["status"],
  amountPaise,
  currency,
});
const CAP = paid("pay_PLACEHOLDERcap1", "captured");
const AUT = paid("pay_PLACEHOLDERaut1", "authorized");
const FAI = paid("pay_PLACEHOLDERfai1", "failed");
const CRE = paid("pay_PLACEHOLDERcre1", "created");
const found = (...payments: RazorpayPayment[]): OrderPaymentsOutcome => ({
  outcome: "found",
  payments,
});
const UNAVAILABLE: OrderPaymentsOutcome = { outcome: "unavailable" };

function state(overrides: Partial<AttemptState> = {}): AttemptState {
  return {
    orderNumber: "AS-1001",
    paymentAttemptId: PA_ID,
    amountPaise: BigInt(4200000),
    currency: "INR",
    providerOrderState: "intent",
    providerOrderId: null,
    providerCreateRequestedAt: null,
    expiresAt: null,
    paymentStatus: "pending",
    needsReview: false,
    placedAt: new Date(NOW.getTime() - 1000),
    serverTime: NOW,
    ...overrides,
  };
}
const EXPIRES_AT = new Date(NOW.getTime() + 60 * 60 * 1000);
const LINKED = state({
  providerOrderState: "linked",
  providerOrderId: ORDER_ID,
  providerCreateRequestedAt: NOW,
  expiresAt: EXPIRES_AT,
});

/** The launch data of S1.6, unchanged: the same provider order, the same amount, the same deadline. */
const LAUNCH: CheckoutActionResult = {
  status: "launch",
  launch: {
    key_id: "rzp_test_PLACEHOLDER0001",
    provider_order_id: ORDER_ID,
    amount_paise: "4200000",
    currency: "INR",
    order_number: "AS-1001",
    expires_at: EXPIRES_AT.toISOString(),
    expires_in_ms: 60 * 60 * 1000,
  },
};
const HELD: CheckoutActionResult = { status: "held" };
const UNCERTAIN: CheckoutActionResult = { status: "uncertain" };
const answerOf =
  (status: "confirming" | "confirmed") =>
  (order_path: string | null): CheckoutActionResult => ({
    status,
    order_number: "AS-1001",
    order_path,
  });
const confirming = answerOf("confirming");
const confirmed = answerOf("confirmed");

type Counts = Partial<ReturnState["payments"]>;
const counts = (some: Counts = {}): ReturnState["payments"] => ({
  reported: 0,
  authorized: 0,
  captured: 0,
  failed: 0,
  ...some,
});

/** The order as `payment_return_state` answers it: pending, no hold, no payment on record, its link issued. */
function orderRead(overrides: Partial<ReturnState> = {}): ReturnState {
  return {
    orderNumber: "AS-1001",
    paymentStatus: "pending",
    fulfilmentStatus: "pending_payment",
    needsReview: false,
    paymentHold: null,
    expiresAt: EXPIRES_AT,
    tokenSalt: SALT,
    tokenHash: TOKEN_HASH,
    payments: counts(),
    recorded: false,
    serverTime: NOW,
    ...overrides,
  };
}
/** Under review, with a hold or none, and the payments on record. */
const review = (hold: PaymentHold | null, some: Counts = {}) =>
  orderRead({ needsReview: true, paymentHold: hold, payments: counts(some) });
const EXPIRED_ORDER = orderRead({ paymentStatus: "expired" });
const CONFIRMED_ORDER = orderRead({
  paymentStatus: "captured",
  fulfilmentStatus: "confirmed",
  payments: counts({ captured: 1 }),
});

const ok = <T>(value: T) => ({ ok: true as const, value });
/** What `payment_record_provider_check` answers when it raised the hold. */
const holdRecord = (hold: PaymentHold): PaymentResult<ProviderCheckRecord> =>
  ok({
    held: true,
    paymentStatus: "pending",
    needsReview: true,
    paymentHold: hold,
  });
/** The hold could not be written. */
const HOLD_REFUSED = {
  ok: false as const,
  refusal: "payment_conflict" as const,
};
const refuse = async () => ({
  ok: false as const,
  refusal: "unavailable" as const,
});

/**
 * The doubles of tests/unit/checkout.test.ts, in the same shape: an open gate, an allowed and verified request, a
 * fresh order that links at once. Here an attempt read by its key is LINKED, the provider lists no payment and the
 * payments adapter knows nothing.
 */
function doubles() {
  const payments = {
    recordEvent: vi.fn<PaymentStore["recordEvent"]>(refuse),
    processEvent: vi.fn<PaymentStore["processEvent"]>(refuse),
    returnState: vi.fn<PaymentStore["returnState"]>(async () => ok(null)),
    // 0010: no verified return on record unless a case says so — never `true` by default.
    returnVerified: vi.fn<PaymentStore["returnVerified"]>(async () =>
      ok(false),
    ),
    recordProviderCheck: vi.fn<PaymentStore["recordProviderCheck"]>(refuse),
    confirmationView: vi.fn<PaymentStore["confirmationView"]>(async () =>
      ok(null),
    ),
  };
  const requested = state({
    providerOrderState: "requested",
    providerCreateRequestedAt: NOW,
  });
  const store = {
    createPendingOrder: vi.fn<CheckoutStore["createPendingOrder"]>(async () =>
      ok({ ...state(), replayed: false }),
    ),
    attemptState: vi.fn<CheckoutStore["attemptState"]>(async () => ok(LINKED)),
    claimProviderCreate: vi.fn<CheckoutStore["claimProviderCreate"]>(async () =>
      ok({ ...requested, claimed: true }),
    ),
    linkProviderOrder: vi.fn<CheckoutStore["linkProviderOrder"]>(async () =>
      ok({ ...LINKED, linked: true }),
    ),
    closeProviderCreate: vi.fn<CheckoutStore["closeProviderCreate"]>(
      async (_id, outcome) =>
        ok({ ...state({ providerOrderState: outcome }), closed: true }),
    ),
  };
  const d = {
    gate: vi.fn<() => SalesGate>(() => ({ open: true, config: CONFIG })),
    throttle: vi.fn<FlowDependencies["throttle"]>(async () => ({ ok: true })),
    verifyChallenge: vi.fn<FlowDependencies["verifyChallenge"]>(async () => ({
      ok: true,
    })),
    createOrder: vi.fn<FlowDependencies["createOrder"]>(async () => ({
      outcome: "created",
      order: {
        id: ORDER_ID,
        amountPaise: BigInt(4200000),
        currency: "INR",
        receipt: providerReceipt(PA_ID),
        status: "created",
        createdAt: NOW,
      },
    })),
    findOrders: vi.fn<FlowDependencies["findOrders"]>(async () => ({
      outcome: "found",
      orders: [],
    })),
    issueToken: vi.fn<FlowDependencies["issueToken"]>(() => ({
      salt: SALT,
      hash: TOKEN_HASH,
    })),
    report: vi.fn<(message: string) => void>(),
    paymentsGate: vi.fn<() => PaymentsGate>(() => ({
      open: true,
      config: {
        context: "preview",
        projectRef: CONFIG.projectRef,
        razorpayKeyId: CONFIG.razorpayKeyId,
        razorpayKeySecret: CONFIG.razorpayKeySecret,
        razorpayWebhookSecret: "placeholder-webhook-secret",
        orderTokenSecret: CONFIG.orderTokenSecret,
      },
    })),
    fetchPayments: vi.fn<FlowDependencies["fetchPayments"]>(async () =>
      found(),
    ),
    deriveToken: vi.fn<FlowDependencies["deriveToken"]>(() => TOKEN),
    payments,
    paymentsFactory: vi.fn<() => PaymentStore | null>(() => payments),
    store,
    storeFactory: vi.fn<() => CheckoutStore | null>(() => store),
  };
  const deps: FlowDependencies = {
    gate: d.gate,
    throttle: d.throttle,
    verifyChallenge: d.verifyChallenge,
    store: d.storeFactory,
    createOrder: d.createOrder,
    findOrders: d.findOrders,
    issueToken: d.issueToken,
    paymentsGate: d.paymentsGate,
    payments: d.paymentsFactory,
    fetchPayments: d.fetchPayments,
    deriveToken: d.deriveToken,
    report: d.report,
  };
  return { ...d, deps };
}

const SUBMISSION = {
  attempt_key: KEY,
  items: [{ variant_code: "the-moon-between-two-peaks:black", quantity: 2 }],
  shown_total_paise: "4200000",
  fields: {
    name: "Asha Rao",
    email: "Asha.Rao@example.com",
    phone: "+91 98765 43210",
    pin: "400001",
    address: "12, Marine Drive",
    address2: "",
    city: "Mumbai",
    state: "Maharashtra",
  },
  payment_method: "upi",
  turnstile_token: "token-from-the-widget",
};

/** A payment as Razorpay lists it — with the customer's details, which the read must drop. */
const listed = (payment: RazorpayPayment, extra: object = {}) => ({
  id: payment.id,
  status: payment.status,
  entity: "payment",
  amount: Number(payment.amountPaise),
  currency: payment.currency,
  order_id: ORDER_ID,
  method: "upi",
  ...CUSTOMER,
  ...extra,
});
/** JSON that can carry a bigint (as its decimal digits), for looking inside an answer. */
const textOf = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
const many = (size: number) =>
  Array.from({ length: size }, (_, index) =>
    listed(paid(`pay_PLACEHOLDER${String(index).padStart(4, "0")}`, "failed")),
  );
const answering = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => Response.json(body, { status }));
/** A collection of payments; `count` is the items carried unless a row says otherwise. */
const page = (items: unknown[], count: unknown = items.length, status = 200) =>
  answering({ entity: "collection", count, items }, status);
const upstreamError = (status: number) =>
  answering({ error: { description: UPSTREAM } }, status);
const throwing = (error: unknown) =>
  vi.fn<typeof fetch>(async () => {
    throw error;
  });
const timedOut = () => throwing(new DOMException("timed out", "TimeoutError"));

describe("fetchRazorpayOrderPayments — the read", () => {
  it("makes one GET to the stored order's payments: Basic credentials, no body, no cache, no redirect, a bounded wait", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetcher = page([]);
      expect(
        await fetchRazorpayOrderPayments(ORDER_ID, CREDENTIALS, fetcher),
      ).toStrictEqual({ outcome: "found", payments: [] });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, init] = fetcher.mock.calls[0];
      expect(url).toBe(
        "https://api.razorpay.com/v1/orders/order_PLACEHOLDER001/payments?count=100",
      );
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      expect(init?.cache).toBe("no-store");
      expect(init?.redirect).toBe("error");
      expect([...new Headers(init?.headers).entries()]).toEqual([
        ["authorization", `Basic ${BASIC}`],
      ]);
      // The signal handed to fetch is the timeout this call made — shorter than the create call's: a customer waits.
      expect(timeout.mock.calls).toEqual([[RAZORPAY_READ_TIMEOUT_MS]]);
      expect(init?.signal).toBe(timeout.mock.results[0].value);
      expect(RAZORPAY_READ_TIMEOUT_MS).toBeGreaterThan(0);
      expect(RAZORPAY_READ_TIMEOUT_MS).toBeLessThan(RAZORPAY_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ["a path that climbs out of the order", "order_x/../../payments"],
    ["a payment id", "pay_PLACEHOLDER001"],
    ["an empty id", ""],
    ["an id with a slash", `${ORDER_ID}/refunds`],
    ["an id with a query", `${ORDER_ID}?count=1`],
    ["an id with a fragment", `${ORDER_ID}#x`],
    ["an id that is too short", "order_abc"],
    ["an id in another case", "ORDER_PLACEHOLDER001"],
    ["an id with a leading space", ` ${ORDER_ID}`],
    ["an id with a trailing line break", `${ORDER_ID}\n`],
  ])("makes NO request for %s and answers unavailable", async (_label, id) => {
    const fetcher = page([]);
    expect(
      await fetchRazorpayOrderPayments(id, CREDENTIALS, fetcher),
    ).toStrictEqual(UNAVAILABLE);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("answers the order's payments as their id, status and observed money — nothing of the customer, nothing of the credentials", async () => {
    const outcome = await fetchRazorpayOrderPayments(
      ORDER_ID,
      CREDENTIALS,
      page([listed(FAI), listed(CAP)]),
    );
    expect(outcome).toStrictEqual(found(FAI, CAP));
    if (outcome.outcome !== "found") throw new Error("not found");
    for (const payment of outcome.payments)
      expect(Object.keys(payment).sort()).toEqual([
        "amountPaise",
        "currency",
        "id",
        "status",
      ]);
    // Exact paise, as a bigint: the amount the provider observed, never a Number.
    expect(outcome.payments[1].amountPaise).toBe(BigInt(4200000));
    const text = textOf(outcome);
    for (const hidden of [
      ...Object.values(CUSTOMER),
      "upi",
      CREDENTIALS.keyId,
      CREDENTIALS.keySecret,
      BASIC,
    ])
      expect(text).not.toContain(hidden);
  });

  it("keeps the money the provider observed as it is — another amount or another currency is the database's to judge, not the read's", async () => {
    const short = paid("pay_PLACEHOLDERsho1", "authorized", TOTAL - BigInt(1));
    const dollars = paid("pay_PLACEHOLDERusd1", "captured", TOTAL, "USD");
    expect(
      await fetchRazorpayOrderPayments(
        ORDER_ID,
        CREDENTIALS,
        page([listed(short), listed(dollars)]),
      ),
    ).toStrictEqual(found(short, dollars));
  });

  it("trusts a listing one short of the page: 99 payments are found, all of them", async () => {
    const outcome = await fetchRazorpayOrderPayments(
      ORDER_ID,
      CREDENTIALS,
      page(many(99)),
    );
    expect(outcome.outcome).toBe("found");
    if (outcome.outcome === "found") expect(outcome.payments).toHaveLength(99);
  });

  it.each([
    ["a thrown fetch", throwing(new TypeError("fetch failed"))],
    ["a timeout", timedOut()],
    ["an abort", throwing(new DOMException("aborted", "AbortError"))],
    ["a 401", upstreamError(401)],
    ["a 404", upstreamError(404)],
    ["a 429", upstreamError(429)],
    ["a 500", upstreamError(500)],
    ["a 201 that carries a listing", page([], 0, 201)],
    [
      "a body that is not JSON",
      vi.fn<typeof fetch>(async () => new Response("<html>", { status: 200 })),
    ],
    ["a body that is not a collection", answering(listed(CAP))],
    ["a bare list", answering([listed(FAI)])],
    ["a count above the items carried", page([listed(FAI)], 2)],
    ["a count below the items carried", page([listed(FAI)], 0)],
    ["a count that is not a number", page([], "0")],
    ["no count", answering({ entity: "collection", items: [] })],
    ["exactly 100 items — the page is full", page(many(100))],
    ["more items than a page", page(many(101))],
    [
      "one item with a foreign id shape",
      page([listed(FAI), listed(CAP, { id: OTHER_ORDER })]),
    ],
    [
      "one item without a status",
      page([listed(FAI), listed(CAP, { status: undefined })]),
    ],
    ["one item with an empty status", page([listed(CAP, { status: "" })])],
    [
      "one item that is not a payment",
      page([listed(CAP, { entity: "order" })]),
    ],
    [
      "one item that belongs to another order",
      page([listed(FAI), listed(CAP, { order_id: OTHER_ORDER })]),
    ],
    ["one item without an order", page([listed(FAI, { order_id: undefined })])],
    // The money of every entry is read exactly, or the listing is not trusted at all (finding 4).
    ["one item without an amount", page([listed(CAP, { amount: undefined })])],
    [
      "one item with a fractional amount",
      page([listed(CAP, { amount: 4200000.5 })]),
    ],
    ["one item with a zero amount", page([listed(CAP, { amount: 0 })])],
    ["one item with a negative amount", page([listed(CAP, { amount: -100 })])],
    [
      "one item with its amount as a string",
      page([listed(CAP, { amount: "4200000" })]),
    ],
    [
      "one item with an unsafe amount",
      page([listed(CAP, { amount: 2 ** 53 })]),
    ],
    [
      "one item with more than the money columns hold",
      page([listed(CAP, { amount: 100000000001 })]),
    ],
    [
      "one item without a currency",
      page([listed(FAI, { currency: undefined })]),
    ],
    [
      "one item with a lower-case currency",
      page([listed(CAP, { currency: "inr" })]),
    ],
    [
      "one item with a four-letter currency",
      page([listed(CAP, { currency: "INRS" })]),
    ],
    [
      "one item with its currency as a number",
      page([listed(CAP, { currency: 356 })]),
    ],
  ])(
    "is unavailable on %s — one request, never a partial list, nothing of the upstream body",
    async (_label, fetcher) => {
      expect(
        await fetchRazorpayOrderPayments(ORDER_ID, CREDENTIALS, fetcher),
      ).toStrictEqual(UNAVAILABLE);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
});

describe("standingOf — one standing per listing, strongest first", () => {
  // The statuses as listed, the standing, and which listed payment's id is reported (none below authorised).
  it.each([
    ["failed authorized created refunded captured", "captured", 4],
    ["captured failed", "captured", 0],
    ["created failed authorized", "authorized", 2],
    ["authorized refunded", "authorized", 0],
    ["created", "in_flight", null],
    ["failed created", "in_flight", null],
    ["refunded", "in_flight", null],
    ["failed refunded", "in_flight", null],
    ["failed some_status_of_tomorrow", "in_flight", null],
    ["CAPTURED", "in_flight", null],
    ["", "clear", null],
    ["failed failed", "clear", null],
  ] as const)(
    "a listing of [%s] stands as %s",
    (statuses, standing, holder) => {
      const payments = statuses
        .split(" ")
        .filter(Boolean)
        .map((status, index) => paid(`pay_PLACEHOLDER000${index}`, status));
      expect(standingOf(found(...payments))).toStrictEqual(
        holder === null
          ? { standing }
          : { standing, paymentId: payments[holder].id },
      );
    },
  );

  it("an answer that could not be had is unavailable — never clear", () => {
    expect(standingOf(UNAVAILABLE)).toStrictEqual({ standing: "unavailable" });
  });

  it("a listing that contradicts itself about a live payment — its id again with other facts — is unavailable, never a guess", () => {
    for (const twin of [
      paid(CAP.id, "authorized"),
      paid(CAP.id, "failed"),
      paid(CAP.id, "captured", TOTAL - BigInt(1)),
      paid(CAP.id, "captured", TOTAL, "USD"),
    ]) {
      expect(standingOf(found(CAP, twin))).toStrictEqual({
        standing: "unavailable",
      });
      expect(standingOf(found(twin, CAP))).toStrictEqual({
        standing: "unavailable",
      });
    }
    // The same payment listed twice with the same facts is one payment.
    expect(standingOf(found(CAP, { ...CAP }))).toStrictEqual({
      standing: "captured",
      paymentId: CAP.id,
    });
  });
});

describe("livePaymentsOf — every distinct live payment, strongest first (finding 3)", () => {
  const AUT2 = paid("pay_PLACEHOLDERaut2", "authorized");
  const CAP2 = paid("pay_PLACEHOLDERcap2", "captured");

  it.each<[string, RazorpayPayment[], RazorpayPayment[]]>([
    ["none", [], []],
    [
      "failed, created and refunded only",
      [FAI, CRE, paid(CAP.id, "refunded")],
      [],
    ],
    ["one captured", [FAI, CAP], [CAP]],
    ["one authorised", [AUT, CRE], [AUT]],
    ["captured and authorised, in either order", [AUT, FAI, CAP], [CAP, AUT]],
    ["two captured", [CAP, CAP2], [CAP, CAP2]],
    ["two authorised", [AUT2, AUT], [AUT2, AUT]],
    [
      "all four, with the dead ones",
      [AUT, FAI, CAP2, CRE, AUT2, CAP],
      [CAP2, CAP, AUT, AUT2],
    ],
    ["the same payment twice, the same facts", [CAP, { ...CAP }], [CAP]],
  ])("%s", (_label, listing, live) => {
    expect(livePaymentsOf(listing)).toStrictEqual(live);
  });

  it("keeps each payment's observed money exactly as listed", () => {
    const short = paid("pay_PLACEHOLDERsho1", "authorized", TOTAL - BigInt(1));
    const dollars = paid("pay_PLACEHOLDERusd1", "captured", TOTAL, "USD");
    expect(livePaymentsOf([short, dollars])).toStrictEqual([dollars, short]);
  });

  it("is null for a listing that contradicts itself about a live payment", () => {
    expect(livePaymentsOf([CAP, paid(CAP.id, "authorized")])).toBeNull();
    expect(livePaymentsOf([paid(AUT.id, "failed"), AUT])).toBeNull();
    // A dead payment listed twice decides nothing about live money.
    expect(livePaymentsOf([FAI, paid(FAI.id, "created")])).toStrictEqual([]);
  });
});

describe("checkProviderPayments — the question and its durable result", () => {
  const ORDER = { paymentAttemptId: PA_ID, providerOrderId: ORDER_ID };

  function harness(outcome: OrderPaymentsOutcome) {
    const { payments: store, report } = doubles();
    const fetchPayments = vi.fn<FlowDependencies["fetchPayments"]>(
      async () => outcome,
    );
    return { store, report, fetchPayments };
  }

  it.each([
    ["captured", CAP, "capture_unverified"],
    ["authorized", AUT, "authorized_only"],
  ] as const)(
    "asks once with the stored order id and the credentials, and records the hold of a payment that is %s",
    async (standing, payment, hold) => {
      const h = harness(found(FAI, CRE, payment));
      h.store.recordProviderCheck.mockResolvedValue(holdRecord(hold));
      expect(await checkProviderPayments(ORDER, CREDENTIALS, h)).toStrictEqual({
        standing,
        paymentId: payment.id,
      });
      expect(h.fetchPayments.mock.calls).toEqual([[ORDER_ID, CREDENTIALS]]);
      expect(h.store.recordProviderCheck.mock.calls).toEqual([
        [PA_ID, [observed(payment)]],
      ]);
      expect(h.report).not.toHaveBeenCalled();
    },
  );

  it.each<[string, RazorpayPayment[], RazorpayPayment[], string]>([
    ["captured and authorised", [FAI, AUT, CAP], [CAP, AUT], "captured"],
    [
      "two captured",
      [CAP, paid("pay_PLACEHOLDERcap2", "captured")],
      [CAP, paid("pay_PLACEHOLDERcap2", "captured")],
      "captured",
    ],
    [
      "two authorised",
      [AUT, CRE, paid("pay_PLACEHOLDERaut2", "authorized")],
      [AUT, paid("pay_PLACEHOLDERaut2", "authorized")],
      "authorized",
    ],
  ])(
    "hands the database EVERY live payment in one call when the provider lists %s — never one id picked from the list",
    async (_label, listing, live, standing) => {
      const h = harness(found(...listing));
      h.store.recordProviderCheck.mockResolvedValue(
        ok({
          held: false,
          paymentStatus: "pending",
          needsReview: true,
          paymentHold: null,
        }),
      );
      expect(await checkProviderPayments(ORDER, CREDENTIALS, h)).toStrictEqual({
        standing,
        paymentId: live[0].id,
      });
      expect(h.store.recordProviderCheck.mock.calls).toEqual([
        [PA_ID, live.map(observed)],
      ]);
      expect(h.report).not.toHaveBeenCalled();
    },
  );

  it("passes the observed money through unchanged — another amount or another currency is the database's to judge (finding 4)", async () => {
    const short = paid("pay_PLACEHOLDERsho1", "authorized", TOTAL - BigInt(1));
    const dollars = paid("pay_PLACEHOLDERusd1", "captured", TOTAL, "USD");
    const h = harness(found(short, dollars));
    h.store.recordProviderCheck.mockResolvedValue(
      holdRecord("capture_unverified"),
    );
    await checkProviderPayments(ORDER, CREDENTIALS, h);
    expect(h.store.recordProviderCheck.mock.calls).toEqual([
      [
        PA_ID,
        [
          {
            id: dollars.id,
            status: "captured",
            amountPaise: TOTAL,
            currency: "USD",
          },
          {
            id: short.id,
            status: "authorized",
            amountPaise: TOTAL - BigInt(1),
            currency: "INR",
          },
        ],
      ],
    ]);
  });

  it("records nothing for a listing that contradicts itself about a live payment: unavailable", async () => {
    const h = harness(found(CAP, paid(CAP.id, "authorized")));
    expect(await checkProviderPayments(ORDER, CREDENTIALS, h)).toStrictEqual({
      standing: "unavailable",
    });
    expect(h.store.recordProviderCheck).not.toHaveBeenCalled();
  });

  it.each([
    "unavailable",
    "attempt_not_found",
    "payment_conflict",
    "state_conflict",
    "invalid_request",
  ] satisfies PaymentRefusal[])(
    "a hold that could not be written (%s) is not known: unavailable, with one sanitised report",
    async (refusal) => {
      const h = harness(found(CAP));
      h.store.recordProviderCheck.mockResolvedValue({ ok: false, refusal });
      expect(await checkProviderPayments(ORDER, CREDENTIALS, h)).toStrictEqual({
        standing: "unavailable",
      });
      expect(h.store.recordProviderCheck).toHaveBeenCalledTimes(1);
      expect(h.report).toHaveBeenCalledTimes(1);
      const [message] = h.report.mock.calls[0];
      expect(message).toContain(refusal);
      for (const id of [PA_ID, ORDER_ID, CAP.id, ...Object.values(CREDENTIALS)])
        expect(message).not.toContain(id);
    },
  );

  it.each([
    ["no payment", found(), "clear"],
    ["failed payments only", found(FAI), "clear"],
    ["a payment in flight", found(FAI, CRE), "in_flight"],
    ["no usable answer", UNAVAILABLE, "unavailable"],
  ] as const)("records nothing for %s", async (_label, outcome, standing) => {
    const h = harness(outcome);
    expect(await checkProviderPayments(ORDER, CREDENTIALS, h)).toStrictEqual({
      standing,
    });
    expect(h.fetchPayments).toHaveBeenCalledTimes(1);
    expect(h.store.recordProviderCheck).not.toHaveBeenCalled();
    expect(h.report).not.toHaveBeenCalled();
  });
});

let d: ReturnType<typeof doubles>;
beforeEach(() => {
  d = doubles();
});

const resume = () => resumeCheckout({ attempt_key: KEY }, CONTEXT, d.deps);
const submit = () => submitCheckout(SUBMISSION, CONTEXT, d.deps);
const providerLists = (...payments: RazorpayPayment[]) =>
  d.fetchPayments.mockResolvedValue(found(...payments));
/** The provider half answered by the REAL read over a doubled fetch. */
const providerAnswers = (fetcher: typeof fetch) =>
  d.fetchPayments.mockImplementation((id, credentials) =>
    fetchRazorpayOrderPayments(id, credentials, fetcher),
  );
const orderReads = (answer: PaymentResult<ReturnState | null>) =>
  d.payments.returnState.mockResolvedValue(answer);
/** The attempt as its key finds it — in step with what the order's detail says. */
const attemptIs = (order: ReturnState) =>
  d.store.attemptState.mockResolvedValue(
    ok({
      ...LINKED,
      paymentStatus: order.paymentStatus,
      needsReview: order.needsReview,
    }),
  );

/** The hold is written, and the order then reads as under review on it (with the payments on record). */
function holdIsRecorded(hold: PaymentHold, some: Counts = {}) {
  d.payments.recordProviderCheck.mockResolvedValue(holdRecord(hold));
  orderReads(ok(review(hold, some)));
}
/** A captured payment is listed and its hold is refused. */
function holdIsRefused() {
  providerLists(CAP);
  d.payments.recordProviderCheck.mockResolvedValue(HOLD_REFUSED);
}

/** No provider order was created, looked up, claimed, linked or closed: the retry rule starts nothing. */
function expectNothingStarted() {
  expect(d.createOrder).not.toHaveBeenCalled();
  expect(d.findOrders).not.toHaveBeenCalled();
  expect(d.store.claimProviderCreate).not.toHaveBeenCalled();
  expect(d.store.linkProviderOrder).not.toHaveBeenCalled();
  expect(d.store.closeProviderCreate).not.toHaveBeenCalled();
}

function expectProviderNotAsked() {
  expect(d.fetchPayments).not.toHaveBeenCalled();
  expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
}

/** Not a launch, and nothing a payment window could be opened with. */
function expectNoLaunch(result: CheckoutActionResult) {
  expect(result).not.toHaveProperty("launch");
  const text = JSON.stringify(result);
  for (const launchValue of [ORDER_ID, CONFIG.razorpayKeyId, "4200000"])
    expect(text).not.toContain(launchValue);
  expectNothingStarted();
}

describe("the retry rule — a linked, pending, unexpired order", () => {
  it.each([
    ["no payment", []],
    ["only failed payments", [FAI, paid("pay_PLACEHOLDERfai2", "failed")]],
  ])(
    "opens the window again when the provider lists %s: the same launch data, nothing recorded",
    async (_label, payments) => {
      providerLists(...payments);
      orderReads(ok(orderRead()));
      expect(await resume()).toStrictEqual(LAUNCH);
      expect(d.fetchPayments.mock.calls).toEqual([[ORDER_ID, CREDENTIALS]]);
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      // The one read that follows a clear answer: is a verified report of a payment on record for the order?
      expect(d.payments.returnState.mock.calls).toEqual([
        [attemptHash(KEY), null],
      ]);
      expectNothingStarted();
    },
  );

  it.each<[string, number]>([
    ["no payment", 0],
    ["a payment past its deadline", -60 * 1000],
  ])(
    "a payment reported by a verified return is never offered again, though the provider lists %s: confirming, with its link",
    async (_label, remaining) => {
      d.store.attemptState.mockResolvedValue(
        ok({ ...LINKED, expiresAt: new Date(NOW.getTime() + remaining) }),
      );
      providerLists();
      orderReads(ok(orderRead({ payments: counts({ reported: 1 }) })));
      const result = await resume();
      expect(result).toStrictEqual(confirming(ORDER_PATH));
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      expectNoLaunch(result);
    },
  );

  it("a clear answer is judged by the order's read made after the provider's — its deadline and its time, never the attempt read's before both", async () => {
    providerLists(FAI);
    // The provider read took a while: the database's own clock has moved on by 20 seconds.
    const later = new Date(NOW.getTime() + 20 * 1000);
    orderReads(ok(orderRead({ serverTime: later })));
    const result = await resume();
    expect(result).toStrictEqual({
      status: "launch",
      launch: { ...LAUNCH.launch, expires_in_ms: 60 * 60 * 1000 - 20 * 1000 },
    });
    // The deadline passed while the provider was asked: "expired", never a launch.
    d.fetchPayments.mockClear();
    orderReads(
      ok(orderRead({ serverTime: new Date(EXPIRES_AT.getTime() + 1) })),
    );
    expect(await resume()).toStrictEqual({ status: "expired" });
  });

  it.each<[string, ReturnState, CheckoutActionResult]>([
    ["confirmed meanwhile", CONFIRMED_ORDER, confirmed(ORDER_PATH)],
    ["put on a hold meanwhile", review("capture_unverified"), confirming(null)],
    [
      "provider review committed while an older clear listing was in flight",
      review(null),
      confirming(null),
    ],
    // Finding 1: a review beside a payment on record is a payment being checked, never "held".
    [
      "flagged meanwhile beside a captured payment",
      review(null, { captured: 1 }),
      confirming(ORDER_PATH),
    ],
    ["with no deadline", orderRead({ expiresAt: null }), HELD],
    // Finding 5: an order whose fulfilment no longer awaits the payment is never payable — nor "expired".
    ["cancelled meanwhile", orderRead({ fulfilmentStatus: "cancelled" }), HELD],
    [
      "put on a fulfilment hold meanwhile",
      orderRead({ fulfilmentStatus: "on_hold" }),
      HELD,
    ],
    [
      "cancelled, and past its deadline",
      orderRead({
        fulfilmentStatus: "cancelled",
        serverTime: new Date(EXPIRES_AT.getTime() + 1),
      }),
      HELD,
    ],
  ])(
    "a clear provider answer for an order %s is what the order now is — never a launch",
    async (_label, order, expected) => {
      providerLists();
      orderReads(ok(order));
      const result = await resume();
      expect(result).toStrictEqual(expected);
      expectNoLaunch(result);
    },
  );

  it.each<[string, PaymentResult<ReturnState | null>]>([
    ["refused", { ok: false, refusal: "unavailable" }],
    ["empty", ok(null)],
  ])(
    "a clear provider answer whose order then reads %s is uncertain — no launch on an order that cannot be read",
    async (_label, answer) => {
      providerLists(FAI);
      orderReads(answer);
      const result = await resume();
      expect(result).toStrictEqual(UNCERTAIN);
      expectNoLaunch(result);
    },
  );

  it.each([
    ["captured", CAP, "capture_unverified"],
    ["authorized", AUT, "authorized_only"],
  ] as const)(
    "a payment that is %s at the provider is no launch: the hold is recorded, the order is read, the answer is confirming without a link",
    async (status, payment, hold) => {
      providerLists(FAI, payment);
      holdIsRecorded(hold);
      const result = await resume();
      // No verified signature stands on record (the provider's listing is not one): the link stays on the server.
      expect(result).toStrictEqual(confirming(null));
      expect(d.payments.recordProviderCheck.mock.calls).toEqual([
        [PA_ID, [observed(payment)]],
      ]);
      // The read carries no payment id: the provider's listing is never recorded as a verified return.
      expect(d.payments.returnState.mock.calls).toEqual([
        [attemptHash(KEY), null],
      ]);
      const order = [
        d.fetchPayments,
        d.payments.recordProviderCheck,
        d.payments.returnState,
      ].map((mock) => mock.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(d.deriveToken).not.toHaveBeenCalled();
      expectNoLaunch(result);
    },
  );

  it.each<[string, Counts, string | null]>([
    ["reported by a verified return", { reported: 1 }, ORDER_PATH],
    ["authorised by a signed event", { authorized: 1 }, ORDER_PATH],
    ["captured by a signed event", { captured: 1 }, ORDER_PATH],
    ["failed, and no other", { failed: 1 }, null],
  ])(
    "gives the order's link with confirming only when a verified payment stands on record (%s)",
    async (_label, some, orderPath) => {
      providerLists(CAP);
      holdIsRecorded("capture_unverified", some);
      const result = await resume();
      expect(result).toStrictEqual(confirming(orderPath));
      expect(d.deriveToken.mock.calls).toEqual(
        orderPath === null ? [] : [[CONFIG.orderTokenSecret, SALT]],
      );
      expectNoLaunch(result);
    },
  );

  it.each<[string, () => unknown]>([
    ['a payment still "created"', () => providerLists(CRE)],
    ["a failed payment beside one in flight", () => providerLists(FAI, CRE)],
    ["a refunded payment", () => providerLists(paid(CAP.id, "refunded"))],
    ["a provider timeout", () => providerAnswers(timedOut())],
    ["a provider 503", () => providerAnswers(upstreamError(503))],
    ["a listing that fills the page", () => providerAnswers(page(many(100)))],
    [
      "a listing that names another order's payment",
      () => providerAnswers(page([listed(FAI, { order_id: OTHER_ORDER })])),
    ],
  ])(
    "answers uncertain on %s: no launch, nothing recorded, nothing read",
    async (_label, arrange) => {
      arrange();
      const result = await resume();
      expect(result).toStrictEqual(UNCERTAIN);
      expect(d.fetchPayments).toHaveBeenCalledTimes(1);
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      expect(d.payments.returnState).not.toHaveBeenCalled();
      expectNoLaunch(result);
    },
  );

  it("answers uncertain when a captured payment is known and its hold could not be written — the order is not read as settled", async () => {
    holdIsRefused();
    const result = await resume();
    expect(result).toStrictEqual(UNCERTAIN);
    expect(d.payments.returnState).not.toHaveBeenCalled();
    expect(d.report).toHaveBeenCalledTimes(1);
    expectNoLaunch(result);
  });

  it.each<[string, PaymentResult<ReturnState | null>, CheckoutActionResult]>([
    ["refused", { ok: false, refusal: "unavailable" }, UNCERTAIN],
    ["empty", ok(null), UNCERTAIN],
    [
      "of an order confirmed meanwhile",
      ok(CONFIRMED_ORDER),
      confirmed(ORDER_PATH),
    ],
    ["of an order expired meanwhile", ok(EXPIRED_ORDER), confirming(null)],
  ])(
    "after a recorded hold, a read that is %s is still no launch",
    async (_label, answer, expected) => {
      providerLists(CAP);
      holdIsRecorded("capture_unverified");
      orderReads(answer);
      const result = await resume();
      expect(result).toStrictEqual(expected);
      expect(d.payments.recordProviderCheck).toHaveBeenCalledTimes(1);
      expectNoLaunch(result);
    },
  );

  it("is unavailable, with a sanitised report, when the payments adapter cannot be made — the provider is not asked", async () => {
    d.paymentsFactory.mockReturnValue(null);
    const result = await resume();
    expect(result).toStrictEqual({ status: "unavailable" });
    expectProviderNotAsked();
    expect(d.report.mock.calls).toEqual([
      ["[checkout] privileged client unavailable"],
    ]);
    expectNoLaunch(result);
  });

  it.each<[string, PaymentResult<ReturnState | null> | "no adapter"]>([
    ["refused", { ok: false, refusal: "unavailable" }],
    ["empty", ok(null)],
    ["impossible (no payments adapter)", "no adapter"],
  ])(
    "a pending, flagged order whose detail cannot be read is uncertain — it may be on a hold; a captured order also stays blocked (%s)",
    async (_label, answer) => {
      const arrange = () => {
        if (answer === "no adapter") d.paymentsFactory.mockReturnValue(null);
        else orderReads(answer);
      };
      // Pending and flagged: a hold — a payment known and being confirmed — cannot be ruled out.
      attemptIs(review("capture_unverified"));
      arrange();
      const pending = await resume();
      expect(pending).toStrictEqual(UNCERTAIN);
      expectProviderNotAsked();
      expectNoLaunch(pending);
      // No longer pending: nothing can be paid for there, whatever the detail says.
      attemptIs(orderRead({ paymentStatus: "captured" }));
      arrange();
      expect(await resume()).toStrictEqual(UNCERTAIN);
    },
  );

  it("answers two resumes alike while a payment is captured and unverified: both confirming, neither a launch, each asked anew", async () => {
    providerLists(CAP);
    holdIsRecorded("capture_unverified");
    const results = await Promise.all([resume(), resume()]);
    expect(results).toStrictEqual([confirming(null), confirming(null)]);
    results.forEach(expectNoLaunch);
    // No standing is kept in memory: each request asks the provider and records the same hold.
    expect(d.fetchPayments).toHaveBeenCalledTimes(2);
    expect(d.payments.recordProviderCheck.mock.calls).toEqual([
      [PA_ID, [observed(CAP)]],
      [PA_ID, [observed(CAP)]],
    ]);
  });

  it("asks the provider when the same submission is sent again for an order that is already linked", async () => {
    d.store.createPendingOrder.mockResolvedValue(
      ok({ ...LINKED, replayed: true }),
    );
    providerLists(AUT);
    holdIsRecorded("authorized_only");
    const result = await submit();
    expect(result).toStrictEqual(confirming(null));
    expect(d.fetchPayments.mock.calls).toEqual([[ORDER_ID, CREDENTIALS]]);
    expect(d.payments.recordProviderCheck.mock.calls).toEqual([
      [PA_ID, [observed(AUT)]],
    ]);
    expectNoLaunch(result);
  });
});

describe("the retry rule — when the provider is not asked", () => {
  it("launches a brand-new order straight after its link: no payment can exist for it yet", async () => {
    expect(await submit()).toStrictEqual(LAUNCH);
    expect(d.store.linkProviderOrder).toHaveBeenCalledTimes(1);
    expectProviderNotAsked();
    expect(d.paymentsFactory).not.toHaveBeenCalled();
  });

  it.each([
    ["at its deadline", 0],
    ["past its deadline", -60 * 1000],
  ])(
    "answers expired for an order %s only after the provider has said that no payment for it is live",
    async (_label, remaining) => {
      d.store.attemptState.mockResolvedValue(
        ok({ ...LINKED, expiresAt: new Date(NOW.getTime() + remaining) }),
      );
      providerLists(FAI);
      orderReads(ok(orderRead()));
      expect(await resume()).toStrictEqual({ status: "expired" });
      expect(d.fetchPayments.mock.calls).toEqual([[ORDER_ID, CREDENTIALS]]);
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      expectNothingStarted();
    },
  );

  it.each([
    ["captured", CAP, "capture_unverified"],
    ["authorized", AUT, "authorized_only"],
  ] as const)(
    "past its deadline, a payment %s at the provider is held and said to be confirming — never 'the time has passed'",
    async (status, payment, hold) => {
      d.store.attemptState.mockResolvedValue(
        ok({ ...LINKED, expiresAt: new Date(NOW.getTime() - 60 * 1000) }),
      );
      providerLists(payment);
      holdIsRecorded(hold);
      const result = await resume();
      expect(result).toStrictEqual(confirming(null));
      expect(d.payments.recordProviderCheck.mock.calls).toEqual([
        [PA_ID, [observed(payment)]],
      ]);
      expectNoLaunch(result);
    },
  );

  it.each<[string, () => unknown]>([
    ['a payment still "created"', () => providerLists(CRE)],
    ["a provider timeout", () => providerAnswers(timedOut())],
  ])(
    "past its deadline, %s is uncertain — never 'the time has passed', and the attempt is kept",
    async (_label, arrange) => {
      d.store.attemptState.mockResolvedValue(
        ok({ ...LINKED, expiresAt: new Date(NOW.getTime() - 60 * 1000) }),
      );
      arrange();
      const result = await resume();
      expect(result).toStrictEqual(UNCERTAIN);
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      expectNoLaunch(result);
    },
  );

  it.each<[string, ReturnState, CheckoutActionResult]>([
    ["a confirmed order", CONFIRMED_ORDER, confirmed(ORDER_PATH)],
    ["an order on a hold", review("capture_unverified"), confirming(null)],
    [
      "an order on a hold with that payment on record",
      review("authorized_only", { authorized: 1 }),
      confirming(ORDER_PATH),
    ],
    // Finding 1: under review beside a payment on record — a capture stored after the deadline (late_capture), an
    // authorised or a reported one — the order is being checked: its page, never a usable form.
    [
      "an order under review beside a captured payment (a late capture)",
      review(null, { captured: 1 }),
      confirming(ORDER_PATH),
    ],
    [
      "an order under review beside an authorised payment",
      review(null, { authorized: 1 }),
      confirming(ORDER_PATH),
    ],
    [
      "an order under review beside a reported payment",
      review(null, { reported: 1 }),
      confirming(ORDER_PATH),
    ],
    ["a failed order", orderRead({ paymentStatus: "failed" }), HELD],
    [
      "a failed order that still carries a hold",
      { ...review("capture_unverified"), paymentStatus: "failed" },
      HELD,
    ],
  ])(
    "%s says what it is — the order is read once, the provider is not asked",
    async (_label, order, expected) => {
      attemptIs(order);
      orderReads(ok(order));
      const result = await resume();
      expect(result).toStrictEqual(expected);
      expect(d.payments.returnState.mock.calls).toEqual([
        [attemptHash(KEY), null],
      ]);
      expectProviderNotAsked();
      expectNoLaunch(result);
    },
  );

  // S1.8: the expiry job closed it. A payment can still have reached Razorpay since, so the provider is asked first.
  it("an expired order is asked about once more, and only then may the customer start again", async () => {
    attemptIs(EXPIRED_ORDER);
    orderReads(ok(EXPIRED_ORDER));
    providerLists(FAI);
    const result = await resume();
    expect(result).toStrictEqual({ status: "expired" });
    expect(d.fetchPayments).toHaveBeenCalledTimes(1);
    expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
    expectNoLaunch(result);
  });

  // Under review without a hold or a payment on record, an order whose attempt was never linked (an S1.6 anomaly
  // closed for a person — a link conflict, a credentials refusal) has no provider order to ask about: held. The same
  // review on a linked attempt blocks payment even when its provider listing is empty.
  it.each<[string, Partial<AttemptState>]>([
    [
      "closed unknown",
      { providerOrderState: "unknown", providerOrderId: null },
    ],
    ["closed failed", { providerOrderState: "failed", providerOrderId: null }],
  ])(
    "an order under review without a hold or a payment on record, its attempt %s, is held — the order is read once, the provider is not asked",
    async (_label, attempt) => {
      d.store.attemptState.mockResolvedValue(
        ok({ ...LINKED, ...attempt, needsReview: true }),
      );
      orderReads(ok(review(null)));
      const result = await resume();
      expect(result).toStrictEqual(HELD);
      expect(d.payments.returnState.mock.calls).toEqual([
        [attemptHash(KEY), null],
      ]);
      expectProviderNotAsked();
      expectNoLaunch(result);
    },
  );

  it.each<[string, () => unknown]>([
    ["cannot be made", () => d.paymentsFactory.mockReturnValue(null)],
    ["refuses", () => d.payments.returnState.mockImplementation(refuse)],
    ["knows no such attempt", () => orderReads(ok(null))],
  ])(
    "keeps a captured order blocked when the payments adapter %s",
    async (_label, arrange) => {
      attemptIs(CONFIRMED_ORDER);
      arrange();
      const result = await resume();
      expect(result).toStrictEqual(UNCERTAIN);
      expectProviderNotAsked();
      expectNoLaunch(result);
    },
  );

  it("answers confirmed, not a second order, when the same submission is sent again after the order was confirmed", async () => {
    d.store.createPendingOrder.mockResolvedValue(
      ok({ ...LINKED, paymentStatus: "captured", replayed: true }),
    );
    orderReads(ok(CONFIRMED_ORDER));
    const result = await submit();
    expect(result).toStrictEqual(confirmed(ORDER_PATH));
    expectProviderNotAsked();
    expectNoLaunch(result);
  });
});

describe("a review beside money is a payment being checked — never a usable form (the review of 2026-11-26, findings 1, 3 and 4)", () => {
  it("a direct reload, before and after a late capture: both answers lead to the order's page, never to a form that can pay again", async () => {
    // The order page's provider check held a reported payment; its signed capture is stored after the deadline: the
    // finalizer records it captured, flags the order and drops the hold (0005: late_capture).
    for (const order of [
      review("capture_unverified", { reported: 1 }),
      review(null, { captured: 1 }),
    ]) {
      d = doubles();
      attemptIs(order);
      orderReads(ok(order));
      const result = await resume();
      expect(result).toStrictEqual(confirming(ORDER_PATH));
      // What the checkout page does with it on load: it leaves for the order's page — no notice beside a form.
      expect(resumeStep(result)).toStrictEqual({
        do: "order",
        path: ORDER_PATH,
      });
      expectProviderNotAsked();
      expectNoLaunch(result);
      expect(d.store.createPendingOrder).not.toHaveBeenCalled();
    }
  });

  it("without a link it can give (an order issued under another order-link secret), it is still 'being confirmed' — no pay button", async () => {
    d.deriveToken.mockImplementation(deriveConfirmationToken);
    const issuedElsewhere = deriveConfirmationToken("E".repeat(43), SALT);
    const order = {
      ...review(null, { captured: 1 }),
      tokenHash: sha256(issuedElsewhere),
    };
    attemptIs(order);
    orderReads(ok(order));
    const result = await resume();
    expect(result).toStrictEqual(confirming(null));
    expect(resumeStep(result)).toMatchObject({
      do: "notice",
      notice: { id: "confirming" },
      forget: false,
      block: true,
    });
    expectNoLaunch(result);
  });

  it("a relaunch whose provider check finds a review already standing beside a captured payment answers confirming with its link", async () => {
    providerLists(CAP);
    d.payments.recordProviderCheck.mockResolvedValue(
      ok({
        held: false,
        paymentStatus: "pending",
        needsReview: true,
        paymentHold: null,
      }),
    );
    orderReads(ok(review(null, { captured: 1 })));
    const result = await resume();
    expect(result).toStrictEqual(confirming(ORDER_PATH));
    expectNoLaunch(result);
  });

  it.each<[string, RazorpayPayment[]]>([
    ["two live payments", [CAP, AUT]],
    [
      "one authorised payment for one paisa less",
      [paid("pay_PLACEHOLDERsho1", "authorized", TOTAL - BigInt(1))],
    ],
    [
      "one captured payment in another currency",
      [paid("pay_PLACEHOLDERusd1", "captured", TOTAL, "USD")],
    ],
  ])(
    "a relaunch that finds %s records them all and answers confirming — the review the check raised is never 'held' beside a form",
    async (_label, listing) => {
      providerLists(FAI, ...listing);
      // What 0006 answers for such a listing: a review no capture clears — the flag without a hold.
      d.payments.recordProviderCheck.mockResolvedValue(
        ok({
          held: false,
          paymentStatus: "pending",
          needsReview: true,
          paymentHold: null,
        }),
      );
      // No verified signature stands on record: the provider check's rows are known, not verified.
      orderReads(ok(review(null)));
      const result = await resume();
      expect(result).toStrictEqual(confirming(null));
      expect(d.payments.recordProviderCheck.mock.calls).toEqual([
        [PA_ID, livePaymentsOf(listing)?.map(observed)],
      ]);
      expect(resumeStep(result)).toMatchObject({ do: "notice", block: true });
      expectNoLaunch(result);
    },
  );

  it.each([review(null), review(null, { failed: 1 })])(
    "a linked review with no verified live rows stays blocked on reload",
    async (left) => {
      attemptIs(left);
      orderReads(ok(left));
      providerLists(FAI);
      const result = await resume();
      expect(result).toStrictEqual(confirming(null));
      expect(resumeStep(result)).toMatchObject({
        do: "notice",
        block: true,
        forget: false,
      });
      expect(d.fetchPayments).not.toHaveBeenCalled();
      expect(d.payments.recordProviderCheck).not.toHaveBeenCalled();
      expect(d.store.createPendingOrder).not.toHaveBeenCalled();
      expect(d.deriveToken).not.toHaveBeenCalled();
    },
  );

  it("an expired order the provider shows a payment for is confirming — never a second start", async () => {
    providerLists(CAP, AUT);
    d.payments.recordProviderCheck.mockResolvedValue(
      ok({
        held: false,
        paymentStatus: "expired",
        needsReview: false,
        paymentHold: null,
      }),
    );
    orderReads(ok(EXPIRED_ORDER));
    const result = await resume();
    expect(result).toStrictEqual(confirming(null));
    expect(resumeStep(result)).toMatchObject({ do: "notice", block: true });
    expectNoLaunch(result);
  });
});

// The independent review's round 5, finding 1: once a payment's signed failure and its verified return are both on
// record — in either arrival order — 0009 leaves the order pending, flagged payment_state_conflict, with that payment's
// row `failed`, so its counts show no verified payment. The return's own record (0010) is the evidence a reload reads.
describe("a verified return on record — the order's link on every later read (the independent review's round 5, finding 1)", () => {
  /** What 0009 leaves either way (tests/integration/payments.test.ts → "0010 — …" reads it on TEST). */
  const FLAGGED_FAILED = review(null, { failed: 1 });
  let token = "";
  let path = "";
  beforeEach(() => {
    // The REAL derivation over the order's own salt: the link is the order's original one, not a double's constant.
    d.deriveToken.mockImplementation(deriveConfirmationToken);
    token = deriveConfirmationToken(CONFIG.orderTokenSecret, SALT);
    path = `/order/${token}`;
  });
  /** The order as issued: its stored hash is the real token's. */
  const issued = (order: ReturnState): ReturnState => ({
    ...order,
    tokenHash: sha256(token),
  });
  const evidence = (answer: PaymentResult<boolean | null>) =>
    d.payments.returnVerified.mockResolvedValue(answer);

  it("a reload after the return and the failure, in either arrival order, answers confirming with the order's original link — one read of each, the provider not asked", async () => {
    attemptIs(FLAGGED_FAILED);
    orderReads(ok(issued(FLAGGED_FAILED)));
    evidence(ok(true));
    const result = await resume();
    expect(result).toStrictEqual(confirming(path));
    expect(d.payments.returnState.mock.calls).toEqual([
      [attemptHash(KEY), null],
    ]);
    expect(d.payments.returnVerified.mock.calls).toEqual([[attemptHash(KEY)]]);
    // The page then leaves for the order's own page, which shows it being confirmed (a review).
    expect(resumeStep(result)).toMatchObject({ do: "order", path });
    expectProviderNotAsked();
    expectNoLaunch(result);
    expect(d.report).not.toHaveBeenCalled();
  });

  it("the same submission sent again answers the same — confirming with the link, nothing created", async () => {
    d.store.createPendingOrder.mockResolvedValue(
      ok({ ...LINKED, needsReview: true, replayed: true }),
    );
    orderReads(ok(issued(FLAGGED_FAILED)));
    evidence(ok(true));
    const result = await submit();
    expect(result).toStrictEqual(confirming(path));
    expectNoLaunch(result);
  });

  it("a failed webhook alone leaves the order payable: a reload offers the payment again — no link, no evidence asked", async () => {
    const failedAlone = orderRead({ payments: counts({ failed: 1 }) });
    attemptIs(failedAlone);
    orderReads(ok(issued(failedAlone)));
    providerLists(FAI);
    const result = await resume();
    expect(result).toStrictEqual(LAUNCH);
    expect(result).not.toHaveProperty("order_path");
    expect(d.payments.returnVerified).not.toHaveBeenCalled();
    expect(d.deriveToken).not.toHaveBeenCalled();
  });

  it("under review with no verified return on record — a provider-check hold, then that payment's signed failure, leaves the same counts and flag — confirming without a link", async () => {
    attemptIs(FLAGGED_FAILED);
    orderReads(ok(issued(FLAGGED_FAILED)));
    evidence(ok(false));
    const result = await resume();
    expect(result).toStrictEqual(confirming(null));
    expect(d.payments.returnVerified.mock.calls).toEqual([[attemptHash(KEY)]]);
    expect(d.deriveToken).not.toHaveBeenCalled();
    expect(resumeStep(result)).toMatchObject({ do: "notice", block: true });
    expect(d.report).not.toHaveBeenCalled();
  });

  it("never bypasses the token check on a reload: a verified return on record, the order issued under another order-link secret — no link, and no dead one", async () => {
    const elsewhere = deriveConfirmationToken("E".repeat(43), SALT);
    attemptIs(FLAGGED_FAILED);
    orderReads(ok({ ...FLAGGED_FAILED, tokenHash: sha256(elsewhere) }));
    evidence(ok(true));
    const result = await resume();
    expect(result).toStrictEqual(confirming(null));
    expect(d.payments.returnVerified).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(elsewhere);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it.each<[string, PaymentResult<boolean | null>, string]>([
    [
      "the read is refused",
      { ok: false, refusal: "unavailable" },
      "[checkout] return evidence unread (unavailable)",
    ],
    [
      "the read finds no attempt",
      ok(null),
      "[checkout] return evidence missing",
    ],
  ])(
    "gives no link, and says why in a code, when %s",
    async (_label, answer, code) => {
      attemptIs(FLAGGED_FAILED);
      orderReads(ok(issued(FLAGGED_FAILED)));
      evidence(answer);
      expect(await resume()).toStrictEqual(confirming(null));
      expect(d.deriveToken).not.toHaveBeenCalled();
      expect(d.report.mock.calls).toEqual([[code]]);
    },
  );

  it("a review a person has cleared is offered a payment again — the evidence is never asked for a launch (an audit row is permanent)", async () => {
    const cleared = orderRead({ payments: counts({ failed: 1 }) });
    attemptIs(cleared);
    orderReads(ok(issued(cleared)));
    providerLists(FAI);
    evidence(ok(true));
    expect(await resume()).toStrictEqual(LAUNCH);
    expect(d.payments.returnVerified).not.toHaveBeenCalled();
  });

  it("an order flagged between the attempt read and the read after the provider's clear answer gives the link from the evidence", async () => {
    attemptIs(orderRead());
    orderReads(ok(issued(FLAGGED_FAILED)));
    providerLists();
    evidence(ok(true));
    const result = await resume();
    expect(result).toStrictEqual(confirming(path));
    expect(d.fetchPayments).toHaveBeenCalledTimes(1);
    expectNoLaunch(result);
  });

  it("an order the provider shows a live payment for, still under no review once read, takes its link from the evidence too", async () => {
    providerLists(CAP);
    d.payments.recordProviderCheck.mockResolvedValue(
      ok({
        held: false,
        paymentStatus: "pending",
        needsReview: false,
        paymentHold: null,
      }),
    );
    orderReads(ok(issued(orderRead({ payments: counts({ failed: 1 }) }))));
    evidence(ok(true));
    expect(await resume()).toStrictEqual(confirming(path));
    evidence(ok(false));
    expect(await resume()).toStrictEqual(confirming(null));
  });

  it("an order the provider shows a live payment for, flagged by the time it is read, takes its link from the evidence — read once", async () => {
    providerLists(CAP);
    d.payments.recordProviderCheck.mockResolvedValue(
      ok({
        held: false,
        paymentStatus: "pending",
        needsReview: true,
        paymentHold: null,
      }),
    );
    orderReads(ok(issued(FLAGGED_FAILED)));
    evidence(ok(true));
    const result = await resume();
    expect(result).toStrictEqual(confirming(path));
    expect(d.payments.returnVerified).toHaveBeenCalledTimes(1);
    expectNoLaunch(result);
  });

  it.each<[string, ReturnState]>([
    ["a confirmed order", CONFIRMED_ORDER],
    ["a payment reported by a verified return", review(null, { reported: 1 })],
    ["a payment authorised by a signed event", review(null, { authorized: 1 })],
  ])(
    "gives the link and asks for no evidence when the counts already show a signal (%s)",
    async (_label, order) => {
      attemptIs(order);
      orderReads(ok(issued(order)));
      expect(await resume()).toMatchObject({ order_path: path });
      expect(d.payments.returnVerified).not.toHaveBeenCalled();
    },
  );

  it("asks for no evidence on an ordinary relaunch, nor for an attempt that was never linked", async () => {
    attemptIs(orderRead());
    orderReads(ok(issued(orderRead())));
    providerLists();
    expect(await resume()).toStrictEqual(LAUNCH);
    d.store.attemptState.mockResolvedValue(
      ok({
        ...LINKED,
        providerOrderState: "failed",
        providerOrderId: null,
        needsReview: true,
      }),
    );
    orderReads(ok(issued(review(null, { failed: 1 }))));
    expect(await resume()).toStrictEqual(HELD);
    expect(d.payments.returnVerified).not.toHaveBeenCalled();
  });

  // Under review and expired: the expiry job (S1.8) closed the order, and a payment for it was reported afterwards.
  // A verified return on record stands there for a payment the customer made, as a reported payment already does.
  describe("an order under review that is no longer pending", () => {
    const EXPIRED_FLAGGED = orderRead({
      paymentStatus: "expired",
      needsReview: true,
      payments: counts({ failed: 1 }),
    });

    it("with a verified return on record is confirming, with its link — the evidence read once for the answer and the link", async () => {
      attemptIs(EXPIRED_FLAGGED);
      orderReads(ok(issued(EXPIRED_FLAGGED)));
      evidence(ok(true));
      expect(await resume()).toStrictEqual(confirming(path));
      expect(d.payments.returnVerified).toHaveBeenCalledTimes(1);
      expectProviderNotAsked();
    });

    it("with none is confirming without a link — a payment may be there, so no second start", async () => {
      attemptIs(EXPIRED_FLAGGED);
      orderReads(ok(issued(EXPIRED_FLAGGED)));
      evidence(ok(false));
      const result = await resume();
      expect(result).toStrictEqual(confirming(null));
      expect(resumeStep(result)).toMatchObject({ do: "notice", block: true });
    });

    it("whose evidence cannot be read is confirming without a link — never held beside a usable form", async () => {
      attemptIs(EXPIRED_FLAGGED);
      orderReads(ok(issued(EXPIRED_FLAGGED)));
      evidence({ ok: false, refusal: "unavailable" });
      const result = await resume();
      expect(result).toStrictEqual(confirming(null));
      expect(resumeStep(result)).toMatchObject({ do: "notice", block: true });
      expect(d.report).toHaveBeenCalledWith(
        "[checkout] return evidence unread (unavailable)",
      );
    });
  });
});

describe("the order's link — only the token the order was issued with", () => {
  async function confirmedWith(overrides: Partial<ReturnState>) {
    attemptIs(CONFIRMED_ORDER);
    orderReads(ok({ ...CONFIRMED_ORDER, ...overrides }));
    return resume();
  }

  it("gives the link when the token derived with this deployment's secret hashes to the stored hash", async () => {
    d.deriveToken.mockImplementation(deriveConfirmationToken);
    const token = deriveConfirmationToken(CONFIG.orderTokenSecret, SALT);
    expect(await confirmedWith({ tokenHash: sha256(token) })).toStrictEqual(
      confirmed(`/order/${token}`),
    );
    expect(d.deriveToken.mock.calls).toEqual([[CONFIG.orderTokenSecret, SALT]]);
  });

  it("gives no link — and no dead one — when the order was issued under another order-link secret", async () => {
    d.deriveToken.mockImplementation(deriveConfirmationToken);
    const issuedElsewhere = deriveConfirmationToken("E".repeat(43), SALT);
    const result = await confirmedWith({ tokenHash: sha256(issuedElsewhere) });
    expect(result).toStrictEqual(confirmed(null));
    expect(JSON.stringify(result)).not.toContain(issuedElsewhere);
  });

  it.each([
    ["the salt is missing", { tokenSalt: null }],
    ["the hash is missing", { tokenHash: null }],
  ])("gives no link, and derives nothing, when %s", async (_label, missing) => {
    expect(await confirmedWith(missing)).toStrictEqual(confirmed(null));
    expect(d.deriveToken).not.toHaveBeenCalled();
  });

  it("gives no link when the token cannot be derived — the order is still answered, and nothing is logged", async () => {
    d.deriveToken.mockImplementation(() => {
      throw new RangeError("not a token salt");
    });
    expect(await confirmedWith({})).toStrictEqual(confirmed(null));
    expect(d.report).not.toHaveBeenCalled();
  });
});

describe("what leaves the server", () => {
  it("carries no secret, attempt key, token salt or hash, customer detail or upstream body in any answer or report", async () => {
    const scenarios: Array<[CheckoutActionResult["status"], () => unknown]> = [
      // A captured payment, its hold recorded, a verified payment on record: the one answer that carries the link.
      [
        "confirming",
        () => {
          providerLists(CAP);
          holdIsRecorded("capture_unverified", { reported: 1 });
        },
      ],
      // A captured payment whose hold was refused: one report.
      ["uncertain", holdIsRefused],
      // The real read: an upstream error body, then a listing that carries the customer's details.
      ["uncertain", () => providerAnswers(upstreamError(500))],
      ["uncertain", () => providerAnswers(page([listed(CRE)]))],
      // No payments adapter: one report.
      ["unavailable", () => d.paymentsFactory.mockReturnValue(null)],
      [
        "confirmed",
        () => {
          attemptIs(CONFIRMED_ORDER);
          orderReads(ok(CONFIRMED_ORDER));
        },
      ],
    ];
    const answers: CheckoutActionResult[] = [];
    const reports: string[] = [];
    for (const [, arrange] of scenarios) {
      d = doubles();
      arrange();
      answers.push(await resume());
      reports.push(...d.report.mock.calls.map(([message]) => message));
    }
    expect(answers.map((answer) => answer.status)).toEqual(
      scenarios.map(([status]) => status),
    );
    expect(reports).toHaveLength(2);

    const neverAnywhere = [
      CONFIG.razorpayKeySecret,
      CONFIG.orderTokenSecret,
      CONFIG.turnstileSecret,
      "placeholder-webhook-secret",
      BASIC,
      KEY,
      attemptHash(KEY),
      SALT,
      TOKEN_HASH,
      UPSTREAM,
      ...Object.values(CUSTOMER),
      PA_ID,
      CAP.id,
      CRE.id,
    ];
    const answered = JSON.stringify(answers);
    expect(answered).toContain(ORDER_PATH);
    for (const hidden of neverAnywhere) expect(answered).not.toContain(hidden);
    // A log line is an enumerated code: beyond the above, no order link, provider order id, key id or order number.
    const logged = JSON.stringify(reports);
    for (const hidden of [
      ...neverAnywhere,
      TOKEN,
      ORDER_ID,
      CONFIG.razorpayKeyId,
      "AS-1001",
    ])
      expect(logged).not.toContain(hidden);
  });
});
