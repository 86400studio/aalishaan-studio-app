import { fetchPreviewEvidence } from "../../scripts/testing/lib/deployment.mjs";
import {
  askForProof,
  candidateTarget,
  cronSecretProblem,
  meaningOf,
} from "../../scripts/testing/trigger-worker.mjs";

import { resolveTargetFromEnv } from "./harness/target";

/**
 * The deployment that the suite may send its secrets to, or an error: the bypass secret goes to it before the first
 * page, a staff sign-in after that. Nothing but a random number is sent to it here (S1.8, D-90).
 */
export async function verifyPreview(
  { origin, sha }: { origin: string; sha: string },
  env: Record<string, string | undefined>,
  options: { now?: number; fetchImpl?: typeof fetch } = {},
) {
  const { now = Date.now(), fetchImpl } = options;
  const cronSecret = env.CRON_SECRET ?? "";
  const problem = cronSecretProblem(cronSecret);
  if (problem !== null)
    throw new Error(
      `Preview target not verified: ${problem}; the Preview proves itself with it`,
    );
  const evidence = await fetchPreviewEvidence({
    sha,
    token: env.GITHUB_TOKEN,
    fetchImpl,
  });
  const target = candidateTarget(sha, origin, evidence, now);
  if (!target.ok)
    throw new Error(
      `Preview target not verified: ${target.reasons.join("; ")}`,
    );
  const proof = await askForProof({ origin, sha, cronSecret, fetchImpl });
  if (!proof.proven)
    throw new Error(`Preview target not verified: ${meaningOf(proof)}`);
  return target.deployment;
}

/**
 * Before any browser or credential: in preview mode the configured origin and candidate SHA must match a
 * successful Preview deployment of this repository, at most 30 days old (GitHub Deployments API, written by
 * Vercel's Git integration; the optional read-only GITHUB_TOKEN only raises the rate limit), and the
 * deployment must prove that it is this one and still there (scripts/testing/trigger-worker.mjs
 * `askForProof`; it needs the Preview's CRON_SECRET). Otherwise this throws and no test runs. Local mode
 * only announces itself.
 */
export default async function globalSetup(): Promise<void> {
  const target = resolveTargetFromEnv(process.env);
  if (target.mode === "local" || target.candidateSha === null) {
    console.log(
      `[harness] local mode against ${target.origin} — not Preview evidence`,
    );
    return;
  }
  const deployment = await verifyPreview(
    { origin: target.origin, sha: target.candidateSha },
    process.env,
  ).catch((error: unknown) => {
    // Playwright's watch mode goes on after a refusal. Without the bypass secret no test can start (./harness/target.ts).
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET = "";
    throw error;
  });
  console.log(
    `[harness] Preview verified: GitHub deployment ${deployment.id} (environment ${deployment.environment}, ref ${deployment.ref}, created ${deployment.createdAt}) of ${target.candidateSha} serves ${target.origin} and has proven itself`,
  );
}
