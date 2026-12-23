import "server-only";

import path from "node:path";

import {
  Document,
  Font,
  Page,
  renderToBuffer,
  StyleSheet,
  Text,
  View,
} from "@react-pdf/renderer";

import { BAG_ROW } from "@/content/public/cart";
import { CHECKOUT_TEST_MODE } from "@/content/public/checkout";
import { ORDER_PANEL, ORDER_RECEIPT, ORDER_TEST } from "@/content/public/order";
import { CONTACT_DETAILS } from "@/content/public/pages";
import {
  receiptOf,
  type Receipt,
  type ReceiptFacts,
} from "@/lib/schemas/receipts";

/**
 * The receipt as a PDF — S1.8 (D-10: `@react-pdf/renderer` 4.9.2; the frozen receipt is prototype/shared/
 * receipt-pdf.js, a canvas in the browser, never imported). A4 on the receipt's paper, the same lines as the receipt on
 * the order page (src/components/order/receipt.tsx): both are made from one projection of the same stored facts.
 *
 * - **The font** is Noto Sans (SIL Open Font License, ./fonts/OFL.txt) — it has the ₹ sign, which the site's own fonts do
 *   not. It is read from this folder on the server; nothing is fetched. next.config.ts ships the folder with the
 *   worker's function, the only one that makes a PDF (`outputFileTracingIncludes`).
 * - **Ligatures are off**: with them the "fi" of "To be confirmed" is one glyph and copied text loses a letter.
 * - **The same facts give the same bytes**: the document's dates are the order's own, never the clock's.
 * - **The line height stands on the body, never on the page**: the footer names the sheet's number, so the library lays it
 *   out again on every pass, and each pass multiplies an inherited line height by the font size once more. A footer that
 *   inherits one is thousands of points high and stands far above the sheet (tests/unit/receipt.test.ts).
 * - It is not a tax invoice, and does not call itself one (S2.15).
 */

const FAMILY = "Aalishaan Receipt";
const FONT_FOLDER = path.join(process.cwd(), "src/lib/server/receipts/fonts");

let registered = false;
function registerFont(): void {
  if (registered) return;
  Font.register({
    family: FAMILY,
    fonts: [
      { src: path.join(FONT_FOLDER, "NotoSans-Regular.ttf"), fontWeight: 400 },
      { src: path.join(FONT_FOLDER, "NotoSans-SemiBold.ttf"), fontWeight: 600 },
    ],
  });
  // Words are never broken with a hyphen that is not in them.
  Font.registerHyphenationCallback((word) => [word]);
  registered = true;
}

/** The receipt's colours (prototype/shared/receipt-pdf.js:14–18). */
const PAPER = "#fffdf7";
const INK = "#191813";
const SOFT = "#68645e";
const RULE = "#c9c2b9";

const styles = StyleSheet.create({
  page: {
    fontFamily: FAMILY,
    paddingTop: 48,
    paddingHorizontal: 44,
    paddingBottom: 64,
    backgroundColor: PAPER,
    color: INK,
    fontFeatureSettings: { liga: 0 },
  },
  body: { fontSize: 10.5, lineHeight: 1.5 },
  brand: { fontWeight: 600, letterSpacing: 1 },
  heading: { fontSize: 22, fontWeight: 600, marginTop: 14, lineHeight: 1.3 },
  strong: { fontWeight: 600 },
  soft: { fontSize: 9.5, color: SOFT },
  rule: {
    borderBottomWidth: 1,
    borderBottomStyle: "dashed",
    borderBottomColor: RULE,
    marginVertical: 14,
  },
  item: { marginBottom: 12 },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 16,
    marginBottom: 4,
  },
  thanks: { fontSize: 12, marginBottom: 8 },
  footer: {
    position: "absolute",
    bottom: 28,
    left: 44,
    right: 44,
    fontSize: 8,
    color: SOFT,
  },
});

function Total({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <View style={strong ? [styles.row, styles.strong] : styles.row}>
      <Text>{label}</Text>
      <Text>{value}</Text>
    </View>
  );
}

function ReceiptDocument({
  receipt,
  issued,
}: {
  receipt: Receipt;
  issued: Date;
}) {
  return (
    <Document
      title={`${ORDER_RECEIPT.heading} — ${receipt.orderNumber}`}
      author={ORDER_RECEIPT.brand}
      creator={ORDER_RECEIPT.brand}
      producer={ORDER_RECEIPT.brand}
      language="en-IN"
      creationDate={issued}
      modificationDate={issued}
    >
      <Page size="A4" style={styles.page}>
        <View style={styles.body}>
          <Text style={styles.brand}>{ORDER_RECEIPT.brand.toUpperCase()}</Text>
          <Text style={styles.heading}>{ORDER_RECEIPT.heading}</Text>
          {receipt.synthetic ? (
            <Text style={styles.soft}>{ORDER_TEST.disclosure}</Text>
          ) : null}
          <View style={styles.rule} />
          <Text>
            {ORDER_PANEL.order}
            <Text style={styles.strong}>{receipt.orderNumber}</Text>
          </Text>
          <Text>
            {ORDER_PANEL.date}
            {receipt.date}
          </Text>
          {receipt.paymentMethod === null ? null : (
            <Text>
              {ORDER_RECEIPT.paymentMethod}
              {receipt.paymentMethod}
            </Text>
          )}
          {receipt.pincode === null ? null : (
            <Text>
              {ORDER_RECEIPT.pincode}
              {receipt.pincode}
            </Text>
          )}
          <View style={styles.rule} />
          {receipt.lines.map((line, index) => (
            <View key={line.variantCode} style={styles.item} wrap={false}>
              <Text style={styles.strong}>{`${index + 1}. ${line.title}`}</Text>
              <Text style={styles.soft}>
                {BAG_ROW.spec(line.orientation, line.finishName)}
              </Text>
              <Text>{`${line.unit} × ${line.quantity} = ${line.total}`}</Text>
            </View>
          ))}
          <View style={styles.rule} />
          <View wrap={false}>
            <Total
              label={ORDER_PANEL.subtotal}
              value={receipt.subtotal}
              strong
            />
            <Total
              label={ORDER_PANEL.shippingAndTax}
              value={receipt.charges ?? ORDER_PANEL.toBeConfirmed}
            />
            <Total
              label={
                receipt.synthetic
                  ? CHECKOUT_TEST_MODE.totalLabel
                  : ORDER_PANEL.amountPaid
              }
              value={receipt.total}
              strong
            />
            <View style={styles.rule} />
            <Text style={styles.thanks}>{ORDER_RECEIPT.thanks}</Text>
            <Text style={styles.soft}>{CONTACT_DETAILS.email}</Text>
            <Text style={styles.soft}>{CONTACT_DETAILS.phoneDisplay}</Text>
          </View>
        </View>
        <Text
          fixed
          style={styles.footer}
          render={({ pageNumber, totalPages }) =>
            `${ORDER_RECEIPT.brand} · ${receipt.orderNumber} · ${pageNumber} / ${totalPages}`
          }
        />
      </Page>
    </Document>
  );
}

export async function renderReceiptPdf(
  facts: ReceiptFacts,
): Promise<Uint8Array> {
  registerFont();
  return renderToBuffer(
    <ReceiptDocument receipt={receiptOf(facts)} issued={facts.confirmed_at} />,
  );
}
