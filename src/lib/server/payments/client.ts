import "server-only";

import { createPrivilegedClient } from "../supabase";
import { createPaymentStore, type PaymentStore } from "./store";

/**
 * The payments' adapter over the privileged client — S1.7. One client per call (src/lib/server/supabase.ts), handed
 * to the adapter as the one capability it needs: a function call by name. Only the SQLSTATE of a database error is
 * passed on; its message, detail and hint stay here, unread. `null` when the privileged client cannot be made
 * (the configuration is missing or does not resolve to the project this deployment must use).
 *
 * `limitMs` bounds the calls that BOUNDED_READS leaves unbounded. Only the worker gives one (../jobs/route.ts): what a
 * write that was cut off has done does not matter there — the task is tried again and judged from the start.
 */
export function privilegedPaymentStore(limitMs?: number): PaymentStore | null {
  const privileged = createPrivilegedClient();
  if (!privileged.ok) return null;
  const { client } = privileged;
  return createPaymentStore(async (name, args) => {
    const call = client.rpc(name, args);
    const limit = BOUNDED_READS.has(name) ? ORDER_READ_TIMEOUT_MS : limitMs;
    const { data, error } = await (limit === undefined
      ? call
      : call.abortSignal(AbortSignal.timeout(limit)));
    return { data, error: error ? { code: error.code } : null };
  });
}

/**
 * How long the order page's one read may take — in the proxy and in the page — before it is answered `unavailable`
 * (the page's temporary error), as the catalogue's reads are bounded: a stalled database never holds an order
 * request until the platform cuts it off. Only reads are bounded: a write cut off has an outcome nobody knows. The
 * checkout's read of a verified return's evidence (0010) is bounded the same way: cut off, it is no evidence — no
 * link — never a held request.
 */
export const ORDER_READ_TIMEOUT_MS = 5000;
const BOUNDED_READS: ReadonlySet<string> = new Set([
  "order_confirmation_view",
  "payment_return_verified",
]);
