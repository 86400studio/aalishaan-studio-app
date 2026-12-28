import { z } from "zod";

import { nullablePaiseSchema, paiseSchema } from "@/lib/schemas/money";
import { orderNumberSchema } from "@/lib/schemas/orders";

import { snapshotItemSchema } from "./order-confirmation";

/**
 * The shapes the worker's database functions answer with — S1.8 (supabase/migrations/0011_messages.sql and
 * 0012_alerted_death.sql; docs/database-changes/S1.8-0011-messages.md). Every answer is parsed with these before it is
 * used (src/lib/server/jobs/store.ts); one that does not parse is "unavailable", never a guess.
 */

const timestamp = z.string().transform((value, ctx) => {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    ctx.addIssue({ code: "custom", message: "not a timestamp" });
    return z.NEVER;
  }
  return new Date(time);
});

const code = z.string().regex(/^[a-z][a-z0-9_]{1,59}$/);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/** One claimed unit of work. `lease` is the claim's identity: only it may settle the row. */
export const workTaskSchema = z.strictObject({
  id: z.uuid(),
  lease: z.uuid(),
  kind: z.string().min(1).max(61),
  entity_type: z.string().min(1).max(60).nullable(),
  entity_id: z.uuid().nullable(),
  payload: z.unknown(),
  attempt: z.number().int().min(1),
  max_attempts: z.number().int().min(1),
});
export type WorkTask = z.infer<typeof workTaskSchema>;

export const workClaimSchema = z.strictObject({
  task: workTaskSchema.nullable(),
  expired_leases: z.number().int().min(0),
  dead_leases: z.number().int().min(0),
});
export type WorkClaim = z.infer<typeof workClaimSchema>;

/** How a claim ended. `retry` with no attempt left is answered as `dead`. */
export const workSettledSchema = z.object({
  outcome: z.enum(["succeeded", "retry", "dead", "paused"]),
  status: z.enum(["done", "queued", "dead"]),
  code,
});
export type WorkSettled = z.infer<typeof workSettledSchema>;

/**
 * Work that needs a person and that nobody has been told of yet: its row, its kind, an enumerated code, its end. The
 * end stays the database's own text: it goes back with the id to name this one death, and a `Date` would lose its
 * microseconds.
 */
export const deadLetterSchema = z.strictObject({
  id: z.uuid(),
  kind: z.string().min(1).max(61),
  code,
  died_at: z.iso.datetime({ offset: true }),
});
export type DeadLetter = z.infer<typeof deadLetterSchema>;

const settledStep = workSettledSchema.extend({ step: z.literal("settled") });

export const MESSAGE_RECIPIENT_POLICIES = ["customer", "test_inbox"] as const;
export type MessageRecipientPolicy =
  (typeof MESSAGE_RECIPIENT_POLICIES)[number];

/** What identifies a message's request. The message log freezes it once a send may have been taken. */
export type MessageTerms = {
  readonly template_id: string;
  readonly template_version: number;
  readonly template_status: "pending_owner_approval" | "approved";
  readonly sender: string;
  readonly recipient_policy: MessageRecipientPolicy;
  readonly link_origin: string;
  readonly provider: "resend";
};

export const confirmationOrderSchema = z.strictObject({
  order_number: orderNumberSchema,
  confirmed_at: timestamp,
  synthetic: z.boolean(),
  token_salt: hex64.nullable(),
  token_hash: hex64.nullable(),
  items: z.array(snapshotItemSchema).min(1).max(66),
  totals: z.strictObject({
    subtotal_paise: paiseSchema,
    shipping_paise: nullablePaiseSchema,
    tax_paise: nullablePaiseSchema,
    total_paise: paiseSchema,
  }),
});
export type ConfirmationOrder = z.infer<typeof confirmationOrderSchema>;

export const preparedConfirmationSchema = z.discriminatedUnion("step", [
  settledStep,
  z.strictObject({
    step: z.literal("render"),
    message: z.strictObject({
      template_id: z.string().min(1).max(60),
      template_version: z.number().int().min(1),
      sender: z.string().min(3).max(320),
      recipient: z.string().min(3).max(254),
      recipient_policy: z.enum(MESSAGE_RECIPIENT_POLICIES),
      link_origin: z.string().regex(/^https:\/\/[a-z0-9.-]+$/),
      provider: z.literal("resend"),
      provider_key: z.string().min(1).max(200),
    }),
    order: confirmationOrderSchema,
  }),
]);
export type PreparedConfirmation = z.infer<typeof preparedConfirmationSchema>;

export const beginSendSchema = z.discriminatedUnion("step", [
  settledStep,
  z.strictObject({
    step: z.literal("send"),
    provider_key: z.string().min(1).max(200),
    attempt: z.number().int().min(1),
  }),
]);
export type BeginSend = z.infer<typeof beginSendSchema>;

/** What a send is known to have done (0011 `message_finish_send`). */
export type SendResult =
  | {
      readonly result: "accepted";
      readonly code: "accepted";
      readonly messageId: string;
    }
  | {
      /** `unknown`: no usable answer. `not_accepted`: nothing was taken, try later. `refused`: nor will this request be. */
      readonly result: "unknown" | "not_accepted" | "refused" | "conflict";
      readonly code: string;
      readonly retrySeconds?: number;
    };

export const expireStepSchema = z.discriminatedUnion("step", [
  settledStep,
  z.strictObject({
    step: z.literal("ask"),
    payment_attempt_id: z.uuid(),
    provider_order_id: z.string().min(1).max(120),
  }),
]);
export type ExpireStep = z.infer<typeof expireStepSchema>;
