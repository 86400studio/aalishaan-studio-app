import type { ReceiptDocumentState } from "@/lib/schemas/receipts";

/**
 * The receipt's question while its PDF is being made — is it there yet? — S1.8 (docs/sprint-prompts/
 * S1.8-worker-email-receipt.md §H.3 "Receipt"). Framework-free, so its rules are unit-tested; the React side is
 * ./receipt-machine.tsx.
 *
 * It is asked a bounded number of times, at growing intervals (the worker runs every few minutes), and it stops for
 * good as soon as the file is there or is known not to come, when the page is left, and when the questions run out. A
 * question that fails, and an answer that says nothing, change nothing: the next one is asked. The page itself is never
 * loaded again for this: a connection that is gone for a moment must not take the receipt off the screen.
 */

/** The wait before each question, in order: six questions in 11 min 45 s. */
export const DOCUMENT_POLL_DELAYS_MS: readonly number[] = [
  15_000, 30_000, 60_000, 120_000, 240_000, 240_000,
];

export type DocumentPollEnd = "stored" | "missing" | "exhausted" | "cancelled";

export type DocumentPollOptions = {
  /** One question; null when the server could not say. */
  ask: () => Promise<ReceiptDocumentState | null>;
  /** True once the page was left: the poll stops without another question. */
  cancelled: () => boolean;
  pause?: (milliseconds: number) => Promise<void>;
  delays?: readonly number[];
};

const pauseFor = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

/** Runs the questions to their end. Never throws. */
export async function runDocumentPoll({
  ask,
  cancelled,
  pause = pauseFor,
  delays = DOCUMENT_POLL_DELAYS_MS,
}: DocumentPollOptions): Promise<DocumentPollEnd> {
  for (const delay of delays) {
    await pause(delay);
    if (cancelled()) return "cancelled";
    let answer: ReceiptDocumentState | null;
    try {
      answer = await ask();
    } catch {
      continue;
    }
    if (cancelled()) return "cancelled";
    if (answer === "stored" || answer === "missing") return answer;
  }
  return "exhausted";
}
