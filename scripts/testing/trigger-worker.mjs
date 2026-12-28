#!/usr/bin/env node
// @ts-check
/**
 * Runs the pending-work worker of a Preview once: `GET /api/jobs/run` with its bearer secret — S1.8 (D-16; docs/
 * ENVIRONMENT-PARITY.md §10, P7). It calls one deployment at its own address. A branch's address is never called: it
 * moves on with every push. Before any secret leaves, two things must hold:
 *
 *   1. GitHub's record of the deployments ties the address to exactly the named commit, as a Preview of this project
 *      that is at most 30 days old (./lib/deployment.mjs);
 *   2. the deployment itself proves that it is this one and still there. It is sent a random number and nothing else,
 *      and answers with that number under the worker's secret, its own address and its commit (src/lib/server/jobs/
 *      route.ts `deploymentProof`). GitHub's record cannot say this: it goes on calling a deployment active after
 *      Vercel has deleted it (seen 2026-12-25). Deployment Protection lets the question through where the project allows
 *      OPTIONS requests to the worker's path (docs/HANDOFF.md §4).
 *
 * The commit is named in one of two ways:
 *
 *   node scripts/testing/trigger-worker.mjs --candidate   PLAYWRIGHT_CANDIDATE_SHA, at the address PLAYWRIGHT_BASE_URL
 *   node scripts/testing/trigger-worker.mjs --approved    PREVIEW_WORKER_SHA, the commit approved for the five-minute
 *                                                         schedule (.github/workflows/preview-worker.yml), at the
 *                                                         address that GitHub's record gives for it
 *
 * Reads CRON_SECRET (the PREVIEW value) and, for Deployment Protection, VERCEL_AUTOMATION_BYPASS_SECRET from the
 * environment; --candidate also takes them from the operator's own .env.local, as every harness command does. Both are
 * sent as headers to exactly the proven origin, after the proof; a redirect is refused, never followed, so neither can
 * reach another host. Prints the commits, the deployment, the status and the run's counts — never a secret, a header or
 * a body.
 *
 * Production is not a target: only what GitHub lists as a Preview deployment is. Nor would it start: Production gives
 * no proof (405), and its secret is another one.
 *
 * Exit codes: 0 the worker ran, or the approval has run out (a warning; nothing was sent) · 1 the worker did not run ·
 * 2 a setting or a proof is missing or refused, no secret was sent.
 */
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";

import {
  fetchPreviewEvidence,
  matchPreviewTarget,
  SHA,
  validateCandidateSha,
  validatePreviewBaseUrl,
} from "./lib/deployment.mjs";
import { loadLocalEnv } from "./lib/env.mjs";
import { fetchExact } from "./lib/http.mjs";

export const WORKER_PATH = "/api/jobs/run";
/** The question's header (src/lib/server/jobs/route.ts). */
const CHALLENGE_HEADER = "x-worker-challenge";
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

/** The address of one deployment, as Vercel gives it to this project in the owner's team. */
const DEPLOYMENT_ORIGIN =
  /^https:\/\/aalishaan-studio-[a-z0-9]{9}-86400studios-projects\.vercel\.app$/;
/**
 * A deployment is called for 30 days from its build. After that Vercel deletes a Preview, unless the project says
 * otherwise (https://vercel.com/docs/deployment-retention). On the Hobby plan it can go at once, while the team is over
 * its 10 GB (https://vercel.com/docs/deployment-storage). GitHub's record of it stays, and a name on vercel.app goes to
 * whoever takes it first: the same address could be somebody else's by then. The deployment's own proof tells.
 */
const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const WHICH_COMMIT =
  "PREVIEW_WORKER_SHA takes the last tested commit of a pull request, all 40 characters, never the merge commit";

/** @typedef {import("./lib/deployment.mjs").DeploymentEvidence} DeploymentEvidence */
/** @typedef {{ ok: true, sha: string, origin: string, deployment: DeploymentEvidence }} Proven */
/** @typedef {{ ok: false, reasons: string[], expired?: true }} Refused */

/**
 * A deployment that GitHub's record ties to the commit is called only while it is at most 30 days old.
 * @param {string} sha
 * @param {string} origin
 * @param {DeploymentEvidence} deployment
 * @param {number} now
 * @returns {Proven | Refused}
 */
function recent(sha, origin, deployment, now) {
  const age = now - Date.parse(deployment.createdAt);
  if (age > LIFETIME_MS)
    return {
      ok: false,
      expired: true,
      reasons: [`the deployment of ${sha} is more than 30 days old`],
    };
  // Written this way round because a date that cannot be read gives NaN, which is neither.
  if (!(age >= 0))
    return {
      ok: false,
      reasons: [`GitHub's record of ${sha} has no usable date`],
    };
  return { ok: true, sha, origin, deployment };
}

/**
 * Where the approved commit runs: at its newest successful deployment that GitHub does not call `inactive` by now. That
 * one must be a Preview at an address of this project, by GitHub's record, and at most 30 days old. If it is not, no
 * older one is tried.
 * @param {string} sha
 * @param {DeploymentEvidence[]} evidence
 * @param {number} now
 * @returns {Proven | Refused}
 */
export function approvedTarget(sha, evidence, now) {
  const newest = evidence
    .filter(({ environmentUrl }) => environmentUrl !== null)
    .sort((a, b) => b.id - a.id)
    .slice(0, 1);
  const origin = URL.parse(newest[0]?.environmentUrl ?? "")?.origin ?? "";
  const matched = matchPreviewTarget({ origin, sha, evidence: newest });
  if (!matched.ok || !DEPLOYMENT_ORIGIN.test(origin))
    return {
      ok: false,
      reasons: [
        `GitHub lists no Preview deployment of ${sha} at an address of this project`,
        WHICH_COMMIT,
      ],
    };
  return recent(sha, origin, matched.deployment, now);
}

/**
 * The candidate under test, at the address its tester names: held to the same rules as an approved one.
 * @param {string} sha
 * @param {string} origin
 * @param {DeploymentEvidence[]} evidence
 * @param {number} now
 * @returns {Proven | Refused}
 */
export function candidateTarget(sha, origin, evidence, now) {
  const matched = matchPreviewTarget({ origin, sha, evidence });
  if (!matched.ok) return matched;
  if (!DEPLOYMENT_ORIGIN.test(origin))
    return {
      ok: false,
      reasons: [`${origin} is not an address of this project's deployments`],
    };
  return recent(sha, origin, matched.deployment, now);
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
 * Asks the deployment to prove what it is. The question carries no secret, whatever answers: only a random number, used
 * once. The answer is right only from a deployment that holds the worker's secret, at this address and of this commit.
 * @param {{ origin: string, sha: string, cronSecret: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ proven: boolean, status: number }>}
 */
export async function askForProof({ origin, sha, cronSecret, fetchImpl }) {
  const challenge = randomBytes(32).toString("hex");
  const response = await fetchExact(`${origin}${WORKER_PATH}`, {
    origin,
    method: "OPTIONS",
    headers: { [CHALLENGE_HEADER]: challenge },
    maxBodyBytes: 4096,
    fetchImpl,
  });
  const expected = createHmac("sha256", cronSecret)
    .update(
      [
        "aalishaan-worker-proof-v1",
        challenge,
        "preview",
        new URL(origin).host,
        sha,
      ].join("\n"),
    )
    .digest("hex");
  let given;
  try {
    given = JSON.parse(response.body)?.proof;
  } catch {
    given = null;
  }
  return {
    proven: response.status === 200 && given === expected,
    status: response.status,
  };
}

/**
 * The proof, then the run. Without the proof nothing else is sent, and `status` is the answer to the question.
 * @param {{ origin: string, sha: string, cronSecret: string, bypassSecret?: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ ok: boolean, proven: boolean, status: number, counts: Record<string, number> | null }>}
 */
export async function triggerWorker(options) {
  const proof = await askForProof(options);
  if (!proof.proven) return { ok: false, ...proof, counts: null };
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
    proven: true,
    status: response.status,
    counts,
  };
}

/**
 * The commit that is meant and, for a candidate, the address it is said to have: from the settings alone.
 * @param {string | undefined} mode
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, sha: string, origin: string | null } | Refused}
 */
function requestedTarget(mode, env) {
  if (mode === "--approved") {
    const sha = (env.PREVIEW_WORKER_SHA ?? "").trim();
    return SHA.test(sha)
      ? { ok: true, sha, origin: null }
      : {
          ok: false,
          reasons: ["PREVIEW_WORKER_SHA is not a commit SHA", WHICH_COMMIT],
        };
  }
  if (mode !== "--candidate")
    return { ok: false, reasons: ["say --candidate or --approved"] };
  const base = validatePreviewBaseUrl(env.PLAYWRIGHT_BASE_URL);
  if (!base.ok) return base;
  const candidate = validateCandidateSha(env.PLAYWRIGHT_CANDIDATE_SHA);
  return candidate.ok
    ? { ok: true, sha: candidate.sha, origin: base.origin }
    : candidate;
}

/**
 * The proof, from GitHub's record of the deployments.
 * @param {{ sha: string, origin: string | null }} requested
 * @param {{ token?: string, now: number, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Proven | Refused>}
 */
async function proveTarget({ sha, origin }, { token, now, fetchImpl }) {
  let evidence;
  try {
    evidence = await fetchPreviewEvidence({ sha, token, fetchImpl });
  } catch {
    // The error's own text is not printed: it may name what was being sent.
    return {
      ok: false,
      reasons: ["GitHub's record of the deployments could not be read"],
    };
  }
  return origin === null
    ? approvedTarget(sha, evidence, now)
    : candidateTarget(sha, origin, evidence, now);
}

/** @param {string[]} reasons */
function refuse(reasons) {
  console.error("Refused before the worker was called:");
  for (const reason of reasons) console.error(`  - ${reason}`);
  return /** @type {const} */ (2);
}

/**
 * What an answer means that is not a finished run.
 * @param {{ proven: boolean, status: number }} answer
 */
export function meaningOf({ proven, status }) {
  const login = status === 401 || (status >= 300 && status < 400);
  if (proven)
    return login
      ? "Deployment Protection answered: the bypass secret is missing or wrong."
      : "The worker did not finish its run.";
  if (login)
    return "Deployment Protection answered the question for the deployment's proof: in Vercel, OPTIONS requests to /api/jobs/run are not allowed yet (docs/HANDOFF.md §4). No secret was sent.";
  if (status === 404 || status === 410)
    return "Vercel has no such deployment any more, or its commit is older than the worker. If PREVIEW_WORKER_SHA names it, put a newer commit there, or delete the variable. No secret was sent.";
  if (status === 405)
    return "This deployment gives no proof: it has no usable CRON_SECRET, Vercel does not tell it its own address and commit, or its commit is older than the proof. No secret was sent.";
  if (status === 200)
    return "The answer is not this deployment's proof: its CRON_SECRET is another one, or the address is not ours any more. No secret was sent.";
  return `No proof came back (status ${status}): try again. No secret was sent.`;
}

/**
 * One call of the program; answers its exit code. Nobody is asked anything while a setting is missing or wrong.
 * @param {string | undefined} mode
 * @param {Record<string, string | undefined>} env
 * @param {{ now?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<0 | 1 | 2>}
 */
export async function run(mode, env, { now = Date.now(), fetchImpl } = {}) {
  const requested = requestedTarget(mode, env);
  const cronSecret = env.CRON_SECRET ?? "";
  const problem = cronSecretProblem(cronSecret);
  if (!requested.ok || problem !== null)
    return refuse([
      ...(requested.ok ? [] : requested.reasons),
      ...(problem === null ? [] : [problem]),
    ]);
  const target = await proveTarget(requested, {
    token: env.GITHUB_TOKEN,
    now,
    fetchImpl,
  });
  if (!target.ok) {
    if (!target.expired || requested.origin !== null)
      return refuse(target.reasons);
    // An approval that has run out is no failure: a red run every five minutes would be an email every five minutes.
    console.log(
      `::warning::Nothing was sent: ${target.reasons.join("; ")}: put a newer commit into PREVIEW_WORKER_SHA`,
    );
    return 0;
  }
  // Two commits: the one that is deployed there, and the one this program was taken from (GitHub Actions names it).
  console.log(`application ${target.sha}`);
  console.log(
    `deployment ${target.deployment.id} of ${target.deployment.createdAt}`,
  );
  if (env.GITHUB_SHA) console.log(`workflow ${env.GITHUB_SHA}`);
  const result = await triggerWorker({
    origin: target.origin,
    sha: target.sha,
    cronSecret,
    bypassSecret: env.VERCEL_AUTOMATION_BYPASS_SECRET,
    fetchImpl,
  });
  console.log(
    `${target.origin}${WORKER_PATH} answered ${result.status}${result.proven ? "" : " to the question for its proof"}`,
  );
  if (result.counts !== null)
    for (const [name, value] of Object.entries(result.counts))
      console.log(`  ${name}: ${value}`);
  if (result.ok) return 0;
  console.error(meaningOf(result));
  return result.proven ? 1 : 2;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "--candidate") loadLocalEnv();
  process.exitCode = await run(mode, process.env);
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
