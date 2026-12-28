import "server-only";

import { createHash } from "node:crypto";

import { createPrivilegedClient } from "../supabase";

/**
 * The private receipt files — S1.8 (0011_messages: the bucket `receipts`, not public, no storage policy; docs/
 * TECH-ARCHITECTURE.md §7). Only the secret-key client of the server reaches them; no public or signed address is ever
 * made. A path is made of the order's internal id alone — no order number, name or token.
 */

export const RECEIPTS_BUCKET = "receipts";

/** How long one Storage call may take. An upload that is given up may still arrive: the next try finds the file. */
export const STORAGE_TIMEOUT_MS = 8000;

export type StoredReceipt = {
  readonly sha256: string;
  readonly byteSize: number;
};

/** The two Storage operations a receipt needs. */
export type ReceiptFiles = {
  /** Creates the file; false when it could not, a file already there included. It never replaces one. */
  create: (path: string, pdf: Uint8Array) => Promise<boolean>;
  read: (path: string) => Promise<Uint8Array | null>;
};

const ORDER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The one place of an order's receipt — the same rule the database holds (0011 `receipt_documents`). */
export function receiptPath(orderId: string, templateVersion: number): string {
  if (!ORDER_ID.test(orderId) || !Number.isSafeInteger(templateVersion))
    throw new RangeError("not an order id");
  return `orders/${orderId}/receipt-v${templateVersion}.pdf`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The two calls of the Storage client a receipt needs, as that client has them. */
export type ReceiptBucket = {
  upload: (
    path: string,
    pdf: Uint8Array,
    options: { contentType: string; cacheControl: string; upsert: false },
  ) => PromiseLike<{ error: unknown }>;
  download: (
    path: string,
  ) => PromiseLike<{ data: Blob | null; error: unknown }>;
};

/** The call's own answer, or a rejection when it takes too long: the client has no limit of its own. */
async function inTime<T>(call: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("storage timeout")),
          STORAGE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function receiptFilesIn(bucket: ReceiptBucket): ReceiptFiles {
  return {
    async create(path, pdf) {
      const { error } = await inTime(
        bucket.upload(path, pdf, {
          contentType: "application/pdf",
          cacheControl: "0",
          upsert: false,
        }),
      );
      return error === null;
    },
    async read(path) {
      const { data, error } = await inTime(bucket.download(path));
      return error || data === null
        ? null
        : new Uint8Array(await data.arrayBuffer());
    },
  };
}

export function privilegedReceiptFiles(): ReceiptFiles | null {
  const privileged = createPrivilegedClient();
  return privileged.ok
    ? receiptFilesIn(privileged.client.storage.from(RECEIPTS_BUCKET))
    : null;
}

/**
 * Keeps an order's receipt at its path, once. When the file cannot be created — it is already there, from a run that
 * was cut off before it could record it, or the answer was lost — the file that is there is read back. It is this
 * order's receipt only when it is, byte for byte, the one just made from the order's own facts (the same facts give the
 * same bytes on the same Node version: ./pdf.tsx). Any other file — another order's receipt among them — is a
 * `mismatch`: it is not recorded, not replaced and not removed, and a person looks at it (docs/HANDOFF.md §4). Null when
 * Storage did not answer.
 */
export async function keepReceipt(
  orderId: string,
  templateVersion: number,
  pdf: Uint8Array,
  files: ReceiptFiles | null = privilegedReceiptFiles(),
): Promise<StoredReceipt | "mismatch" | null> {
  if (files === null) return null;
  const path = receiptPath(orderId, templateVersion);
  try {
    if (!(await files.create(path, pdf))) {
      const there = await files.read(path);
      if (there === null) return null;
      if (Buffer.compare(there, pdf) !== 0) return "mismatch";
    }
    return { sha256: sha256Hex(pdf), byteSize: pdf.byteLength };
  } catch {
    return null;
  }
}

/** The stored file, only when it is exactly the one the database recorded. */
export async function readReceipt(
  document: { object_path: string; sha256: string; byte_size: number },
  files: ReceiptFiles | null = privilegedReceiptFiles(),
): Promise<Uint8Array | null> {
  if (files === null) return null;
  try {
    const bytes = await files.read(document.object_path);
    return bytes !== null &&
      bytes.byteLength === document.byte_size &&
      sha256Hex(bytes) === document.sha256
      ? bytes
      : null;
  } catch {
    return null;
  }
}
