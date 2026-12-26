import "server-only";

import { createHmac, randomUUID } from "node:crypto";

import * as Sentry from "@sentry/nextjs";

import type { DeadLetter } from "@/lib/schemas/messages";

import { isAuthorized, MIN_SECRET_LENGTH } from "../catalogue-revalidation";
import { emailGate } from "../email/config";
import { sendWithResend } from "../email/resend";
import { privilegedPaymentStore } from "../payments/client";
import { paymentsGate } from "../payments/config";
import { fetchRazorpayOrderPayments } from "../razorpay";
import { renderReceiptPdf } from "../receipts/pdf";
import { keepReceipt } from "../receipts/storage";
import {
  privilegedWorkStore,
  WORK_CALL_TIMEOUT_MS,
  type WorkStore,
} from "./store";
import {
  RECEIPT_TEMPLATE_VERSION,
  runConfirmation,
  runExpiry,
  runReceipt,
} from "./tasks";
import { runWorker, type RunResult, type TaskHandler } from "./worker";

/**
 * `GET /api/jobs/run` — S1.8 (docs/TECH-ARCHITECTURE.md §3c; D-16). GET because Vercel Cron calls with GET. In this
 * order, before anything is read from the database:
 *
 *   1. only GET — every other method, HEAD included, is `405` and starts nothing. One exception, on a Preview alone:
 *      an OPTIONS request that asks the deployment to prove what it is (`deploymentProof`);
 *   2. an exact `Authorization: Bearer <CRON_SECRET>`, compared in constant time (../catalogue-revalidation.ts
 *      `isAuthorized`: at least 32 characters). A missing or wrong credential and a deployment without the secret are
 *      the same generic `404`. Each environment has its own secret, so one environment's cannot start another's;
 *   3. the privileged client, whose identity check ties the deployment to its own project — else `503`.
 *
 * Nothing else in the request is read: no query, no body, no choice of task. The answer is counts only,
 * `Cache-Control: no-store`. Deployment Protection is separate from this check and stays on.
 */

export type JobsRouteEnv = {
  CRON_SECRET?: string;
  /** Vercel's own words on this deployment: "preview", its address without a scheme, its commit. */
  VERCEL_ENV?: string;
  VERCEL_URL?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
};

export type JobsRouteDependencies = {
  env: JobsRouteEnv;
  store: () => WorkStore | null;
  run: (store: WorkStore) => Promise<RunResult>;
  report: (message: string) => void;
};

/** The kinds this deployment can carry out now, each from its own configuration — what a customer waits for first. */
export function openHandlers(
  store: WorkStore,
  report: (message: string) => void,
): Record<string, TaskHandler> {
  const handlers: Record<string, TaskHandler> = {};
  const email = emailGate();
  if (email.open)
    handlers.send_confirmation = (task) =>
      runConfirmation(task, {
        store,
        config: email.config,
        send: (request) => sendWithResend(request, email.config.apiKey),
      });
  else report(`[worker] email closed (${email.reason})`);

  handlers.receipt_pdf = (task) =>
    runReceipt(task, {
      store,
      render: renderReceiptPdf,
      keep: (orderId, pdf) =>
        keepReceipt(orderId, RECEIPT_TEMPLATE_VERSION, pdf),
    });

  const payments = paymentsGate();
  const paymentStore = payments.open
    ? privilegedPaymentStore(WORK_CALL_TIMEOUT_MS)
    : null;
  if (payments.open && paymentStore !== null)
    handlers.expire_order = (task) =>
      runExpiry(task, {
        store,
        payments: paymentStore,
        config: payments.config,
        fetchPayments: (providerOrderId, credentials) =>
          fetchRazorpayOrderPayments(providerOrderId, credentials),
        report,
      });
  return handlers;
}

/** How long the alert may take to leave. */
const ALERT_FLUSH_MS = 2000;

/**
 * Tells the owner of dead letters: one Sentry message for each kind and code, in words of this code's own — never a
 * provider's or a person's, and nothing of the order. The owner's alert rule writes only when an issue is new (docs/
 * error-tracking/SETUP-CHECKLIST.md Part 3), so every message is an issue of its own, named after its newest dead
 * letter and when that died: one that follows — be it the same work, put back and dead again — is never lost in an
 * issue somebody has already seen, and a repeat stays in the same one.
 * The trail Sentry keeps of the run's own requests names orders in their addresses: it is left out of the alert.
 * True only once Sentry has accepted every message. That it has nothing left to send says less: so it answers after
 * a refusal (its limits), an unreachable server, and where it is switched off. Nothing of that is marked as told.
 */
export async function alertOwner(
  dead: readonly DeadLetter[],
): Promise<boolean> {
  const untold = new Set<string>();
  const stop = Sentry.getClient()?.on(
    "afterSendEvent",
    ({ event_id = "" }, { statusCode = 0 }) => {
      if (statusCode >= 200 && statusCode < 300) untold.delete(event_id);
    },
  );
  const groups = Map.groupBy(dead, ({ kind, code }) => `${kind} (${code})`);
  for (const [name, letters] of groups) {
    const [newest] = letters;
    console.error(`[worker] needs a person: ${name}, ${letters.length}`);
    untold.add(
      Sentry.withIsolationScope((scope) => {
        scope.clearBreadcrumbs();
        return Sentry.captureMessage(`Pending work needs a person: ${name}`, {
          level: "error",
          tags: { work_kind: newest.kind, work_code: newest.code },
          extra: { count: letters.length },
          fingerprint: ["pending-work-dead", newest.id, newest.died_at],
        });
      }),
    );
  }
  const sent = Sentry.isEnabled() && (await Sentry.flush(ALERT_FLUSH_MS));
  stop?.();
  return sent && untold.size === 0;
}

/** The header of the question, and its form: 32 random bytes (scripts/testing/trigger-worker.mjs). */
const CHALLENGE_HEADER = "x-worker-challenge";
const CHALLENGE = /^[0-9a-f]{64}$/;

/**
 * What a Preview answers the trigger before the trigger sends it any secret. A deployment's address outlives the
 * deployment: Vercel deletes it, GitHub's record goes on calling it active (seen 2026-12-25), and a free name on
 * vercel.app can be taken by anybody. So the trigger asks with a random number, and this is the number under the
 * worker's own secret, together with what Vercel says this deployment is. Only a deployment that holds the secret can
 * make it, and what one of them makes fits its own address and its own commit alone: passed on by another host, it
 * proves nothing there. What a question and its answer do allow is guessing at the secret without asking again: so the
 * secret is a random one of full length, never a chosen word (docs/ENV-VARS-SAFETY.md).
 *
 * Null, so `405` like any other method: outside a Preview (Vercel calls Production itself, by its own schedule), without
 * the secret, without a whole identity, and for a question of any other form.
 */
export function deploymentProof(
  challenge: string | null,
  env: JobsRouteEnv,
): string | null {
  const { CRON_SECRET, VERCEL_ENV, VERCEL_URL, VERCEL_GIT_COMMIT_SHA } = env;
  if (VERCEL_ENV !== "preview" || !VERCEL_URL || !VERCEL_GIT_COMMIT_SHA)
    return null;
  if (!CRON_SECRET || CRON_SECRET.length < MIN_SECRET_LENGTH) return null;
  if (challenge === null || !CHALLENGE.test(challenge)) return null;
  return createHmac("sha256", CRON_SECRET)
    .update(
      [
        "aalishaan-worker-proof-v1",
        challenge,
        VERCEL_ENV,
        VERCEL_URL,
        VERCEL_GIT_COMMIT_SHA,
      ].join("\n"),
    )
    .digest("hex");
}

function defaultDependencies(): JobsRouteDependencies {
  const report = (message: string) => console.error(message);
  return {
    env: {
      CRON_SECRET: process.env.CRON_SECRET,
      VERCEL_ENV: process.env.VERCEL_ENV,
      VERCEL_URL: process.env.VERCEL_URL,
      VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA,
    },
    store: privilegedWorkStore,
    run: (store) =>
      runWorker({
        store,
        handlers: openHandlers(store, report),
        worker: `run:${randomUUID()}`,
        now: () => performance.now(),
        report,
        alarm: alertOwner,
      }),
    report,
  };
}

function answer(
  status: number,
  body: Record<string, unknown>,
  headers?: HeadersInit,
): Response {
  const response = Response.json(body, { status, headers });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function handleJobsRun(
  request: Request,
  deps: JobsRouteDependencies = defaultDependencies(),
): Promise<Response> {
  if (request.method === "OPTIONS") {
    const proof = deploymentProof(
      request.headers.get(CHALLENGE_HEADER),
      deps.env,
    );
    if (proof !== null) return answer(200, { status: "ok", proof });
  }
  if (request.method !== "GET")
    return answer(405, { status: "method_not_allowed" }, { Allow: "GET" });
  if (!isAuthorized(request.headers.get("authorization"), deps.env.CRON_SECRET))
    return answer(404, { status: "not_found" });

  const store = deps.store();
  if (store === null) {
    deps.report("[worker] privileged client unavailable");
    return answer(503, { status: "unavailable" });
  }
  let result: RunResult;
  try {
    result = await deps.run(store);
  } catch {
    deps.report("[worker] run failed");
    return answer(503, { status: "unavailable" });
  }
  return result.ok
    ? answer(200, { status: "ok", ...result.summary })
    : answer(503, { status: "unavailable", ...result.summary });
}
