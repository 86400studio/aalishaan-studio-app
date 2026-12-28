import { z } from "zod";

import { nullablePaiseSchema, paiseSchema } from "@/lib/schemas/money";
import { orderNumberSchema } from "@/lib/schemas/orders";
import { formatRupees } from "@/lib/money";

import { snapshotItemSchema } from "./order-confirmation";

/**
 * The receipt of a confirmed order — S1.8 (docs/sprint-prompts/S1.8-worker-email-receipt.md §H.3 "Receipt"). Pure and
 * browser-safe: the shape the database answers with (0011_messages `receipt_facts` / `order_receipt_view`) and the one
 * projection the order page, the PDF and the confirmation email are all made from, so that the three can never state
 * different items, dates or amounts.
 *
 * It is a record of what was paid for, never a tax invoice (S2.15): it states no tax number and no invoice number, and
 * a charge the owner has not supplied stays "To be confirmed", never a zero. It carries the PIN code the order goes
 * to and nothing else of the customer.
 */

const timestamp = z.string().transform((value, ctx) => {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    ctx.addIssue({ code: "custom", message: "not a timestamp" });
    return z.NEVER;
  }
  return new Date(time);
});

/** `receipt_facts` — the facts of a confirmed order. */
export const receiptFactsSchema = z.strictObject({
  order_number: orderNumberSchema,
  confirmed_at: timestamp,
  synthetic: z.boolean(),
  currency: z.literal("INR"),
  subtotal_paise: paiseSchema,
  shipping_paise: nullablePaiseSchema,
  tax_paise: nullablePaiseSchema,
  total_paise: paiseSchema,
  pincode: z
    .string()
    .regex(/^[1-9][0-9]{5}$/)
    .nullable(),
  /** The provider's own word for how the payment was made, from its signed event; null when it did not say. */
  payment_method: z.string().max(60).nullable(),
  items: z.array(snapshotItemSchema).min(1).max(66),
});
export type ReceiptFacts = z.infer<typeof receiptFactsSchema>;

/** Where the order's PDF stands. `object_path` is for the server only. */
export const receiptDocumentSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("stored"),
    object_path: z
      .string()
      .regex(/^orders\/[0-9a-f-]{36}\/receipt-v[1-9][0-9]{0,3}\.pdf$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    byte_size: z.number().int().min(1).max(1048576),
  }),
  z.strictObject({ state: z.literal("waiting") }),
  z.strictObject({ state: z.literal("missing") }),
]);
export type ReceiptDocument = z.infer<typeof receiptDocumentSchema>;

/** `order_receipt_view` — the receipt behind a confirmation link. */
export const receiptViewRowSchema = z.strictObject({
  receipt: receiptFactsSchema.nullable(),
  document: receiptDocumentSchema,
});
export type ReceiptViewRow = z.infer<typeof receiptViewRowSchema>;

/** What a page may know of the PDF: whether it can be downloaded — never where it is stored. */
export type ReceiptDocumentState = ReceiptDocument["state"];

/**
 * How the payment was made, in the checkout's own words (src/content/public/checkout.ts). A method the checkout does
 * not name is not given a name here: its line is left out.
 */
export const RECEIPT_PAYMENT_METHODS: Readonly<Record<string, string>> = {
  upi: "UPI",
  card: "Card",
  netbanking: "Net banking",
  wallet: "Wallet",
};

/** A date and time in the studio's time zone (D-18), as the frozen receipt writes a date. */
export function studioDate(value: Date | string): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(typeof value === "string" ? new Date(value) : value);
}

export type ReceiptLine = {
  readonly variantCode: string;
  readonly slug: string;
  readonly title: string;
  readonly finishCode: string;
  readonly finishName: string;
  readonly orientation: "Portrait" | "Landscape";
  readonly quantity: number;
  /** "₹22,000" — the price of one. */
  readonly unit: string;
  /** "₹44,000" — the line's total. */
  readonly total: string;
};

/** Everything a receipt shows, as text. Money is formatted from exact paise; nothing is computed here but a sum. */
export type Receipt = {
  readonly orderNumber: string;
  readonly date: string;
  readonly paymentMethod: string | null;
  readonly pincode: string | null;
  readonly synthetic: boolean;
  readonly lines: readonly ReceiptLine[];
  readonly subtotal: string;
  /** Shipping and tax together once both are known; null while either is not. */
  readonly charges: string | null;
  readonly total: string;
};

export function receiptOf(facts: ReceiptFacts): Receipt {
  const method = facts.payment_method;
  return {
    orderNumber: facts.order_number,
    date: studioDate(facts.confirmed_at),
    paymentMethod:
      method !== null && Object.hasOwn(RECEIPT_PAYMENT_METHODS, method)
        ? RECEIPT_PAYMENT_METHODS[method]
        : null,
    pincode: facts.pincode,
    synthetic: facts.synthetic,
    lines: facts.items.map((item) => ({
      variantCode: item.variant_code,
      slug: item.artwork_slug,
      title: item.artwork_title,
      finishCode: item.finish_code,
      finishName: item.finish_name,
      orientation: item.orientation,
      quantity: item.quantity,
      unit: formatRupees(item.unit_price_paise),
      total: formatRupees(item.line_total_paise),
    })),
    subtotal: formatRupees(facts.subtotal_paise),
    charges:
      facts.shipping_paise === null || facts.tax_paise === null
        ? null
        : formatRupees(facts.shipping_paise + facts.tax_paise),
    total: formatRupees(facts.total_paise),
  };
}

/** The file name of the downloaded receipt (prototype/shared/commerce-r9.js:35). The order number is held to shape. */
export function receiptFileName(orderNumber: string): string {
  return `Aalishaan-${orderNumberSchema.parse(orderNumber)}-receipt.pdf`;
}
