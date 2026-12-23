import "server-only";

import { ORDER_RECEIPT } from "@/content/public/order";
import { receiptFileName, type ReceiptViewRow } from "@/lib/schemas/receipts";

import { confirmationTokenHash } from "../checkout/tokens";
import { privilegedWorkStore, type WorkStore } from "../jobs/store";
import { isConfirmationToken } from "../order-confirmation";
import { readReceipt } from "./storage";

/**
 * The receipt behind an order's link — S1.8. The same capability as the order page (D-09, D-61): the token is held to
 * its shape, hashed, and looked up by that hash; there is no other way to a receipt. Only a confirmed order has one.
 */

export type ReceiptRead =
  | { readonly status: "ok"; readonly row: ReceiptViewRow }
  | { readonly status: "not_found" | "unavailable" };

export async function readOrderReceipt(
  token: unknown,
  store: () => WorkStore | null = privilegedWorkStore,
): Promise<ReceiptRead> {
  if (!isConfirmationToken(token)) return { status: "not_found" };
  const adapter = store();
  if (adapter === null) return { status: "unavailable" };
  const found = await adapter.receiptView(confirmationTokenHash(token));
  if (!found.ok) return { status: "unavailable" };
  return found.value === null
    ? { status: "not_found" }
    : { status: "ok", row: found.value };
}

export type DownloadDependencies = {
  read: (token: unknown) => Promise<ReceiptRead>;
  file: (document: {
    object_path: string;
    sha256: string;
    byte_size: number;
  }) => Promise<Uint8Array | null>;
  /** Where a sanitised reason code goes. */
  report: (message: string) => void;
};

function defaultDependencies(): DownloadDependencies {
  return {
    read: (token) => readOrderReceipt(token),
    file: (document) => readReceipt(document),
    report: (message) => console.error(message),
  };
}

/** Never kept by anything on the way, never indexed, never sent on as a referrer — with next.config.ts's own rules. */
const PRIVATE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      ...PRIVATE_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

/**
 * `GET /order/<token>/receipt` — the receipt PDF as a download. The link is checked first; the private file is read
 * only for a confirmed order whose file is recorded, and is sent only when it is the recorded file, byte for byte.
 * An unknown link is normally answered by src/proxy.ts with the designed 404 before this runs. An order with no file
 * (not confirmed, still being made, or not made) is sent back to its own page, which says how things stand.
 */
export async function downloadReceipt(
  token: string,
  deps: DownloadDependencies = defaultDependencies(),
): Promise<Response> {
  const read = await deps.read(token);
  if (read.status === "not_found") return plain(404, "Not found");
  if (read.status !== "ok") {
    deps.report("[receipt] could not be read");
    return plain(503, ORDER_RECEIPT.pdf.failed);
  }
  const { receipt, document } = read.row;
  if (receipt === null || document.state !== "stored")
    return new Response(null, {
      status: 303,
      headers: { ...PRIVATE_HEADERS, Location: `/order/${token}` },
    });
  const bytes = await deps.file(document);
  if (bytes === null) {
    deps.report("[receipt] stored file missing or changed");
    return plain(503, ORDER_RECEIPT.pdf.failed);
  }
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      ...PRIVATE_HEADERS,
      "Content-Type": "application/pdf",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `attachment; filename="${receiptFileName(receipt.order_number)}"`,
    },
  });
}
