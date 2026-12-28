import type { BagLine } from "@/components/commerce/bag-lines";
import { CheckoutRow } from "@/components/checkout/checkout-row";
import { BAG_ROW } from "@/content/public/cart";
import { CHECKOUT_TEST_MODE } from "@/content/public/checkout";
import { ORDER_PANEL, ORDER_RECEIPT, ORDER_TEST } from "@/content/public/order";
import { CONTACT_DETAILS } from "@/content/public/pages";
import type { FinishCode } from "@/lib/schemas/catalogue";
import type { Receipt } from "@/lib/schemas/receipts";
import { catalogueImage } from "@/lib/site-images";

/**
 * The receipt's paper on the order page — S1.8 (prototype/shared/commerce-r9.js:29, never imported; the sample lines are
 * not ported). A server component made from the same projection of the same stored facts as the PDF
 * (src/lib/server/receipts/pdf.tsx) and the email. Shown only for a confirmed order. A test order says that it is one
 * and names its amount "Test total"; "Amount paid" is a real order's verified captured amount.
 */
export function ReceiptPaper({ receipt }: { receipt: Receipt }) {
  const rows: BagLine[] = receipt.lines.map((line) => {
    const finish = line.finishCode as FinishCode;
    const large = catalogueImage(line.slug, `frame-${finish}`, "1200");
    return {
      code: line.variantCode,
      slug: line.slug,
      finish,
      finishName: line.finishName,
      quantity: line.quantity,
      title: line.title,
      href: `/artworks/${line.slug}`,
      spec: BAG_ROW.spec(line.orientation, line.finishName),
      alt: BAG_ROW.alt(line.title, line.finishName),
      image: {
        src: large,
        srcSet: `${catalogueImage(line.slug, `frame-${finish}`, "480")} 480w, ${large} 1200w`,
      },
      price: {
        status: "priced",
        line: line.total,
        each: line.quantity > 1 ? line.unit : null,
      },
    };
  });
  return (
    <div id="confirmation" className="receipt-paper">
      <span className="eyebrow">{ORDER_RECEIPT.brand}</span>
      <h2>{ORDER_RECEIPT.heading}</h2>
      {receipt.synthetic ? (
        <p className="flow-fine">{ORDER_TEST.disclosure}</p>
      ) : null}
      <div className="receipt-meta">
        {ORDER_PANEL.order}
        <strong>{receipt.orderNumber}</strong>
        <br />
        {ORDER_PANEL.date}
        {receipt.date}
        {receipt.paymentMethod === null ? null : (
          <>
            <br />
            {ORDER_RECEIPT.paymentMethod}
            {receipt.paymentMethod}
          </>
        )}
        {receipt.pincode === null ? null : (
          <>
            <br />
            {ORDER_RECEIPT.pincode}
            {receipt.pincode}
          </>
        )}
      </div>
      <div id="order-items">
        {rows.map((line) => (
          <CheckoutRow key={line.code} line={line} />
        ))}
      </div>
      <dl className="flow-totals">
        <div>
          <dt>{ORDER_PANEL.subtotal}</dt>
          <dd>{receipt.subtotal}</dd>
        </div>
        <div>
          <dt>{ORDER_PANEL.shippingAndTax}</dt>
          <dd>{receipt.charges ?? ORDER_PANEL.toBeConfirmed}</dd>
        </div>
        <div>
          <dt>
            {receipt.synthetic
              ? CHECKOUT_TEST_MODE.totalLabel
              : ORDER_PANEL.amountPaid}
          </dt>
          <dd data-order-total="">{receipt.total}</dd>
        </div>
      </dl>
      <p className="receipt-thanks">{ORDER_RECEIPT.thanks}</p>
      <p className="flow-fine">
        {CONTACT_DETAILS.email}
        <br />
        {CONTACT_DETAILS.phoneDisplay}
      </p>
    </div>
  );
}
