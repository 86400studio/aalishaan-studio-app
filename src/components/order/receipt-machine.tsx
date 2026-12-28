"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { ORDER_RECEIPT } from "@/content/public/order";
import type { ReceiptDocumentState } from "@/lib/schemas/receipts";

import { runDocumentPoll } from "./document-poll";

/**
 * The receipt printer and its two actions — S1.8 (prototype/pages/order/demo/index.html:30 and prototype/shared/
 * commerce-r9.js:31–35, never imported). The paper itself is the server's render, handed in as `children`: without
 * JavaScript it is simply there, whole, and the PDF is a plain link. What the browser adds is the paper's one feed when
 * the page opens (under reduced motion the receipt is ready at once, as on the frozen page), the print button, and —
 * while the file is still being made — a bounded, slowing question to the server whether it is there yet
 * (./document-poll.ts). When its questions run out it says that the file is not ready and asks nothing more; without
 * JavaScript the page says so from the start.
 */

/** Without JavaScript the print button could do nothing: it is not shown (docs/DESIGN.md §9, as on the other pages). */
const NO_SCRIPT_CSS = "#print-receipt{display:none}";

export function ReceiptMachine({
  children,
  document: given,
  href,
  token,
  askDocument,
}: {
  children: ReactNode;
  /** How the PDF stood when the server rendered the page. */
  document: ReceiptDocumentState;
  /** The download's address: the order's own link with `/receipt`. */
  href: string;
  /** The page's own token — the capability the question is asked with. */
  token: string;
  askDocument: (token: string) => Promise<ReceiptDocumentState | null>;
}) {
  const output = useRef<HTMLDivElement>(null);
  const [feed, setFeed] = useState<"idle" | "printing" | "done">("idle");
  const [answer, setAnswer] = useState<
    "stored" | "missing" | "exhausted" | null
  >(null);

  useEffect(() => {
    const paper = output.current;
    if (paper === null) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const ready = requestAnimationFrame(() => setFeed("done"));
      return () => cancelAnimationFrame(ready);
    }
    paper.style.setProperty("--receipt-height", `${paper.scrollHeight}px`);
    const finish = () => {
      paper.classList.remove("is-printing");
      setFeed("done");
    };
    paper.addEventListener("animationend", finish, { once: true });
    paper.classList.add("is-printing");
    const frame = requestAnimationFrame(() => setFeed("printing"));
    return () => {
      cancelAnimationFrame(frame);
      paper.removeEventListener("animationend", finish);
      paper.classList.remove("is-printing");
    };
  }, []);

  const waiting = given === "waiting";
  useEffect(() => {
    if (!waiting) return;
    let left = false;
    void runDocumentPoll({
      ask: () => askDocument(token),
      cancelled: () => left,
    }).then((end) => {
      if (!left && end !== "cancelled") setAnswer(end);
    });
    return () => {
      left = true;
    };
  }, [askDocument, token, waiting]);

  const late = waiting && answer === "exhausted";
  const pdf: ReceiptDocumentState =
    waiting && (answer === "stored" || answer === "missing") ? answer : given;

  return (
    <>
      <div className="receipt-machine">
        <div className="receipt-printer">
          <div className="receipt-machine-header">
            <div>
              <strong>{ORDER_RECEIPT.brand}</strong>
              <p id="receipt-print-status" role="status">
                {feed === "idle"
                  ? ORDER_RECEIPT.heading
                  : feed === "printing"
                    ? ORDER_RECEIPT.printing
                    : ORDER_RECEIPT.ready}
              </p>
            </div>
            <span aria-hidden="true">✦</span>
          </div>
          <div className="receipt-slot" aria-hidden="true" />
        </div>
        <div className="receipt-output" ref={output}>
          {children}
        </div>
      </div>
      <div className="receipt-actions" id="receipt-actions">
        {pdf === "stored" ? (
          // A plain link: the browser saves the file the server answers with. Nothing is fetched ahead.
          <a
            className="button button--primary"
            id="download-receipt"
            href={href}
          >
            {ORDER_RECEIPT.pdf.download}
          </a>
        ) : pdf === "waiting" && !late ? (
          <button
            type="button"
            className="button button--primary"
            id="download-receipt"
            disabled
          >
            {ORDER_RECEIPT.pdf.preparing}
          </button>
        ) : null}
        <button
          type="button"
          className="button button--secondary"
          id="print-receipt"
          onClick={() => window.print()}
        >
          {ORDER_RECEIPT.print}
        </button>
        <noscript>
          <style>{NO_SCRIPT_CSS}</style>
        </noscript>
      </div>
      {waiting || pdf === "missing" ? (
        // While the file is being made: a live region that is in the page from the start, so that its line is announced.
        // The file's arrival is said there too, unseen: the eye has the link that takes the button's place.
        <p
          className={
            pdf === "stored" ? "visually-hidden" : "flow-fine receipt-note"
          }
          role="status"
        >
          {late
            ? ORDER_RECEIPT.pdf.waiting
            : pdf === "missing"
              ? ORDER_RECEIPT.pdf.failed
              : pdf === "stored"
                ? ORDER_RECEIPT.pdf.download
                : null}
        </p>
      ) : null}
      {waiting ? (
        <noscript>
          <p className="flow-fine receipt-note">{ORDER_RECEIPT.pdf.waiting}</p>
        </noscript>
      ) : null}
    </>
  );
}
