import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { OrderConfirmation } from "@/components/order/order-confirmation";
import { PublicPage } from "@/components/shell/public-page";
import { ORDER_HEAD } from "@/content/public/order";
import { orderViewOf } from "@/lib/schemas/order-confirmation";
import { receiptOf } from "@/lib/schemas/receipts";
import { readOrder } from "@/lib/server/order-confirmation";
import { readOrderReceipt } from "@/lib/server/receipts/read";
import "@/styles/commerce.css";
import "@/styles/checkout.css";
import "@/styles/order.css";

import { orderStatusAction, receiptDocumentAction } from "./actions";

/**
 * An order's own page — S1.7 (docs/TECH-ARCHITECTURE.md §3a `/order/[token]`, D-09 as amended by D-61;
 * prototype/pages/order/demo/index.html for the layout and the confirmed copy; docs/sprint-prompts/
 * S1.7-razorpay-verification.md §H.3 "Order page"). The address is the capability: whoever holds the link sees
 * this one order — its state from the database (confirmed / confirming / failed), its rows and its totals, and, on a
 * confirmed order's receipt (S1.8), the PIN code it goes to and how it was paid — and nothing else of the customer.
 *
 * - **Rendered per request, never cached, never built ahead**: no `generateStaticParams`, no token is known at
 *   build time, and the response is `no-store` (next.config.ts adds the route's own cache and referrer headers).
 * - **Never indexed**, whatever the site's own noindex becomes at launch: the page's `robots` and its
 *   `no-referrer` policy are its own. The token appears in no metadata.
 * - **An unknown or malformed token is the designed 404** — answered by src/proxy.ts before this file is reached
 *   (a page's own `notFound()` cannot draw the designed page on the server while the global 404 is on:
 *   docs/PROJECT-STATUS.md §10 #23 (j)). The `notFound()` below is the same answer for a request that reaches
 *   the page anyway.
 * - **An order that cannot be read is not a missing order**: the page throws, and the public error boundary
 *   shows the designed "temporary interruption" page. The message carries no token.
 * - **S1.8 — a confirmed order's receipt** is a second read under the same token. If it fails, the page still shows the
 *   order as it did before: a receipt that cannot be read is not an order that cannot be read.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: ORDER_HEAD.title,
  description: ORDER_HEAD.description,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function OrderPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const read = await readOrder(token);
  if (read.status !== "ok") {
    if (read.status === "not_found") notFound();
    throw new Error("the order could not be read");
  }
  const view = orderViewOf(read.row);
  const found =
    view.status.state === "confirmed" ? await readOrderReceipt(token) : null;
  const receipt =
    found?.status === "ok" && found.row.receipt !== null
      ? {
          receipt: receiptOf(found.row.receipt),
          document: found.row.document.state,
        }
      : null;
  return (
    <PublicPage variant="commerce">
      <OrderConfirmation
        view={view}
        token={token}
        ask={orderStatusAction}
        askDocument={receiptDocumentAction}
        receipt={receipt}
      />
    </PublicPage>
  );
}
