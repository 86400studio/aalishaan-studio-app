import "server-only";

import { BAG_ROW } from "@/content/public/cart";
import { CHECKOUT_TEST_MODE } from "@/content/public/checkout";
import {
  ORDER_CONFIRMED,
  ORDER_PANEL,
  ORDER_RECEIPT,
  ORDER_TEST,
} from "@/content/public/order";
import { CONTACT_DETAILS } from "@/content/public/pages";
import type { Receipt } from "@/lib/schemas/receipts";

/**
 * The order-confirmation email — S1.8, NS-07 (interim). **Template pending owner approval** (OI-09): it is logged that
 * way with every message, and Production sends nothing (./config.ts). Every sentence is approved copy — the order
 * page's heading, line and status, the receipt's labels, thanks and contact lines, and, for a test order, its
 * disclosure — around the facts of the order. Nothing is added: no delivery date, no promise, no policy.
 *
 * A template version never changes once it has been used: a message that is tried again must be the same request, byte
 * for byte (0011 `message_begin_send` refuses another one). A new wording is a new version beside this one.
 *
 * Plain HTML with inline styles and a plain-text twin; no image, no font, no script, no tracking. Every value from the
 * order is escaped. The one link is the order's own page.
 */

export const CONFIRMATION_TEMPLATE = {
  id: "order-confirmation",
  version: 1,
  status: "pending_owner_approval",
} as const;

export type EmailContent = {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

type Content = {
  readonly receipt: Receipt;
  /** The order's own page (D-09, D-61). */
  readonly link: string;
};

function renderV1({ receipt, link }: Content): EmailContent {
  const status = ORDER_CONFIRMED.status(receipt.orderNumber);
  const totalLabel = receipt.synthetic
    ? CHECKOUT_TEST_MODE.totalLabel
    : ORDER_PANEL.amountPaid;
  const charges = receipt.charges ?? ORDER_PANEL.toBeConfirmed;
  const lines = receipt.lines.map((line) => ({
    title: line.title,
    spec: BAG_ROW.spec(line.orientation, line.finishName),
    quantity: BAG_ROW.quantity(line.quantity),
    total: line.total,
  }));

  const text = [
    ORDER_CONFIRMED.heading,
    ORDER_CONFIRMED.line,
    "",
    status,
    ...(receipt.synthetic ? ["", ORDER_TEST.disclosure] : []),
    "",
    `${ORDER_PANEL.order}${receipt.orderNumber}`,
    `${ORDER_PANEL.date}${receipt.date}`,
    "",
    ...lines.flatMap((line) => [
      line.title,
      line.spec,
      `${line.quantity} · ${line.total}`,
      "",
    ]),
    `${ORDER_PANEL.subtotal}: ${receipt.subtotal}`,
    `${ORDER_PANEL.shippingAndTax}: ${charges}`,
    `${totalLabel}: ${receipt.total}`,
    "",
    `${ORDER_RECEIPT.heading}: ${link}`,
    "",
    ORDER_RECEIPT.thanks,
    CONTACT_DETAILS.email,
    CONTACT_DETAILS.phoneDisplay,
    "",
  ].join("\n");

  const e = escapeHtml;
  const rows = lines
    .map(
      (line) =>
        `<tr><td style="padding:12px 0;border-bottom:1px dashed #bbbbbb"><strong>${e(line.title)}</strong><br><span style="color:#68645e;font-size:14px">${e(line.spec)}<br>${e(line.quantity)}</span></td><td align="right" valign="top" style="padding:12px 0;border-bottom:1px dashed #bbbbbb;white-space:nowrap">${e(line.total)}</td></tr>`,
    )
    .join("");
  const total = (label: string, value: string, strong = false) => {
    const cell = (inner: string) =>
      strong ? `<strong>${e(inner)}</strong>` : e(inner);
    return `<tr><td style="padding:8px 0">${cell(label)}</td><td align="right" style="padding:8px 0;white-space:nowrap">${cell(value)}</td></tr>`;
  };
  const html = `<!doctype html><html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(status)}</title></head><body style="margin:0;padding:24px 12px;background:#f3efe6;color:#191813;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffdf7"><tr><td style="padding:32px 26px"><h1 style="margin:0 0 8px;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:32px;line-height:1.2">${e(ORDER_CONFIRMED.heading)}</h1><p style="margin:0 0 16px">${e(ORDER_CONFIRMED.line)}</p><p style="margin:0 0 16px"><strong>${e(status)}</strong></p>${receipt.synthetic ? `<p style="margin:0 0 16px;font-size:14px;color:#68645e">${e(ORDER_TEST.disclosure)}</p>` : ""}<p style="margin:0 0 8px;font-size:14px">${e(ORDER_PANEL.order)}<strong>${e(receipt.orderNumber)}</strong><br>${e(ORDER_PANEL.date)}${e(receipt.date)}</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}${total(ORDER_PANEL.subtotal, receipt.subtotal)}${total(ORDER_PANEL.shippingAndTax, charges)}${total(totalLabel, receipt.total, true)}</table><p style="margin:24px 0"><a href="${e(link)}" style="display:inline-block;padding:12px 22px;background:#191813;color:#fffdf7;text-decoration:none">${e(ORDER_RECEIPT.heading)}</a></p><p style="margin:0 0 16px">${e(ORDER_RECEIPT.thanks)}</p><p style="margin:0;font-size:14px;color:#68645e">${e(CONTACT_DETAILS.email)}<br>${e(CONTACT_DETAILS.phoneDisplay)}</p></td></tr></table></td></tr></table></body></html>`;

  return { subject: status, text, html };
}

const VERSIONS: Readonly<Record<string, (content: Content) => EmailContent>> = {
  "order-confirmation@1": renderV1,
};

/** The message as its frozen template and version say it; null when this deployment does not know them. */
export function renderConfirmation(
  template: { id: string; version: number },
  content: Content,
): EmailContent | null {
  const key = `${template.id}@${template.version}`;
  return Object.hasOwn(VERSIONS, key) ? VERSIONS[key](content) : null;
}
