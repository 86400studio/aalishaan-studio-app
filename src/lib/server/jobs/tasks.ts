import "server-only";

import { createHash } from "node:crypto";

import type {
  MessageTerms,
  SendResult,
  WorkSettled,
  WorkTask,
} from "@/lib/schemas/messages";
import { receiptOf, type ReceiptFacts } from "@/lib/schemas/receipts";

import {
  confirmationTokenHash,
  deriveConfirmationToken,
} from "../checkout/tokens";
import {
  CONFIRMATION_TEMPLATE,
  renderConfirmation,
} from "../email/confirmation-template";
import type { EmailConfig } from "../email/config";
import type { PaymentsConfig } from "../payments/config";
import {
  checkProviderPayments,
  type ProviderCheckDependencies,
} from "../payments/reconcile";
import type { StoredReceipt } from "../receipts/storage";
import type { WorkResult, WorkStore } from "./store";

/**
 * What each kind of pending work does — S1.8 (docs/sprint-prompts/S1.8-worker-email-receipt.md §H.3). A fixed list of
 * three kinds; a task names its order by the database's own id and carries nothing else (`{"v":1}`), so no task can
 * name an address, a statement or an effect of its own.
 *
 * Every handler ends its claim itself — through the domain function that also records the effect, in one transaction —
 * or answers why it could not. A handler may be cut off at any line: the claim runs out, and the next worker starts
 * the task again from the beginning. Each one is written for that.
 */

export type TaskEnd = WorkResult<WorkSettled>;

/**
 * The receipt's layout and words. Any change that gives other bytes for the same order — a word, the layout, a font, the
 * PDF library, Node's major version (its zlib packs the file, its language data writes the date) — raises it: the new
 * file has its own path then, and is never compared with one made the old way (tests/unit/receipt.test.ts holds two
 * receipts of this version; it does not see how zlib packs them).
 */
export const RECEIPT_TEMPLATE_VERSION = 1;
/** The private bucket's own limit (0011). */
export const RECEIPT_MAX_BYTES = 1024 * 1024;

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export type ConfirmationDependencies = {
  store: WorkStore;
  config: EmailConfig;
  send: (request: {
    body: string;
    idempotencyKey: string;
  }) => Promise<SendResult>;
};

/**
 * `send_confirmation` — the order's one confirmation email.
 *
 *   1. the message is created once, or found (`prepareConfirmation`). While nothing of it can be with the provider it
 *      takes this deployment's terms; from the first send that may have been taken it is answered as it was;
 *   2. the request is rendered from the terms it answers and the order's purchase snapshot. The order's link is derived
 *      here, from the stored salt, and checked against the stored hash (D-61): it is in the request and nowhere else —
 *      not in the queue, the message log, an error or a log line;
 *   3. the send is recorded as possibly made, with the request's SHA-256 (`beginSend`) — BEFORE it is made;
 *   4. the request goes to the provider under the message's one key;
 *   5. what is known of it is recorded and the claim ends, together (`finishSend`).
 *
 * Cut off between 3 and 5, the message says "unknown" and the next worker of the same deployment sends the same bytes
 * under the same key: the provider answers with the first acceptance and sends nothing again. Another deployment cannot:
 * the bytes hold the first one's address. Nor can anybody once the provider may have forgotten the key: the database
 * refuses the send. Both are left for a person.
 */
export async function runConfirmation(
  task: WorkTask,
  { store, config, send }: ConfirmationDependencies,
): Promise<TaskEnd> {
  const terms: MessageTerms = {
    template_id: CONFIRMATION_TEMPLATE.id,
    template_version: CONFIRMATION_TEMPLATE.version,
    template_status: CONFIRMATION_TEMPLATE.status,
    sender: config.sender,
    recipient_policy: config.recipientPolicy,
    link_origin: config.linkOrigin,
    provider: "resend",
  };
  const prepared = await store.prepareConfirmation(task, terms);
  if (!prepared.ok) return prepared;
  if (prepared.value.step === "settled")
    return { ok: true, value: prepared.value };
  const { message, order } = prepared.value;

  // Outside Production every message is for the test inbox — whatever an earlier deployment froze into this one.
  // (Production sends nothing yet: the gate that made `config` is closed there.)
  if (message.recipient_policy !== "test_inbox")
    return store.settle(task, "dead", "recipient_not_allowed");
  // The link opens the order for whoever has it, so it is made for this deployment's own address and for no other. A send
  // that may have been taken holds the address of the deployment that made it, which may be deleted by now and its name
  // somebody else's. That request is neither sent again nor changed: a person looks it up at the provider.
  if (message.link_origin !== config.linkOrigin)
    return store.settle(task, "dead", "link_not_allowed");
  if (order.token_salt === null || order.token_hash === null)
    return store.settle(task, "dead", "link_missing");
  const token = deriveConfirmationToken(
    config.orderTokenSecret,
    order.token_salt,
  );
  if (confirmationTokenHash(token) !== order.token_hash)
    return store.settle(task, "dead", "link_mismatch");

  const facts: ReceiptFacts = {
    order_number: order.order_number,
    confirmed_at: order.confirmed_at,
    synthetic: order.synthetic,
    currency: "INR",
    ...order.totals,
    pincode: null,
    payment_method: null,
    items: order.items,
  };
  const content = renderConfirmation(
    { id: message.template_id, version: message.template_version },
    {
      receipt: receiptOf(facts),
      link: `${message.link_origin}/order/${token}`,
    },
  );
  // A newer deployment's template: a deployment that knows it will take the task.
  if (content === null) return store.settle(task, "retry", "template_unknown");

  const body = JSON.stringify({
    from: message.sender,
    to: [config.testRecipient],
    subject: content.subject,
    html: content.html,
    text: content.text,
    tags: [
      {
        name: "template",
        value: `${message.template_id}-v${message.template_version}`,
      },
      { name: "recipient_policy", value: message.recipient_policy },
    ],
  });
  const begun = await store.beginSend(task, sha256Hex(body));
  if (!begun.ok) return begun;
  if (begun.value.step === "settled") return { ok: true, value: begun.value };

  const result = await send({ body, idempotencyKey: begun.value.provider_key });
  return store.finishSend(task, result);
}

export type ReceiptDependencies = {
  store: WorkStore;
  /** The PDF of a receipt: the same facts give the same bytes on the same Node version. */
  render: (facts: ReceiptFacts) => Promise<Uint8Array>;
  /** Keeps a file at its private path once; another file there is a `mismatch`, never replaced and never recorded. */
  keep: (
    orderId: string,
    pdf: Uint8Array,
  ) => Promise<StoredReceipt | "mismatch" | null>;
};

/**
 * `receipt_pdf` — the order's private receipt file. Stored first, recorded second: a crash between the two leaves a
 * file no row names. The next worker makes the receipt again from the same facts, finds the same bytes at the same path
 * and records them. Other bytes there are not this order's receipt: the task is left for a person.
 */
export async function runReceipt(
  task: WorkTask,
  { store, render, keep }: ReceiptDependencies,
): Promise<TaskEnd> {
  const prepared = await store.prepareReceipt(task);
  if (!prepared.ok) return prepared;
  if (prepared.value.step === "settled")
    return { ok: true, value: prepared.value };
  let pdf: Uint8Array;
  try {
    pdf = await render(prepared.value.receipt);
  } catch {
    return store.settle(task, "retry", "render_failed");
  }
  if (pdf.byteLength < 1 || pdf.byteLength > RECEIPT_MAX_BYTES)
    return store.settle(task, "dead", "file_too_large");
  const stored = await keep(prepared.value.order_id, pdf);
  if (stored === null)
    return store.settle(task, "retry", "storage_unavailable");
  if (stored === "mismatch") return store.settle(task, "dead", "file_mismatch");
  return store.finishReceipt(task, {
    templateVersion: RECEIPT_TEMPLATE_VERSION,
    sha256: stored.sha256,
    byteSize: stored.byteSize,
  });
}

export type ExpiryDependencies = Omit<ProviderCheckDependencies, "store"> & {
  store: WorkStore;
  payments: ProviderCheckDependencies["store"];
  config: PaymentsConfig;
};

/** A payment still in progress at the provider is over or failed after ten minutes; a captured one's event has come. */
const PAYMENT_RETRY_SECONDS = 600;

/**
 * `expire_order` — an unpaid order past its own deadline (D-20). The database decides; this asks the one question it
 * cannot: what does Razorpay hold for the order? A captured or authorised payment there is recorded, which flags the
 * order for the studio (D-68). Its signed event has ten more minutes to arrive; an order still under review then ends the
 * task as one that needs a person, for the customer may have paid. Only an answer that lists no live and no unfinished
 * payment lets the order expire — and the database judges every rule again under its locks then.
 */
export async function runExpiry(
  task: WorkTask,
  deps: ExpiryDependencies,
): Promise<TaskEnd> {
  const { store } = deps;
  const first = await store.expireOrder(task, false);
  if (!first.ok) return first;
  if (first.value.step === "settled") return { ok: true, value: first.value };

  const standing = await checkProviderPayments(
    {
      paymentAttemptId: first.value.payment_attempt_id,
      providerOrderId: first.value.provider_order_id,
    },
    {
      keyId: deps.config.razorpayKeyId,
      keySecret: deps.config.razorpayKeySecret,
    },
    {
      fetchPayments: deps.fetchPayments,
      store: deps.payments,
      report: deps.report,
    },
  );
  if (standing.standing === "unavailable")
    return store.settle(task, "retry", "provider_unavailable");
  if (standing.standing === "in_flight")
    return store.settle(
      task,
      "retry",
      "payment_in_flight",
      PAYMENT_RETRY_SECONDS,
    );
  if (standing.standing !== "clear")
    return store.settle(task, "retry", "payment_live", PAYMENT_RETRY_SECONDS);
  const second = await store.expireOrder(task, true);
  if (!second.ok) return second;
  return second.value.step === "settled"
    ? { ok: true, value: second.value }
    : store.settle(task, "retry", "unexpected_answer");
}
