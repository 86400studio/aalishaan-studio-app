#!/usr/bin/env node
// @ts-check
/**
 * Runs the pending-work worker of a Preview once: `GET /api/jobs/run` with its bearer secret — S1.8 (D-16; docs/
 * ENVIRONMENT-PARITY.md §10, P7). Two targets:
 *
 *   node scripts/testing/trigger-worker.mjs --candidate   the exact deployment named by PLAYWRIGHT_BASE_URL and
 *                                                         PLAYWRIGHT_CANDIDATE_SHA, proven by the GitHub Deployments
 *                                                         API before any secret is sent (./lib/deployment.mjs);
 *   node scripts/testing/trigger-worker.mjs --alias       the stable address of a branch, named by
 *                                                         PREVIEW_WORKER_ORIGIN — the five-minute schedule
 *                                                         (.github/workflows/preview-worker.yml).
 *
 * Reads CRON_SECRET (the PREVIEW value) and, for Deployment Protection, VERCEL_AUTOMATION_BYPASS_SECRET from the
 * environment; --candidate also takes them from the operator's own .env.local, as every harness command does. Both are
 * sent as headers to exactly the validated origin; a redirect is refused, never followed, so neither can reach another
 * host. Prints the status and the run's counts — never a secret, a header or a body.
 *
 * Production is not a target: --alias takes a branch's address, never the main branch's, and --candidate only what
 * GitHub lists as a Preview deployment. Nor would it start: Production's secret is another one, so this one is
 * answered 404.
 *
 * Exit codes: 0 the worker ran · 1 it did not · 2 configuration missing or refused, nothing was sent.
 */
import path from "node:path";

import {
  fetchPreviewEvidence,
  matchPreviewTarget,
  PRODUCTION_HOSTS,
  validateCandidateSha,
  validatePreviewBaseUrl,
} from "./lib/deployment.mjs";
import { loadLocalEnv } from "./lib/env.mjs";
import { fetchExact } from "./lib/http.mjs";

export const WORKER_PATH = "/api/jobs/run";
/** The route's own limit is 60 s (src/app/api/jobs/run/route.ts). */
const TIMEOUT_MS = 70_000;
const MIN_SECRET_LENGTH = 32;
/** What the worker's route reads as a bearer (src/lib/server/catalogue-revalidation.ts); it answers 404 to the rest. */
const BEARER_VALUE = /^[A-Za-z0-9\-._~+/]+=*$/;
/** The counts of a run (src/lib/server/jobs/worker.ts `RunSummary`): the only fields of an answer that are printed. */
const COUNTS = Object.freeze([
  "claimed",
  "succeeded",
  "retried",
  "dead",
  "paused",
  "unsettled",
  "expiries_queued",
  "expired_leases",
]);

/**
 * A branch's address, as Vercel gives it to this project in the owner's team (a long branch name is shortened). No
 * other kind will do: one deployment's address does not follow the branch and may be Production's, the one without a
 * branch is Production's, and any other name on vercel.app is, or may one day be, somebody else's.
 */
const BRANCH_HOST =
  /^aalishaan-studio-app-git-[a-z0-9-]+-86400studios-projects\.vercel\.app$/;

/**
 * The stable Preview alias: a bare https origin, the address of a branch of this project, and not the main branch's.
 * @param {string | undefined} raw
 * @returns {{ ok: true, origin: string } | { ok: false, reasons: string[] }}
 */
export function validateWorkerAlias(raw) {
  let url;
  try {
    url = new URL(raw ?? "");
  } catch {
    return {
      ok: false,
      reasons: ["PREVIEW_WORKER_ORIGIN is not set, or is not a URL"],
    };
  }
  const reasons = [];
  if (url.protocol !== "https:")
    reasons.push("PREVIEW_WORKER_ORIGIN must use https");
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    reasons.push("PREVIEW_WORKER_ORIGIN must be a bare origin");
  if (PRODUCTION_HOSTS.includes(url.hostname))
    reasons.push("PREVIEW_WORKER_ORIGIN is the Production domain — refused");
  else if (!BRANCH_HOST.test(url.hostname))
    reasons.push(
      "PREVIEW_WORKER_ORIGIN is not the address of a branch of this project",
    );
  else if (url.hostname.includes("-git-main-"))
    reasons.push(
      "PREVIEW_WORKER_ORIGIN is the main branch's address, which is Production — refused",
    );
  return reasons.length > 0
    ? { ok: false, reasons }
    : { ok: true, origin: url.origin };
}

/**
 * Why no deployment could ever take this secret, or null when it can be sent. The value is never part of the reason.
 * @param {string} secret
 * @returns {string | null}
 */
export function cronSecretProblem(secret) {
  if (secret.length < MIN_SECRET_LENGTH)
    return "CRON_SECRET is not set, or is too short";
  return BEARER_VALUE.test(secret)
    ? null
    : "CRON_SECRET holds a sign the worker does not take: use letters and digits only";
}

/**
 * The run's counts out of an answer's body; null when it is not the worker's answer.
 * @param {string} body
 * @returns {Record<string, number> | null}
 */
export function countsOf(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  /** @type {Record<string, number>} */
  const counts = {};
  for (const name of COUNTS) {
    const value = parsed[name];
    if (!Number.isSafeInteger(value) || value < 0) return null;
    counts[name] = value;
  }
  return counts;
}

/**
 * @param {{ origin: string, cronSecret: string, bypassSecret?: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ ok: boolean, status: number, counts: Record<string, number> | null }>}
 */
export async function triggerWorker(options) {
  const response = await fetchExact(`${options.origin}${WORKER_PATH}`, {
    origin: options.origin,
    bypassSecret: options.bypassSecret,
    headers: { authorization: `Bearer ${options.cronSecret}` },
    timeoutMs: TIMEOUT_MS,
    maxBodyBytes: 4096,
    fetchImpl: options.fetchImpl,
  });
  const counts = countsOf(response.body);
  return {
    ok: response.status === 200 && counts !== null,
    status: response.status,
    counts,
  };
}

/**
 * @param {string | undefined} mode
 * @param {Record<string, string | undefined>} env
 * @returns {Promise<{ ok: true, origin: string } | { ok: false, reasons: string[] }>}
 */
async function resolveTarget(mode, env) {
  if (mode === "--alias") return validateWorkerAlias(env.PREVIEW_WORKER_ORIGIN);
  if (mode !== "--candidate")
    return { ok: false, reasons: ["say --candidate or --alias"] };
  const base = validatePreviewBaseUrl(env.PLAYWRIGHT_BASE_URL);
  if (!base.ok) return base;
  const candidate = validateCandidateSha(env.PLAYWRIGHT_CANDIDATE_SHA);
  if (!candidate.ok) return candidate;
  const matched = matchPreviewTarget({
    origin: base.origin,
    sha: candidate.sha,
    evidence: await fetchPreviewEvidence({
      sha: candidate.sha,
      token: env.GITHUB_TOKEN,
    }),
  });
  return matched.ok ? { ok: true, origin: base.origin } : matched;
}

async function main() {
  const env = process.env;
  const mode = process.argv[2];
  if (mode === "--candidate") loadLocalEnv();
  const target = await resolveTarget(mode, env);
  const reasons = target.ok ? [] : target.reasons;
  const cronSecret = env.CRON_SECRET ?? "";
  const problem = cronSecretProblem(cronSecret);
  if (problem !== null) reasons.push(problem);
  if (!target.ok || reasons.length > 0) {
    console.error("Refused before the worker was called:");
    for (const reason of reasons) console.error(`  - ${reason}`);
    process.exitCode = 2;
    return;
  }
  const result = await triggerWorker({
    origin: target.origin,
    cronSecret,
    bypassSecret: env.VERCEL_AUTOMATION_BYPASS_SECRET,
  });
  console.log(`${target.origin}${WORKER_PATH} answered ${result.status}`);
  if (result.counts !== null)
    for (const [name, value] of Object.entries(result.counts))
      console.log(`  ${name}: ${value}`);
  if (!result.ok) {
    console.error(
      result.status === 401 || (result.status >= 300 && result.status < 400)
        ? "Deployment Protection answered: the bypass secret is missing or wrong."
        : result.status === 404
          ? "Not found: CRON_SECRET is not this deployment's, or it has no worker."
          : "The worker did not finish its run.",
    );
    process.exitCode = 1;
  }
}

// Run as a program, not imported. Told by the file's name: Playwright loads this module as CommonJS, where asking for
// the module's own URL is a syntax error that stops every test file (tests/e2e/harness/staff.ts).
if (path.basename(process.argv[1] ?? "") === "trigger-worker.mjs") {
  main().catch(() => {
    // The error's own text is not printed: it may name what was being sent.
    console.error("The worker could not be reached.");
    process.exitCode = 1;
  });
}
