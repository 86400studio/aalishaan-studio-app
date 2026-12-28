import "server-only";

import type { MessageRecipientPolicy } from "@/lib/schemas/messages";

import { paymentsGate, type PaymentsGate } from "../payments/config";

/**
 * Whether this deployment may send the transactional email, and to whom — S1.8 (D-06; docs/sprint-prompts/
 * S1.8-worker-email-receipt.md §H.3 "Email"; docs/ENVIRONMENT-PARITY.md P7). Configuration only, no network.
 *
 * **Production sends nothing.** It is closed here whatever is configured, until the owner has approved the template
 * (OI-09, NS-07) and the sending domain is live (S3.3): that opening is its own change, never a setting.
 *
 * **Everywhere else, every message goes to the one test inbox** named by `EMAIL_TEST_RECIPIENT` — never to the
 * address a tester typed. The policy is a constant of this file, frozen into each message (0011 `messages
 * .recipient_policy`) and checked again right before the request is made (../jobs/tasks.ts): a message whose
 * policy names the customer is refused outside Production.
 *
 * The gate also stands on the payments' own (../payments/config.ts): the server's identity must be the TEST project
 * and the order-link secret present — the email carries the order's link, derived when it is sent (D-61).
 *
 * The link opens the order for whoever has it, so it may lead to this application alone. Its origin is the address
 * Vercel itself gives this one deployment (`VERCEL_URL`), and only when that is an address of this project — never a
 * setting somebody types, and never a request's Host header. It lasts as long as the code that sends the email: a
 * branch's address moves on with the next push. No other deployment makes a link to it (../jobs/tasks.ts). Production's
 * origin comes with its opening.
 */

export type EmailEnv = {
  EMAIL_API_KEY?: string;
  EMAIL_FROM_ADDRESS?: string;
  EMAIL_TEST_RECIPIENT?: string;
  VERCEL_URL?: string;
};

export type EmailConfig = {
  apiKey: string;
  /** "Aalishaan Studio <address>". */
  sender: string;
  recipientPolicy: MessageRecipientPolicy;
  testRecipient: string;
  linkOrigin: string;
  orderTokenSecret: string;
};

export type EmailClosedReason =
  | "payments_closed"
  | "api_key"
  | "from_address"
  | "test_recipient"
  | "link_origin";

export type EmailGate =
  | { open: true; config: EmailConfig }
  | { open: false; reason: EmailClosedReason };

/** The sender's name: the studio's own (the approved receipt's heading). */
export const EMAIL_SENDER_NAME = "Aalishaan Studio";

/** A Resend API key. */
const API_KEY_PATTERN = /^re_[A-Za-z0-9_]{16,120}$/;
/** One bare address: no display name, no list, no whitespace or control character that could add a header. */
const ADDRESS_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))+$/;
/** The address Vercel gives one deployment of this project in the owner's team, as scripts/testing/trigger-worker.mjs. */
const LINK_ORIGIN_PATTERN =
  /^https:\/\/aalishaan-studio-[a-z0-9]{9}-86400studios-projects\.vercel\.app$/;

export function isEmailAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 254 &&
    ADDRESS_PATTERN.test(value)
  );
}

export function readEmailEnv(): EmailEnv {
  return {
    EMAIL_API_KEY: process.env.EMAIL_API_KEY,
    EMAIL_FROM_ADDRESS: process.env.EMAIL_FROM_ADDRESS,
    EMAIL_TEST_RECIPIENT: process.env.EMAIL_TEST_RECIPIENT,
    VERCEL_URL: process.env.VERCEL_URL,
  };
}

/** Whether this is the form of an address that Vercel gives a deployment of this project. It does not say whose it is. */
export function isEmailLinkOrigin(origin: string): boolean {
  return LINK_ORIGIN_PATTERN.test(origin);
}

/** The origin this deployment's email links use, or null. Vercel names its host without a scheme. */
export function emailLinkOrigin(env: EmailEnv): string | null {
  const origin = `https://${env.VERCEL_URL ?? ""}`;
  return isEmailLinkOrigin(origin) ? origin : null;
}

export function emailGate(
  env: EmailEnv = readEmailEnv(),
  payments: PaymentsGate = paymentsGate(),
): EmailGate {
  const closed = (reason: EmailClosedReason): EmailGate => ({
    open: false,
    reason,
  });
  // Closed in Production, on any project but TEST, and without the order-link secret.
  if (!payments.open) return closed("payments_closed");
  const apiKey = env.EMAIL_API_KEY ?? "";
  if (!API_KEY_PATTERN.test(apiKey)) return closed("api_key");
  if (!isEmailAddress(env.EMAIL_FROM_ADDRESS)) return closed("from_address");
  if (!isEmailAddress(env.EMAIL_TEST_RECIPIENT))
    return closed("test_recipient");
  const linkOrigin = emailLinkOrigin(env);
  if (linkOrigin === null) return closed("link_origin");
  return {
    open: true,
    config: {
      apiKey,
      sender: `${EMAIL_SENDER_NAME} <${env.EMAIL_FROM_ADDRESS}>`,
      recipientPolicy: "test_inbox",
      testRecipient: env.EMAIL_TEST_RECIPIENT,
      linkOrigin,
      orderTokenSecret: payments.config.orderTokenSecret,
    },
  };
}
