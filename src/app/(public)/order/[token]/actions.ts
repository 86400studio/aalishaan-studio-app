"use server";

import { headers } from "next/headers";

import type { OrderStatusAnswer } from "@/lib/schemas/order-confirmation";
import type { ReceiptDocumentState } from "@/lib/schemas/receipts";
import { clientAddressOf } from "@/lib/server/login-throttle";
import { orderStatus } from "@/lib/server/order-confirmation";
import { readOrderReceipt } from "@/lib/server/receipts/read";

/**
 * The order page's status question — S1.7 (src/lib/server/order-confirmation.ts `orderStatus`). Asked by the page
 * while it shows "confirming", with the page's own token: the token is the only authority, and the answer is the
 * order's state and nothing else — no number, no amount, no detail. Both arguments are untrusted: a token of
 * another shape is "no such order"; `askProvider` counts only when it is exactly `true`, and what it permits is
 * decided on the server. Reading changes nothing; nothing here throws to the browser.
 */
export async function orderStatusAction(
  token: unknown,
  askProvider: unknown,
): Promise<OrderStatusAnswer> {
  try {
    let address = "";
    try {
      address = clientAddressOf(await headers());
    } catch {
      address = "";
    }
    return await orderStatus(token, {
      askProvider: askProvider === true,
      address,
    });
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * The receipt's question while its PDF is being made — S1.8 (src/lib/server/receipts/read.ts). Asked with the page's own
 * token, under the same rules: the token is the only authority and is untrusted here, and the answer is one word — the
 * file is there, is being made, or will not come — never where it is stored nor anything of the order. null: there is
 * nothing to say (no such order, one that is not confirmed, or a read that failed). Reading changes nothing.
 */
export async function receiptDocumentAction(
  token: unknown,
): Promise<ReceiptDocumentState | null> {
  try {
    const found = await readOrderReceipt(token);
    return found.status === "ok" && found.row.receipt !== null
      ? found.row.document.state
      : null;
  } catch {
    return null;
  }
}
