import "server-only";

import { z } from "zod";

import type { SendResult } from "@/lib/schemas/messages";

/**
 * Resend's send endpoint — S1.8 (D-06; https://resend.com/docs/api-reference/emails/send-email and
 * …/dashboard/emails/idempotency-keys, read 2026-12-22). One HTTP request through the platform's `fetch`, no SDK.
 *
 * - The request is a string built beforehand (./confirmation-template.ts): the same bytes on every try, under the same
 *   `Idempotency-Key`. For 24 hours Resend answers a repeat of that pair with the first answer and sends nothing.
 * - What comes back is sorted by one question — may this message have been taken?
 *     `accepted`     200 with an id: Resend took it. It is not "delivered", and nothing here says so.
 *     `unknown`      no usable answer: a timeout, a broken connection, a 5xx, an unreadable 200, or the same key
 *                    still being worked on. The message may have been taken; only the same key may try again.
 *     `not_accepted` 401, 403 or 429: Resend took nothing and says so. Tried again later.
 *     `refused`      any other 4xx: it will never take this request.
 *     `conflict`     Resend holds another request under this key.
 * - The answer's own text is never kept, logged or stored: only Resend's enumerated error name is read, and only to
 *   tell the two meanings of 409 and the quota cases of 429 apart.
 */

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
export const RESEND_TIMEOUT_MS = 10_000;
/** Resend refuses a request without one. */
const USER_AGENT = "order-mailer/1";
/** How long to wait when the account's daily or monthly quota is used up. */
export const QUOTA_RETRY_SECONDS = 6 * 60 * 60;

const acceptedSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,120}$/),
});

async function errorName(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    const name =
      typeof body === "object" && body !== null
        ? (body as { name?: unknown }).name
        : null;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/** `Retry-After` in whole seconds, kept between a minute and a day; undefined when absent or not a number. */
function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null || !/^\d{1,9}$/.test(value)) return undefined;
  return Math.min(86_400, Math.max(60, Number(value)));
}

export async function sendWithResend(
  request: { body: string; idempotencyKey: string },
  apiKey: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<SendResult> {
  let response: Response;
  try {
    response = await fetcher(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": request.idempotencyKey,
        "User-Agent": USER_AGENT,
      },
      body: request.body,
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    return { result: "unknown", code: "provider_unreachable" };
  }

  if (response.status === 200 || response.status === 201) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { result: "unknown", code: "provider_answer_unreadable" };
    }
    const accepted = acceptedSchema.safeParse(body);
    return accepted.success
      ? { result: "accepted", code: "accepted", messageId: accepted.data.id }
      : { result: "unknown", code: "provider_answer_unreadable" };
  }
  if (response.status === 409)
    return (await errorName(response)) === "invalid_idempotent_request"
      ? { result: "conflict", code: "provider_key_conflict" }
      : { result: "unknown", code: "provider_in_progress" };
  if (response.status === 429) {
    const name = await errorName(response);
    return name === "daily_quota_exceeded" || name === "monthly_quota_exceeded"
      ? {
          result: "not_accepted",
          code: "provider_quota",
          retrySeconds: QUOTA_RETRY_SECONDS,
        }
      : {
          result: "not_accepted",
          code: "provider_rate_limited",
          retrySeconds: retryAfter(response),
        };
  }
  if (response.status === 401 || response.status === 403)
    return { result: "not_accepted", code: "provider_denied" };
  if (response.status >= 400 && response.status < 500)
    return { result: "refused", code: "provider_refused" };
  return { result: "unknown", code: "provider_error" };
}
