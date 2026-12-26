import { redact } from "../../../scripts/testing/lib/http.mjs";
import {
  cronSecretProblem,
  meaningOf,
  triggerWorker,
  WORKER_PATH,
} from "../../../scripts/testing/trigger-worker.mjs";

import type { ResolvedTarget } from "./target";

/**
 * The explicit trigger of the candidate's own worker — S1.8 (D-16; docs/ENVIRONMENT-PARITY.md §10). The Preview's
 * schedule calls the approved commit's deployment from the default branch; a candidate's worker is started here, on the
 * very deployment the run has already proven to be the candidate's (./target.ts, global-setup.ts). The bearer is the
 * PREVIEW value of CRON_SECRET: sent to that exact origin only, after the deployment has proven that it is this one
 * (`askForProof`), never followed through a redirect, never printed.
 */
export { WORKER_PATH };

export async function runCandidateWorker(target: ResolvedTarget) {
  if (target.mode !== "preview" || target.candidateSha === null)
    throw new Error("the worker is only triggered on the verified Preview");
  const cronSecret = process.env.CRON_SECRET ?? "";
  const problem = cronSecretProblem(cronSecret);
  if (problem !== null)
    throw new Error(
      `${problem} — the explicit trigger needs its Preview value in the trusted local environment`,
    );
  const bypassSecret = target.bypassSecret ?? undefined;
  let result;
  try {
    result = await triggerWorker({
      origin: target.origin,
      sha: target.candidateSha,
      cronSecret,
      bypassSecret,
    });
  } catch (error) {
    throw new Error(
      redact(
        `the worker could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        [cronSecret, target.bypassSecret],
      ),
    );
  }
  if (!result.proven) throw new Error(meaningOf(result));
  return result;
}
