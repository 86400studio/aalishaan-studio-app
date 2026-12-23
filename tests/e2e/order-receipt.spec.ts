import { randomBytes } from "node:crypto";

import { fetchExact } from "../../scripts/testing/lib/http.mjs";

import { exactRequest } from "./harness/bypass";
import { expect, test } from "./harness/fixtures";
import { runCandidateWorker, WORKER_PATH } from "./harness/worker";

/**
 * S1.8 — the receipt's address and the worker's door on the deployed candidate (docs/sprint-prompts/
 * S1.8-worker-email-receipt.md §E), on the desktop and mobile-390 projects.
 *
 * - **A receipt needs its order's link**: under a link no order has, the receipt's address is the same designed 404 as
 *   the order's page, private and never cached, and no answer is a PDF.
 * - **The worker's door**: without this deployment's own secret it is a plain 404 whatever is sent; no other method
 *   starts it; without the bypass the Preview's protection answers, not the application.
 * - **The explicit trigger** (Preview only): the candidate's worker runs for its own secret and answers with counts and
 *   nothing else. IT DOES THE WORK THAT IS DUE ON TEST — the run belongs to the owner-approved TEST plan.
 *
 * What a paid order's receipt and email look like needs a real Test Mode payment: that journey, and the message in the
 * test inbox (P7), are in the sprint record. Every test runs on both projects and in both modes.
 */

const unknownReceipt = () =>
  `/order/${randomBytes(32).toString("base64url")}/receipt`;

test.describe("S1.8 — the receipt's address", () => {
  test("under a link no order has, there is no receipt: the designed 404 where the database answers, 503 where there is none", async ({
    target,
  }) => {
    const raw = await exactRequest(target, unknownReceipt());
    expect(raw.headers["referrer-policy"]).toBe("no-referrer");
    expect(raw.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(raw.headers["cache-control"] ?? "").toContain("no-store");
    expect(raw.headers["content-type"] ?? "").not.toContain("pdf");
    expect(raw.body).not.toContain("%PDF");
    if (target.mode === "preview") {
      expect(raw.status).toBe(404);
      expect(raw.body).toMatch(/<h1[^>]*>A little off the beaten path\.<\/h1>/);
    } else {
      expect(raw.status).toBe(503);
      expect(raw.body).toBe(
        "The PDF could not be created. Please use Print / Save PDF.",
      );
    }
  });

  test("under an address that is no order's at all it is the designed 404", async ({
    target,
  }) => {
    for (const path of [
      "/order/not-a-token/receipt",
      "/order/AS-1001/receipt",
      `${unknownReceipt()}/more`,
    ]) {
      const raw = await exactRequest(target, path);
      expect(raw.status).toBe(404);
      expect(raw.body).toMatch(/<h1[^>]*>A little off the beaten path\.<\/h1>/);
    }
  });
});

test.describe("S1.8 — the worker's door", () => {
  const WRONG = `Bearer ${"0".repeat(48)}`;

  test("no credential and a wrong one are the same plain 404; no other method starts it", async ({
    target,
  }) => {
    for (const headers of [{}, { authorization: WRONG }] as Record<
      string,
      string
    >[]) {
      const response = await exactRequest(target, WORKER_PATH, { headers });
      expect(response.status).toBe(404);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(JSON.parse(response.body)).toEqual({ status: "not_found" });
    }
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await exactRequest(target, WORKER_PATH, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers["allow"], method).toBe("GET");
    }
  });

  test("without the sanctioned bypass the Preview's protection answers — not the worker", async ({
    target,
  }) => {
    const response = await fetchExact(
      new URL(WORKER_PATH, target.origin).toString(),
      {
        origin: target.origin,
        bypassSecret: null,
        headers: { authorization: WRONG },
      },
    );
    if (target.mode === "preview") {
      expect([301, 302, 303, 307, 308, 401, 403]).toContain(response.status);
      expect(response.body).not.toContain('"status"');
    } else {
      expect(response.status).toBe(404);
    }
  });

  test("the explicit trigger: the candidate's worker runs for its own secret and answers with counts only", async ({
    target,
  }) => {
    if (target.mode !== "preview") {
      // A sealed local run has no secret: the worker starts for nobody, and the trigger refuses to try.
      await expect(runCandidateWorker(target)).rejects.toThrow(
        "only triggered on the verified Preview",
      );
      return;
    }
    test.setTimeout(90_000);
    const run = await runCandidateWorker(target);
    expect(run.status).toBe(200);
    expect(run.ok).toBe(true);
    expect(run.counts).not.toBeNull();
  });
});
