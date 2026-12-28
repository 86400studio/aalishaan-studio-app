"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";

import {
  resumeCheckoutAction,
  submitCheckoutAction,
  verifyCheckoutReturnAction,
} from "@/app/(public)/checkout/actions";
import { subtotalText } from "@/components/commerce/bag-lines";
import { BagStatus } from "@/components/commerce/bag-status";
import { useBagLines } from "@/components/commerce/use-bag-lines";
import {
  CHECKOUT_CLOSED,
  CHECKOUT_FIELD_COPY,
  CHECKOUT_NOTICES,
  CHECKOUT_PAGE,
  CHECKOUT_PAY,
  CHECKOUT_PAYMENT_CHOICES,
  CHECKOUT_TEST_MODE,
} from "@/content/public/checkout";
import { sanitisePinInput } from "@/lib/bag";
import { formatRupees, paiseToJson } from "@/lib/money";
import type { BagValidationResult } from "@/lib/schemas/bag";
import {
  canonicalCheckoutPayload,
  CHECKOUT_FIELDS,
  CHECKOUT_PAYMENT_METHODS,
  EMPTY_CHECKOUT_FIELDS,
  normaliseCheckoutFields,
  type CheckoutActionResult,
  type CheckoutField,
  type CheckoutFieldErrors,
  type CheckoutFieldValues,
  type CheckoutLaunch,
  type CheckoutPaymentMethod,
  type CheckoutResume,
  type CheckoutReturnResult,
  type CheckoutSubmission,
  type NormalisedCheckoutFields,
} from "@/lib/schemas/checkout";
import { isOrderPath, type CheckoutReturn } from "@/lib/schemas/payments";

import {
  attemptKeys,
  holdExpired,
  millisecondsToDeadline,
  type CheckoutHold,
  type CheckoutPrefill,
} from "./attempt-key";
import { CheckoutRow } from "./checkout-row";
import { formMemory } from "./form-memory";
import {
  heldOrderNote,
  heldOrderOf,
  orderForLaunch,
  sameOrder,
  type HeldOrder,
} from "./held-order";
import {
  afterWindowStep,
  fieldMessage,
  firstRefusedField,
  isNeutralNotice,
  noticeText,
  SCRIPT_UNAVAILABLE_STEP,
  settleResume,
  settleReturn,
  settleSubmit,
  UNAVAILABLE_STEP,
  UNCERTAIN_STEP,
  type CheckoutNotice,
  type CheckoutStep,
} from "./outcome";
import {
  loadRazorpayCheckout,
  openPaymentWindow,
  type PaymentReport,
} from "./razorpay";
import { TurnstileWidget, type TurnstileHandle } from "./turnstile-widget";

/**
 * The checkout page's body — S1.6 (docs/sprint-prompts/S1.6-checkout-pending-order.md §H.3; prototype/pages/checkout/
 * index.html:30–40 for the markup, prototype/shared/commerce-r9.js:15–22 for the form's behaviour; neither is
 * imported). The page is a convenience over the two server actions (src/app/(public)/checkout/actions.ts), which
 * enforce everything themselves — the sales gate, the strict parse, the rate limit, the security check, the
 * recomputed total and the one provider call. Nothing here is a protection, and nothing here is proof of a payment.
 *
 * **Closed** (the server's configuration, or a `closed` answer): the heading and the closed panel (NS-04). No form,
 * no provider script, no action call.
 *
 * **Open:**
 * - The bag is the shell's one bag, checked against the catalogue while the page is shown (`POST /api/bag`). The
 *   summary's rows are read-only; the total sent as `shown_total_paise` is the checked subtotal, and the pay button
 *   stays disabled until that check has answered for the bag as it is and every item can be bought. An empty bag
 *   shows the empty panel instead of the form.
 * - The eight fields are checked with the server's own normalisation before sending (src/lib/schemas/checkout.ts);
 *   a refused field shows the prototype's message, is marked invalid and takes the focus. What is typed is kept in
 *   memory for the page's life (./form-memory.ts) and never written to storage.
 * - The security check (./turnstile-widget.tsx) gives one token per submission; it is reset after every one.
 * - The attempt key (./attempt-key.ts): the same bag and details reuse the key (a double press or a retry is the
 *   same submission); anything changed is a new key. A key read from storage only ever asks where an attempt
 *   stands — once, when the page loads.
 * - Razorpay's window (./razorpay.ts) opens only with a `launch` the server answered. From then on that order holds
 *   the page: the fields are read-only and the button is for that order's window — never a new submission — until
 *   the page is reloaded or, at the order's deadline, the server says the attempt is over. No callback of the window
 *   writes to storage or empties the bag, and a closed window and a failed payment only show their lines.
 * - **S1.7 — the report.** A reported payment shows the unverified state (NS-05) at once, exactly as before — the
 *   report is not proof. The payment id and signature Razorpay handed over are then sent to the server
 *   (`verifyReport`), which checks the signature against the order id IT stored. Only a verified report changes
 *   anything here: the page leaves for the order's own page, which shows what the database holds. A report that is
 *   rejected, or whose verification cannot be reached, leaves the unverified line as it is.
 * - **S1.7 — opening the window again.** A window opens only in answer to a press of this page, as its launch
 *   arrives (`carryOut`). Every press on an order that holds the page — after the window was closed or a payment
 *   failed, after a reload, after a launch that arrived while the page was left (the independent review's round 3,
 *   finding 1) — first asks the server where the attempt stands (`reopen`):
 *   it asks Razorpay what it holds for the order, and answers a launch only when no payment is captured, authorised
 *   or still in flight. A payment that is known, or an answer that cannot be had, offers no payment. A press acts only
 *   on the order the page shows: when the module holds another, or holds it reported (a window opened before the
 *   page was left reported a payment, or an answer was carried out a moment before the click), the press shows that
 *   and sends nothing. An answer that reaches a page the customer has left is carried out only while no checkout is
 *   shown and nothing has moved on since — its hold then waits for the return (S1.6).
 * - **S1.7 — the hold's deadline** asks the server too, whether or not this page opened a window for it — a hold found
 *   after a reload may stand for an order whose window was opened before (the review of 2026-11-26, finding 2) — and
 *   so does a press after the deadline. The page's own clock ends a hold only when a launch the server has just given
 *   is already past its deadline as its first window is to open.
 * - **S1.7 — the order's page.** When the server says the order has a page it may give (`order`), the checkout's
 *   part is over: the page leaves for exactly that path — the only navigation this page makes, and only to a path
 *   of that shape. The stored attempt key is left where it is: the order's page recognises the browser that placed
 *   the order by it and drops it once the order is settled (src/components/commerce/purchased-bag.tsx). The bag is
 *   never emptied here.
 * - While an order holds the page, the summary is that order's (./held-order.ts): the rows its pay press submitted
 *   (without prices when the order's stored amount is not that press's subtotal) — none after a reload, which keeps
 *   only the key — and its stored amount, never the bag as it is now; a line says when the bag differs from it, or
 *   that its rows are not listed (NS-40). The bag's own status lines wait until the hold ends. The window's
 *   callbacks speak only for the order that holds the page: a report that arrives after its hold ended keeps that
 *   order on screen, reported; a closed or failed window of an order that no longer holds the page changes nothing.
 * - One status line (`#checkout-status`) carries every outcome; the focus moves to it, or to the first refused
 *   field. No animation is added.
 */

export type CheckoutActions = {
  submit: (input: CheckoutSubmission) => Promise<CheckoutActionResult>;
  resume: (input: CheckoutResume) => Promise<CheckoutActionResult>;
  /** S1.7: what Razorpay's window reported, for the server to verify. */
  confirmReturn: (input: CheckoutReturn) => Promise<CheckoutReturnResult>;
};

const SERVER_ACTIONS: CheckoutActions = {
  submit: submitCheckoutAction,
  resume: resumeCheckoutAction,
  confirmReturn: verifyCheckoutReturnAction,
};

/**
 * S1.7 — the order's page this document is leaving for, once it is leaving: from then on a press sends nothing and
 * only goes there again (a navigation the customer stopped starts again).
 */
let leavingFor: string | null = null;

/** S1.7 — how many checkout forms are shown now: one, or none while the customer is elsewhere in the shop. */
let formsShown = 0;

/**
 * S1.7 — leaves for an order's own page. A full load, so the page that opens is the server's; nothing is carried
 * over. The order's page takes this checkout's place in the history: Back from it goes to the page before the
 * checkout, never to a checkout that would only send the browser forward again. Called only with a path the server
 * answered, and only when it is exactly an order's page.
 */
function leaveForOrder(path: string): void {
  if (!isOrderPath(path)) return;
  leavingFor = path;
  window.location.replace(path);
}

export type CheckoutProps = (
  | { open: true; turnstileSiteKey: string }
  | { open: false; turnstileSiteKey?: undefined }
) & {
  /** Injectable for tests; the page's two server actions otherwise. */
  actions?: CheckoutActions;
};

export function Checkout({
  open,
  turnstileSiteKey,
  actions = SERVER_ACTIONS,
}: CheckoutProps) {
  const [closedByServer, setClosedByServer] = useState(false);
  const close = useCallback(() => setClosedByServer(true), []);
  if (!open || closedByServer)
    return <ClosedCheckout takeFocus={closedByServer} />;
  return (
    <OpenCheckout
      siteKey={turnstileSiteKey}
      actions={actions}
      onClosed={close}
    />
  );
}

/** NS-04: sales are not open here. `takeFocus` when the page became this panel in answer to a press. */
function ClosedCheckout({ takeFocus }: { takeFocus: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (takeFocus) heading.current?.focus();
  }, [takeFocus]);
  return (
    <>
      <header className="checkout-heading">
        <h1>{CHECKOUT_PAGE.heading}</h1>
      </header>
      <section id="checkout-closed" className="flow-panel">
        <h2 ref={heading} tabIndex={-1}>
          {CHECKOUT_CLOSED.heading}
        </h2>
        <p>{CHECKOUT_CLOSED.body}</p>
        <Link
          className="button button--primary"
          href={CHECKOUT_CLOSED.action.href}
          prefetch={false}
        >
          {CHECKOUT_CLOSED.action.label}
        </Link>
      </section>
    </>
  );
}

/** The frozen form's attributes, by field (prototype/pages/checkout/index.html:31–39). */
const FIELD_ATTRIBUTES: Readonly<
  Record<
    CheckoutField,
    {
      type: "text" | "email" | "tel";
      autoComplete: string;
      required: boolean;
      inputMode?: "tel" | "numeric";
      maxLength?: number;
      pattern?: string;
    }
  >
> = {
  name: { type: "text", autoComplete: "shipping name", required: true },
  email: { type: "email", autoComplete: "shipping email", required: true },
  phone: {
    type: "tel",
    autoComplete: "shipping tel",
    required: true,
    inputMode: "tel",
  },
  pin: {
    type: "text",
    autoComplete: "shipping postal-code",
    required: true,
    inputMode: "numeric",
    maxLength: 6,
    pattern: "[1-9][0-9]{5}",
  },
  address: {
    type: "text",
    autoComplete: "shipping address-line1",
    required: true,
  },
  address2: {
    type: "text",
    autoComplete: "shipping address-line2",
    required: false,
  },
  city: {
    type: "text",
    autoComplete: "shipping address-level2",
    required: true,
  },
  state: {
    type: "text",
    autoComplete: "shipping address-level1",
    required: true,
  },
};

/** True for one of the eight field names — a guard for a name read from the DOM. */
function isCheckoutField(value: string): value is CheckoutField {
  return (CHECKOUT_FIELDS as readonly string[]).includes(value);
}

/** True for one of the four payment methods — a guard for a value read from the DOM. */
function isPaymentMethod(value: string): value is CheckoutPaymentMethod {
  return (CHECKOUT_PAYMENT_METHODS as readonly string[]).includes(value);
}

/** The payment method a form starts with: the first choice, as the frozen page checks it. */
const DEFAULT_PAYMENT_METHOD: CheckoutPaymentMethod =
  CHECKOUT_PAYMENT_METHODS[0];

const STATUS_ID = "checkout-status";
const BAG_STATUS_ID = "checkout-bag-status";

/** What a hold replaces in the summary: the bag's rows, its "Try again" and the security check. */
const HELD_REPLACES = "#checkout-items, .bag-retry, #checkout-challenge";

/** The longest delay a browser timer holds (2^31 − 1 ms); a deadline further away is not timed. */
const MAX_TIMER_MS = 2147483647;

/** The stored amount of the held order, for display: `formatRupees` of exact paise, or nothing if unreadable. */
function launchAmountText(launch: CheckoutLaunch): string {
  return /^(?:0|[1-9][0-9]{0,11})$/.test(launch.amount_paise)
    ? formatRupees(BigInt(launch.amount_paise))
    : "";
}

/** The notice a page starts with when an order already holds it (a return within the same page session). */
function noticeOfHold(held: CheckoutHold | null): CheckoutNotice | null {
  if (held === null) return null;
  return {
    id: held.reported ? "unverified" : "waiting",
    orderNumber: held.launch.order_number,
  };
}

/**
 * One pay press, to its settled step: Checkout.js must be on the page before anything is sent (an order that
 * cannot be opened is not started); then the one submission, with the attempt key of this bag and these details;
 * `afterSubmit` runs once the submission has answered or thrown (the security token is spent either way). The key
 * it was sent with is returned beside the step (null when nothing was sent), so the answer is carried out for that
 * attempt alone.
 */
async function startPayment({
  actions,
  answer,
  fields,
  values,
  payment,
  token,
  afterSubmit,
}: {
  actions: CheckoutActions;
  answer: BagValidationResult;
  fields: NormalisedCheckoutFields;
  values: CheckoutFieldValues;
  payment: CheckoutPaymentMethod;
  token: string;
  afterSubmit: () => void;
}): Promise<{ step: CheckoutStep; key: string | null }> {
  try {
    await loadRazorpayCheckout();
  } catch {
    return { step: SCRIPT_UNAVAILABLE_STEP, key: null };
  }
  const items = answer.items.map((item) => ({
    variant_code: item.variant_code,
    quantity: item.quantity,
  }));
  const key = attemptKeys.keyFor(canonicalCheckoutPayload(items, fields));
  const step = await settleSubmit(
    async () => {
      try {
        return await actions.submit({
          attempt_key: key,
          items,
          shown_total_paise: paiseToJson(answer.subtotal_paise),
          fields: values,
          payment_method: payment,
          turnstile_token: token,
        });
      } finally {
        afterSubmit();
      }
    },
    () => actions.resume({ attempt_key: key }),
  );
  return { step, key };
}

function OpenCheckout({
  siteKey,
  actions,
  onClosed,
}: {
  siteKey: string;
  actions: CheckoutActions;
  onClosed: () => void;
}) {
  const {
    snapshot,
    validation,
    lines,
    answer,
    messages,
    failed,
    retry,
    demandValidation,
    dismissRemovedNotice,
  } = useBagLines(false);

  // The bag is checked for as long as the page is shown. A `bag_changed` answer asks again: releasing the page's
  // demand and asking anew is the controller's "fresh ask", which drops the answer it holds for this revision
  // (src/lib/bag/validation.ts `demand`) — its `retry()` alone keeps an answer that already stands.
  const [bagCheck, setBagCheck] = useState(0);
  useEffect(() => demandValidation(), [demandValidation, bagCheck]);
  useEffect(() => () => dismissRemovedNotice(), [dismissRemovedNotice]);

  const [values, setValues] = useState<CheckoutFieldValues>(() => ({
    ...EMPTY_CHECKOUT_FIELDS,
    ...formMemory.get().fields,
  }));
  const [payment, setPayment] = useState<CheckoutPaymentMethod>(
    () => formMemory.get().payment ?? DEFAULT_PAYMENT_METHOD,
  );
  const [errors, setErrors] = useState<CheckoutFieldErrors>({});
  const [hold, setHold] = useState<CheckoutHold | null>(() =>
    attemptKeys.held(),
  );
  const [notice, setNotice] = useState<CheckoutNotice | null>(() =>
    noticeOfHold(attemptKeys.held()),
  );
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [challengeDown, setChallengeDown] = useState(false);
  const [scriptDown, setScriptDown] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);

  const form = useRef<HTMLFormElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const turnstile = useRef<TurnstileHandle>(null);
  const pressing = useRef(false);
  const mounted = useRef(false);
  /** `blocked` as it stands now: set with it, so a press before the next render sees it too. */
  const blockedNow = useRef(false);
  /** S1.7 — the question the page asks when it loads about an attempt key found in storage, while it is unanswered. */
  const storedQuestion = useRef<Promise<void> | null>(null);

  useEffect(() => {
    mounted.current = true;
    formsShown += 1;
    return () => {
      mounted.current = false;
      formsShown -= 1;
    };
  }, []);

  // An outcome moves the focus to the status line once it shows the outcome's sentence.
  useEffect(() => {
    if (focusRequest > 0) status.current?.focus();
  }, [focusRequest]);

  const announce = useCallback((next: CheckoutNotice) => {
    setNotice(next);
    setFocusRequest((count) => count + 1);
  }, []);

  // Checkout.js, once, on an open checkout page only.
  useEffect(() => {
    let left = false;
    loadRazorpayCheckout().catch(() => {
      if (!left) setScriptDown(true);
    });
    return () => {
      left = true;
    };
  }, []);

  // A key found in storage asks once where its attempt stands — unless this page session already has an attempt
  // of its own. The key is used for nothing else; a launch it yields holds the page but opens no window by itself.
  // S1.7: until it is answered, a pay press sends nothing (its order may have been paid for), and an answer that
  // cannot be had is "could not be checked", never a usable form. The launch it yields is never opened as it is:
  // the order's window may have been opened before the reload, and its standing can change between this question
  // and a press (another window's payment, a review) — like every press on a hold, the press asks the server again
  // and opens only on that fresh launch (`onSubmit` → `reopen`; the independent review's round 3, finding 1). The
  // hold keeps the key this question was asked with.
  useEffect(() => {
    if (attemptKeys.held() !== null || attemptKeys.slot() !== null) return;
    const key = attemptKeys.storedKey();
    if (key === null) return;
    let left = false;
    const question = settleResume(
      () => actions.resume({ attempt_key: key }),
      () => left,
    ).then((step) => {
      // Nothing to say — or the customer has pressed pay meanwhile: that submission's answer decides, not this one.
      if (step === null || left) return;
      if (attemptKeys.slot() !== null || attemptKeys.held() !== null) return;
      switch (step.do) {
        case "launch": {
          // The server judged the deadline by the database's clock: its answer stands, and the page times what
          // remains from this moment (never `expires_at` against the device's clock).
          // The hold replaces the rows, the bag's "Try again" and the security check: a focus inside them would fall
          // to the page, so it moves to the status line, which now names the order.
          const focused = document.activeElement;
          const focusLost =
            focused instanceof Element &&
            focused.closest(HELD_REPLACES) !== null;
          attemptKeys.hold(step.launch, null, Date.now(), null, key);
          setToken(null);
          setHold(attemptKeys.held());
          setNotice({
            id: "waiting",
            orderNumber: step.launch.order_number,
          });
          if (focusLost) setFocusRequest((count) => count + 1);
          return;
        }
        case "close":
          onClosed();
          return;
        case "order":
          // The stored attempt's order has a page: this checkout's part in it is over. The stored key is kept —
          // the order's page recognises this browser by it, and drops it once the order is settled.
          leaveForOrder(step.path);
          return;
        case "notice":
          if (step.forget) attemptKeys.forget();
          if (step.block) {
            blockedNow.current = true;
            setBlocked(true);
          }
          setNotice(step.notice);
          return;
        case "nothing":
          if (step.dropStored) attemptKeys.dropStored(key);
          return;
        default:
          return;
      }
    });
    storedQuestion.current = question;
    const settled = () => {
      if (storedQuestion.current === question) storedQuestion.current = null;
    };
    void question.then(settled, settled);
    return () => {
      left = true;
    };
  }, [actions, onClosed]);

  const unavailableItem =
    answer !== null && answer.items.some((item) => !item.available);
  const payable =
    answer !== null && answer.items.length > 0 && !unavailableItem;
  const locked = hold !== null || busy || blocked;
  const reported = hold?.reported ?? false;

  /** A condition that stands until it is put right, shown when no outcome is. */
  const standing: CheckoutNotice | null = scriptDown
    ? { id: "scriptUnavailable" }
    : hold !== null || blocked
      ? null
      : challengeDown
        ? { id: "challengeUnavailable" }
        : unavailableItem
          ? { id: "itemUnavailable" }
          : null;
  const shown = notice ?? standing;

  const onField = (event: ChangeEvent<HTMLInputElement>) => {
    const { name } = event.target;
    if (!isCheckoutField(name)) return;
    const value =
      name === "pin"
        ? sanitisePinInput(event.target.value)
        : event.target.value;
    formMemory.setField(name, value);
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => {
      if (current[name] === undefined) return current;
      const next: CheckoutFieldErrors = {};
      for (const field of CHECKOUT_FIELDS)
        if (field !== name && current[field] !== undefined)
          next[field] = current[field];
      return next;
    });
    setNotice(null);
  };

  const onPayment = (event: ChangeEvent<HTMLInputElement>) => {
    const { value } = event.target;
    if (!isPaymentMethod(value)) return;
    formMemory.setPayment(value);
    setPayment(value);
  };

  /** Shows refused fields the prototype's way: the messages, the first refused field focused, the status line. */
  const refuse = (refused: CheckoutFieldErrors) => {
    setErrors(refused);
    setNotice({ id: "checkDetails" });
    const first = firstRefusedField(refused);
    const input =
      first === null ? null : form.current?.elements.namedItem(first);
    if (input instanceof HTMLInputElement) input.focus();
    else setFocusRequest((count) => count + 1);
  };

  /**
   * Releases a hold whose launch is already past its deadline when its window is to be opened for the first time
   * (`openWindow`) — a launch the server answered a moment ago, for which no window was ever opened. Every other
   * deadline asks the server (`endHold`).
   */
  const releaseExpired = () => {
    attemptKeys.forget();
    setHold(null);
    announce({ id: "expired" });
  };

  /**
   * S1.7 — what Razorpay's window handed over for the payment it reported, verified by the server. The report itself
   * changed nothing but the line on the page; only the server's `verified` answer does: the page leaves for the
   * order's own page. Anything else leaves the unverified line as it is. Asked with the hold's own attempt key.
   */
  const verifyReport = (target: CheckoutHold, report: PaymentReport) => {
    const key = target.attemptKey;
    if (key === null) return;
    void settleReturn(
      () =>
        actions.confirmReturn({
          attempt_key: key,
          razorpay_payment_id: report.paymentId,
          razorpay_signature: report.signature,
        }),
      () => !mounted.current,
    ).then((path) => {
      if (path === null || !mounted.current) return;
      leaveForOrder(path);
    });
  };

  /** Opens Razorpay's window for the order that holds the page — with the launch the server answered, as it is. */
  const openWindow = (target: CheckoutHold) => {
    if (holdExpired(target, Date.now())) {
      releaseExpired();
      return;
    }
    const orderNumber = target.launch.order_number;
    /** The order of this window still holds the page, and nothing has been reported for it. */
    const stillOffered = () =>
      sameOrder(attemptKeys.held(), target) && !attemptKeys.held()?.reported;
    const opened = openPaymentWindow(
      target.launch,
      target.prefill,
      {
        // Razorpay's report to the browser is not proof: the page only says "not confirmed yet" and hands what it
        // was given to the server for verification.
        onReported: (report) => {
          const current = attemptKeys.held();
          if (current !== null && !sameOrder(current, target)) return;
          // A report after this order's hold ended (its deadline passed while the window was open): the page shows
          // this order again, reported — never the bag as it is now beside this order's line — and offers no payment.
          if (current === null)
            attemptKeys.hold(
              target.launch,
              target.prefill,
              Date.now(),
              target.order,
              target.attemptKey,
            );
          attemptKeys.markReported();
          setHold(attemptKeys.held());
          announce({ id: "unverified", orderNumber });
          if (report !== null) verifyReport(target, report);
        },
        // An answer that has closed the page to paying stands: at the deadline the page asks the server, and "please do
        // not pay again" must not give way to "you can continue to payment" when the window — which since S1.8 closes
        // itself at that moment — goes after it. Only the focus comes back to the line.
        onFailed: () => {
          if (!stillOffered()) return;
          if (!blockedNow.current) setNotice({ id: "paymentFailed" });
        },
        onDismissed: () => {
          if (!stillOffered()) return;
          if (blockedNow.current) setFocusRequest((count) => count + 1);
          else announce({ id: "dismissed", orderNumber });
        },
      },
      millisecondsToDeadline(target, Date.now()),
    );
    if (opened) {
      // From now on the window may have taken a payment — as any window for this order may have, before a reload or
      // while the page was left: the next press asks the server first (`onSubmit` → `reopen`).
      setNotice(null);
    } else {
      setScriptDown(true);
      announce({ id: "scriptUnavailable" });
    }
  };

  const carryOut = (
    step: CheckoutStep,
    prefill: CheckoutPrefill | null,
    order: HeldOrder | null,
    /** The key the answer belongs to — the pay press's submission's, or the question's (`reopen`): its hold keeps it. */
    attemptKey?: string | null,
  ) => {
    switch (step.do) {
      case "launch": {
        // A launch is the server's verdict that the order is payable now; the page does not second-guess it with
        // the device's clock (a wrong clock would otherwise discard it and the next press would be a new order).
        // The order's rows are the ones this press submitted, whatever the bag holds by the time the answer arrives
        // — without their prices when the order's stored amount is not this press's subtotal (a repeated attempt is
        // answered with the order its first press wrote, at that moment's prices).
        attemptKeys.hold(
          step.launch,
          prefill,
          Date.now(),
          order === null ? null : orderForLaunch(order, step.launch),
          attemptKey,
        );
        const held = attemptKeys.held();
        setHold(held);
        // The one place a window opens: in answer to this press, as the answer arrives. A page that was left while
        // the answer travelled opens nothing: the hold waits for the return (`pay` says when), and the press on the
        // page that comes back to it asks the server again (`onSubmit` → `reopen` — the independent review's round 3,
        // finding 1).
        if (held !== null && mounted.current) openWindow(held);
        return;
      }
      case "close":
        onClosed();
        return;
      case "order":
        // The order has a page the server may give: the checkout's part is over (the stored key is kept for it).
        if (mounted.current) leaveForOrder(step.path);
        return;
      case "fields":
        refuse(step.errors);
        return;
      case "notice":
        if (step.forget) {
          attemptKeys.forget();
          setHold(null);
        }
        if (step.recheckBag) setBagCheck((count) => count + 1);
        if (step.block) {
          blockedNow.current = true;
          setBlocked(true);
        }
        if (step.notice.id === "scriptUnavailable") setScriptDown(true);
        announce(step.notice);
        return;
      default:
        return;
    }
  };

  const pay = async (
    fields: NormalisedCheckoutFields,
    bagAnswer: BagValidationResult,
    challenge: string,
  ) => {
    pressing.current = true;
    setBusy(true);
    setNotice(null);
    const prefill: CheckoutPrefill = {
      name: fields.name,
      email: fields.email,
      contact: fields.phone,
      method: payment,
    };
    // The order as this press submits it — the same answer `startPayment` sends.
    const order = heldOrderOf(bagAnswer);
    let step: CheckoutStep;
    let key: string | null = null;
    try {
      const started = await startPayment({
        actions,
        answer: bagAnswer,
        fields,
        values,
        payment,
        token: challenge,
        // A token is single-use: whatever the answer, it is dropped and a fresh one asked for.
        afterSubmit: () => {
          setToken(null);
          turnstile.current?.reset();
        },
      });
      step = started.step;
      key = started.key;
    } catch {
      step = UNAVAILABLE_STEP;
    }
    pressing.current = false;
    setBusy(false);
    // S1.7 — an answer that reaches a page the customer has left is carried out only while no checkout is shown and
    // nothing has moved on since: then its hold waits for the return (S1.6), and the page that comes back shows it.
    // While a checkout is shown again, that page's own state stands — the customer may have changed the bag or the
    // details there, and its press asks the server with what it shows (the same submission keeps the same attempt
    // key, so the same order). And once a later press has started another attempt, or a later answer holds the page,
    // this answer must neither replace that hold nor forget that attempt's key (a review of the round-3 fixes).
    if (
      !mounted.current &&
      (formsShown > 0 ||
        key === null ||
        attemptKeys.slot()?.key !== key ||
        attemptKeys.held() !== null)
    )
      return;
    carryOut(step, prefill, order, key ?? undefined);
  };

  /**
   * S1.7 — one question about the order that holds the page (a press on it, or its deadline): a resume, by the hold's
   * own key; `in_progress` is waited out as for a pay press. An answer that cannot be had is "could not be checked"
   * (never "Nothing was charged"), and the attempt is kept. Null when there is no key to ask with.
   */
  const askAfterWindow = async (
    target: CheckoutHold,
  ): Promise<CheckoutStep | null> => {
    const key = target.attemptKey;
    if (key === null) return null;
    pressing.current = true;
    setBusy(true);
    setNotice(null);
    const ask = () => actions.resume({ attempt_key: key });
    let step: CheckoutStep;
    try {
      step = afterWindowStep(await settleSubmit(ask, ask));
    } catch {
      step = UNCERTAIN_STEP;
    }
    pressing.current = false;
    setBusy(false);
    return step;
  };

  /** Nothing to ask the server with: no window is opened, and nothing is said, on the page's own word. */
  const cannotAsk = () => {
    blockedNow.current = true;
    setBlocked(true);
    announce({ id: "uncertain" });
  };

  /**
   * True when the answer to a question about `target` is no longer the page's to carry out: Razorpay's window
   * reported a payment for it while the question was out (that report outranks the answer — it is being verified),
   * or another order holds the page now, or the page was left.
   */
  const overtaken = (target: CheckoutHold): boolean => {
    if (!mounted.current) return true;
    const current = attemptKeys.held();
    return (
      current !== null && (current.reported || !sameOrder(current, target))
    );
  };

  /**
   * S1.7 — the order's deadline has passed on this page. The page's own clock ends nothing: whether or not THIS page
   * opened a window for the hold, one may have been opened for its order — before a reload, while the page was left,
   * or in another tab with the same attempt — and taken a payment (the review of 2026-11-26, finding 2). So the server
   * is asked first — it asks Razorpay — and its answer is carried out: the order's page, "being confirmed", "could not
   * be checked", or "the time to pay has passed" only when the server says so. A launch it still gives (its deadline
   * is the database's, not this page's) holds the page again for that launch and opens nothing by itself.
   */
  const endHold = async (target: CheckoutHold) => {
    const step = await askAfterWindow(target);
    if (step === null) {
      cannotAsk();
      return;
    }
    if (overtaken(target)) return;
    if (step.do === "launch") {
      attemptKeys.hold(
        step.launch,
        target.prefill,
        Date.now(),
        target.order,
        target.attemptKey,
      );
      setHold(attemptKeys.held());
      return;
    }
    carryOut(step, target.prefill, target.order);
  };

  /**
   * S1.7 — a press on the order that holds the page: the server is asked first where the attempt stands, and the
   * window opens only on its `launch` — which it gives only after Razorpay has said that no payment for the order is
   * captured, authorised or still in flight. Every other answer is carried out as it is: no window. Past the
   * deadline the question is the deadline's (`endHold`). The launch it answers keeps the key the question was asked
   * with.
   */
  const reopen = async (target: CheckoutHold) => {
    if (holdExpired(target, Date.now())) {
      await endHold(target);
      return;
    }
    const step = await askAfterWindow(target);
    if (step === null) {
      cannotAsk();
      return;
    }
    if (overtaken(target)) return;
    carryOut(step, target.prefill, target.order, target.attemptKey);
  };

  // The hold ends when the server says so at the order's deadline — never because a browser callback fired. An order
  // Razorpay reported complete to this page is not released at all: the page keeps the unverified state and offers no
  // payment until it is reloaded, when the server says where the order stands. S1.7: the deadline only asks the
  // server (`endHold`), whether or not this page opened a window for the hold.
  const onDeadline = useEffectEvent((target: CheckoutHold) => {
    // One question at a time: a press already asking about this order decides — its answer re-holds the order
    // (and re-arms this timer) or ends the hold; a press after the deadline asks through endHold itself.
    if (pressing.current) return;
    const current = attemptKeys.held();
    if (current === null || current.reported || !sameOrder(current, target))
      return;
    void endHold(current);
  });
  useEffect(() => {
    if (hold === null || hold.reported) return;
    const remaining = millisecondsToDeadline(hold, Date.now());
    if (remaining > MAX_TIMER_MS) return;
    const timer = setTimeout(() => onDeadline(hold), remaining);
    return () => clearTimeout(timer);
  }, [hold]);

  /**
   * S1.7 — shows the order that holds the page now, as a page that comes back to it within the page session starts
   * (`noticeOfHold`): its line, its rows or the line that they are not listed, and no security check. Nothing is sent.
   */
  const showHold = (held: CheckoutHold) => {
    setToken(null);
    setHold(held);
    const line = noticeOfHold(held);
    if (line !== null) announce(line);
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // S1.7 — a page that is leaving for an order's page sends nothing: a press only goes there again (the customer may
    // have stopped that navigation).
    if (leavingFor !== null) {
      leaveForOrder(leavingFor);
      return;
    }
    // What a press may do is read as it stands NOW — the refs and the module's hold, not the last render alone: an
    // answer carried out between the last render and this click has already set them, though the page has not shown
    // it yet. Such a press must never become a new submission (a review of the round-3 fixes).
    if (pressing.current || blocked || blockedNow.current || reported) return;
    const current = attemptKeys.held();
    if (
      current !== null &&
      (hold === null ||
        !sameOrder(current, hold) ||
        current.reported !== hold.reported)
    ) {
      // S1.7 — the order that holds the page is not the one the page shows, or not as it shows it: a window opened
      // before the page was left has reported a payment, or an answer was carried out a moment before this click. A
      // press acts only on what the page shows: the page now shows that, and this press sends nothing (a review of
      // the round-3 fixes).
      showHold(current);
      return;
    }
    const asking = storedQuestion.current;
    if (asking !== null) {
      // S1.7 — the page is still asking where this browser's earlier attempt stands, and its order may have been
      // paid for: nothing is sent until that answer has been carried out. The press ends there; if the form is
      // still the customer's to send afterwards, they press again.
      pressing.current = true;
      setBusy(true);
      const release = () => {
        pressing.current = false;
        setBusy(false);
      };
      void asking.then(release, release);
      return;
    }
    // S1.7 — every press on an order that holds the page asks the server first, by the hold's own key, and opens only
    // on that fresh launch (`reopen`; past the deadline, the deadline's question — `endHold`): a hold a reload
    // restored, a hold whose launch arrived while the page was left, a window opened before — the order's standing may
    // have changed since its launch was answered (the independent review's round 3, finding 1). A press never opens a
    // window itself: only the launch that answers a press of this page opens at once, in `carryOut`. The order asked
    // about is the one the page shows — the module's copy of it, or the page's own should the module have let it go.
    const target = current ?? hold;
    if (target !== null) {
      void reopen(target);
      return;
    }
    if (answer === null || !payable || scriptDown) return;
    const checked = normaliseCheckoutFields(values);
    if (!checked.ok) {
      refuse(checked.errors);
      return;
    }
    if (token === null) {
      announce({
        id: challengeDown ? "challengeUnavailable" : "challengeNeeded",
      });
      return;
    }
    void pay(checked.fields, answer, token);
  };

  const { contact, payment: paymentCopy, summary, empty } = CHECKOUT_PAGE;
  const bagEmpty =
    snapshot.hydrated && snapshot.rows.length === 0 && !locked && !reported;
  // The summary describes what the button pays for: the bag, or — while an order holds the page — that order alone.
  const summaryLines = hold === null ? lines : (hold.order?.lines ?? []);
  const summaryMessages =
    hold === null
      ? messages
      : [heldOrderNote(hold, snapshot, !(blocked || reported))].filter(
          (line): line is string => line !== null,
        );

  return (
    <>
      <header className="checkout-heading">
        <h1>{CHECKOUT_PAGE.heading}</h1>
        <p>{CHECKOUT_PAGE.sub}</p>
        <p className="flow-fine">{CHECKOUT_TEST_MODE.disclosure}</p>
      </header>
      {bagEmpty ? (
        <section id="checkout-empty" className="flow-panel">
          <h2>{empty.heading}</h2>
          <Link
            className="button button--primary"
            href={empty.action.href}
            prefetch={false}
          >
            {empty.action.label}
          </Link>
        </section>
      ) : (
        <form id="checkout-form" ref={form} noValidate onSubmit={onSubmit}>
          <div className="flow-layout">
            <div className="checkout-fields-panel">
              <section className="flow-panel">
                <div className="flow-section-title">
                  <h2>{contact.heading}</h2>
                </div>
                <div className="flow-fields">
                  {CHECKOUT_FIELDS.map((field) => {
                    const copy = CHECKOUT_FIELD_COPY[field];
                    const attributes = FIELD_ATTRIBUTES[field];
                    const error = errors[field];
                    return (
                      <label key={field}>
                        {copy.label}
                        <input
                          name={field}
                          type={attributes.type}
                          required={attributes.required}
                          autoComplete={attributes.autoComplete}
                          inputMode={attributes.inputMode}
                          maxLength={attributes.maxLength}
                          pattern={attributes.pattern}
                          placeholder={copy.placeholder}
                          aria-describedby={`error-${field}`}
                          aria-invalid={error === undefined ? undefined : true}
                          value={values[field]}
                          onChange={onField}
                          readOnly={locked}
                        />
                        <span id={`error-${field}`} className="field-error">
                          {error === undefined
                            ? null
                            : fieldMessage(field, error)}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <p className="flow-fine">{contact.fine}</p>
              </section>
              <section className="flow-panel payment-panel">
                <h2>{paymentCopy.heading}</h2>
                <fieldset className="payment-choices">
                  <legend className="visually-hidden">
                    {paymentCopy.legend}
                  </legend>
                  {CHECKOUT_PAYMENT_CHOICES.map((choice) => (
                    <label key={choice.value}>
                      <input
                        type="radio"
                        name="payment"
                        value={choice.value}
                        checked={payment === choice.value}
                        onChange={onPayment}
                        disabled={locked}
                      />
                      <span>
                        <strong>{choice.title}</strong>
                        <small>{choice.note}</small>
                      </span>
                    </label>
                  ))}
                </fieldset>
                <p className="flow-fine">{paymentCopy.note}</p>
              </section>
            </div>
            <aside className="flow-panel flow-summary">
              <h2>{summary.heading}</h2>
              <Link
                className="text-link"
                href={summary.editBag.href}
                prefetch={false}
              >
                {summary.editBag.label}
              </Link>
              <div id="checkout-items">
                {summaryLines.map((line) => (
                  <CheckoutRow key={line.code} line={line} />
                ))}
              </div>
              <BagStatus
                id={BAG_STATUS_ID}
                className="flow-fine"
                messages={summaryMessages}
                failed={hold === null && failed}
                onRetry={retry}
              />
              <dl className="flow-totals">
                <div>
                  <dt>{summary.subtotal}</dt>
                  <dd data-subtotal="">
                    {hold === null
                      ? subtotalText(snapshot, validation)
                      : launchAmountText(hold.launch)}
                  </dd>
                </div>
                <div>
                  <dt>{summary.shipping}</dt>
                  <dd>{summary.shippingValue}</dd>
                </div>
                <div className="checkout-test-total">
                  <dt>{CHECKOUT_TEST_MODE.totalLabel}</dt>
                  <dd data-test-total="">
                    {hold === null
                      ? subtotalText(snapshot, validation)
                      : launchAmountText(hold.launch)}
                  </dd>
                </div>
              </dl>
              <p className="flow-fine">{summary.fine}</p>
              <p className="flow-fine">{CHECKOUT_TEST_MODE.totalNote}</p>
              <p className="flow-fine">
                <Link href={summary.terms.href} prefetch={false}>
                  {summary.terms.label}
                </Link>
                {summary.policySeparator}
                <Link href={summary.returns.href} prefetch={false}>
                  {summary.returns.label}
                </Link>
              </p>
              {hold !== null || blocked || reported ? null : (
                <TurnstileWidget
                  ref={turnstile}
                  siteKey={siteKey}
                  onToken={setToken}
                  onUnavailable={() => setChallengeDown(true)}
                />
              )}
              <p
                ref={status}
                id={STATUS_ID}
                className={
                  shown !== null && isNeutralNotice(shown)
                    ? "checkout-notice"
                    : "field-error"
                }
                role="status"
                aria-live="polite"
                tabIndex={-1}
              >
                {shown === null ? null : shown.id === "held" ? (
                  <>
                    {CHECKOUT_NOTICES.held.before}
                    <Link
                      href={CHECKOUT_NOTICES.held.link.href}
                      prefetch={false}
                    >
                      {CHECKOUT_NOTICES.held.link.label}
                    </Link>
                    {CHECKOUT_NOTICES.held.after}
                  </>
                ) : (
                  noticeText(shown)
                )}
              </p>
              {blocked || reported ? null : (
                <button
                  type="submit"
                  className="button button--primary"
                  data-checkout-next=""
                  aria-describedby={`${STATUS_ID} ${BAG_STATUS_ID}`}
                  disabled={
                    busy ||
                    scriptDown ||
                    (hold === null && (!payable || challengeDown))
                  }
                >
                  {busy
                    ? CHECKOUT_PAY.busy
                    : hold === null
                      ? CHECKOUT_PAY.label
                      : CHECKOUT_PAY.resume}
                </button>
              )}
              <p className="flow-fine">{summary.craft}</p>
              <Link
                className="text-link"
                href={summary.help.href}
                prefetch={false}
              >
                {summary.help.label}
              </Link>
            </aside>
          </div>
        </form>
      )}
    </>
  );
}
