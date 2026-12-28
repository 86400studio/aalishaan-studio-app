import "server-only";

import { z } from "zod";

import {
  beginSendSchema,
  deadLetterSchema,
  expireStepSchema,
  preparedConfirmationSchema,
  workClaimSchema,
  workSettledSchema,
  type BeginSend,
  type DeadLetter,
  type ExpireStep,
  type MessageTerms,
  type PreparedConfirmation,
  type SendResult,
  type WorkClaim,
  type WorkSettled,
  type WorkTask,
} from "@/lib/schemas/messages";
import {
  receiptFactsSchema,
  receiptViewRowSchema,
  type ReceiptFacts,
  type ReceiptViewRow,
} from "@/lib/schemas/receipts";

import type { RpcCall } from "../checkout/store";
import { createPrivilegedClient } from "../supabase";

/**
 * The worker's database adapter — S1.8 (supabase/migrations/0011_messages.sql and 0012_alerted_death.sql; docs/
 * database-changes/S1.8-0011-messages.md). One method per function of the migrations, each one PostgREST request and
 * therefore one transaction; no `.from(…)`, no separate writes.
 *
 * - Every call about a task carries its lease. The database refuses a caller whose claim is over (`lease_lost`), so
 *   a worker that was cut off and comes back can never settle, send for or overwrite the next one's attempt.
 * - Every answer is parsed before it is used; one that does not parse is `unavailable`, never a guess.
 * - Every refusal is one enumerated reason, mapped from the function's custom SQLSTATE (class ZW). The message,
 *   detail and hint of a database error are never read, logged or returned.
 */

export const WORK_REFUSALS = {
  ZW001: "invalid_request",
  ZW010: "lease_lost",
  ZW011: "task_mismatch",
  ZW012: "state_conflict",
} as const;

export type WorkRefusal =
  (typeof WORK_REFUSALS)[keyof typeof WORK_REFUSALS] | "unavailable";

export type WorkResult<T> =
  { ok: true; value: T } | { ok: false; refusal: WorkRefusal };

export type PreparedReceipt =
  | (WorkSettled & { step: "settled" })
  | { step: "render"; order_id: string; receipt: ReceiptFacts };

const preparedReceiptSchema = z.discriminatedUnion("step", [
  workSettledSchema.extend({ step: z.literal("settled") }),
  z.strictObject({
    step: z.literal("render"),
    order_id: z.uuid(),
    receipt: receiptFactsSchema,
  }),
]);

type Claimed = Pick<WorkTask, "id" | "lease">;

export type WorkStore = {
  /** One due unit of work of the given kinds — the first kind's before the next one's — or none. */
  claim: (
    worker: string,
    kinds: readonly string[],
    leaseSeconds: number,
  ) => Promise<WorkResult<WorkClaim>>;
  /** Ends a claim that no domain function below has ended. */
  settle: (
    task: Claimed,
    outcome: "succeeded" | "retry" | "dead",
    code: string,
    retrySeconds?: number,
  ) => Promise<WorkResult<WorkSettled>>;
  /** The dead rows whose owner has not been told yet, the newest first. */
  unalerted: (limit: number) => Promise<WorkResult<DeadLetter[]>>;
  /** Records that the owner has been told of these deaths; how many were marked. One that died again since is not. */
  markAlerted: (
    dead: readonly Pick<DeadLetter, "id" | "died_at">[],
  ) => Promise<WorkResult<number>>;
  /** Queues the expiry of the orders whose own deadline has passed; how many were queued. */
  enqueueExpiries: (limit: number) => Promise<WorkResult<number>>;
  prepareConfirmation: (
    task: Claimed,
    terms: MessageTerms,
  ) => Promise<WorkResult<PreparedConfirmation>>;
  /** The write-ahead record of one send. After it answers `send`, the message counts as possibly sent. */
  beginSend: (
    task: Claimed,
    requestSha256: string,
  ) => Promise<WorkResult<BeginSend>>;
  finishSend: (
    task: Claimed,
    result: SendResult,
  ) => Promise<WorkResult<WorkSettled>>;
  prepareReceipt: (task: Claimed) => Promise<WorkResult<PreparedReceipt>>;
  finishReceipt: (
    task: Claimed,
    file: { templateVersion: number; sha256: string; byteSize: number },
  ) => Promise<WorkResult<WorkSettled>>;
  /** `providerClear`: the provider was asked and lists no live and no unfinished payment for the order. */
  expireOrder: (
    task: Claimed,
    providerClear: boolean,
  ) => Promise<WorkResult<ExpireStep>>;
  /** The receipt behind a confirmation link, by the SHA-256 of its token; null when no order has it. */
  receiptView: (
    tokenHash: string,
  ) => Promise<WorkResult<ReceiptViewRow | null>>;
};

function refusalOf(code: string | null | undefined): WorkRefusal {
  return typeof code === "string" && Object.hasOwn(WORK_REFUSALS, code)
    ? WORK_REFUSALS[code as keyof typeof WORK_REFUSALS]
    : "unavailable";
}

export function createWorkStore(rpc: RpcCall): WorkStore {
  async function call<Schema extends z.ZodType>(
    name: string,
    args: Record<string, unknown>,
    schema: Schema,
  ): Promise<WorkResult<z.infer<Schema>>> {
    let answer: Awaited<ReturnType<RpcCall>>;
    try {
      answer = await rpc(name, args);
    } catch {
      return { ok: false, refusal: "unavailable" };
    }
    if (answer.error)
      return { ok: false, refusal: refusalOf(answer.error.code) };
    const parsed = schema.safeParse(answer.data ?? null);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, refusal: "unavailable" };
  }

  const claimOf = (task: Claimed) => ({
    p_work: task.id,
    p_lease: task.lease,
  });

  return {
    claim: (worker, kinds, leaseSeconds) =>
      call(
        "work_claim",
        { p_worker: worker, p_kinds: kinds, p_lease_seconds: leaseSeconds },
        workClaimSchema,
      ),
    settle: (task, outcome, code, retrySeconds) =>
      call(
        "work_settle",
        {
          ...claimOf(task),
          p_outcome: outcome,
          p_code: code,
          p_retry_seconds: retrySeconds ?? null,
        },
        workSettledSchema,
      ),
    unalerted: (limit) =>
      call("work_unalerted", { p_limit: limit }, z.array(deadLetterSchema)),
    markAlerted: (dead) =>
      call(
        "work_mark_alerted",
        {
          p_ids: dead.map(({ id }) => id),
          p_died_at: dead.map(({ died_at }) => died_at),
        },
        z.number().int().min(0),
      ),
    enqueueExpiries: (limit) =>
      call(
        "expiry_enqueue_due",
        { p_limit: limit },
        z.number().int().min(0).max(200),
      ),
    prepareConfirmation: (task, terms) =>
      call(
        "message_prepare_confirmation",
        { ...claimOf(task), p_terms: terms },
        preparedConfirmationSchema,
      ),
    beginSend: (task, requestSha256) =>
      call(
        "message_begin_send",
        { ...claimOf(task), p_request_sha256: requestSha256 },
        beginSendSchema,
      ),
    finishSend: (task, result) =>
      call(
        "message_finish_send",
        {
          ...claimOf(task),
          p_result: result.result,
          p_code: result.code,
          p_provider_message_id:
            result.result === "accepted" ? result.messageId : null,
          p_retry_seconds:
            result.result === "accepted" ? null : (result.retrySeconds ?? null),
        },
        workSettledSchema,
      ),
    prepareReceipt: (task) =>
      call("receipt_prepare", claimOf(task), preparedReceiptSchema),
    finishReceipt: (task, file) =>
      call(
        "receipt_finish",
        {
          ...claimOf(task),
          p_template_version: file.templateVersion,
          p_sha256: file.sha256,
          p_byte_size: file.byteSize,
        },
        workSettledSchema,
      ),
    expireOrder: (task, providerClear) =>
      call(
        "order_expire",
        { ...claimOf(task), p_provider_clear: providerClear },
        expireStepSchema,
      ),
    receiptView: (tokenHash) =>
      call(
        "order_receipt_view",
        { p_token_hash: tokenHash },
        receiptViewRowSchema.nullable(),
      ),
  };
}

/**
 * How long one database call may take. A call that is cut off has an outcome nobody knows; that is safe here, unlike
 * in the payment code, because every step is made to be repeated: the claim runs out, the next worker takes the task
 * over, a message is sent again only with the same key, and an expiry is judged again from the start.
 */
export const WORK_CALL_TIMEOUT_MS = 8000;

/** The adapter over the privileged client, one client per call; null when that client cannot be made. */
export function privilegedWorkStore(): WorkStore | null {
  const privileged = createPrivilegedClient();
  if (!privileged.ok) return null;
  const { client } = privileged;
  return createWorkStore(async (name, args) => {
    const { data, error } = await client
      .rpc(name, args)
      .abortSignal(AbortSignal.timeout(WORK_CALL_TIMEOUT_MS));
    return { data, error: error ? { code: error.code } : null };
  });
}
