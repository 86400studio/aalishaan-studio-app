import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

import { isAuthorized } from "@/lib/server/catalogue-revalidation";

import { PRODUCTION_HOSTS } from "../../scripts/testing/lib/deployment.mjs";
import {
  countsOf,
  cronSecretProblem,
  triggerWorker,
  validateWorkerAlias,
} from "../../scripts/testing/trigger-worker.mjs";

/** What starts the worker — S1.8 (D-16): Vercel Cron on Production, a GitHub schedule on the Preview alias. */

const read = (file: string) =>
  readFileSync(path.join(process.cwd(), file), "utf8").replace(/\r\n/g, "\n");

describe("Production's schedule", () => {
  it("is one daily run of the worker — the most the Hobby plan deploys", () => {
    const { crons } = JSON.parse(read("vercel.json")) as {
      crons: { path: string; schedule: string }[];
    };
    expect(crons).toHaveLength(1);
    expect(crons[0].path).toBe("/api/jobs/run");
    // A fixed minute and a fixed hour, every day.
    expect(crons[0].schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/);
  });
});

describe("the Preview's schedule", () => {
  const workflow = read(".github/workflows/preview-worker.yml");

  it("runs every five minutes with the least it needs", () => {
    expect(workflow).toContain('- cron: "*/5 * * * *"');
    expect(workflow).toMatch(/permissions:\n {2}contents: read\n/);
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("cancel-in-progress: false");
    // Only the default branch's own file, only once the owner has named the alias.
    expect(workflow).toContain(
      "if: ${{ github.ref == 'refs/heads/main' && vars.PREVIEW_WORKER_ORIGIN != '' }}",
    );
    expect(workflow).not.toContain("pull_request");
  });

  it("is given the worker's secret and the bypass, and no database, email or payment key", () => {
    const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map(
      ([, name]) => name,
    );
    expect(secrets.sort()).toEqual([
      "PREVIEW_CRON_SECRET",
      "VERCEL_AUTOMATION_BYPASS_SECRET",
    ]);
    // No value reaches a shell line: they are environment values only.
    expect(workflow).not.toMatch(/run:.*\$\{\{/);
  });

  it("uses only pinned actions", () => {
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map(([, name]) => name);
    expect(uses.length).toBeGreaterThan(0);
    for (const name of uses) expect(name).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe("the trigger", () => {
  const COUNTS = {
    claimed: 0,
    succeeded: 0,
    retried: 0,
    dead: 0,
    paused: 0,
    unsettled: 0,
    expiries_queued: 0,
    expired_leases: 0,
  };
  const HOST =
    "aalishaan-studio-app-git-preview-86400studios-projects.vercel.app";
  const ORIGIN = `https://${HOST}`;

  it("takes a bare origin that is the address of one of this project's branches", () => {
    for (const origin of [
      ORIGIN,
      // As Vercel shortens a long branch name.
      "https://aalishaan-studio-app-git-claude-s1-315134-86400studios-projects.vercel.app",
    ])
      expect(validateWorkerAlias(`${origin}/`)).toEqual({ ok: true, origin });
  });

  it("denied: any other address — somebody else's on vercel.app, one deployment's, Production's, the main branch's", () => {
    for (const bad of [
      undefined,
      "",
      `http://${HOST}`,
      `${ORIGIN}/api`,
      `${ORIGIN}?x=1`,
      `https://user:pass@${HOST}`,
      `https://${HOST}:8443`,
      `https://${HOST}.example.com`,
      `https://www.${HOST}`,
      "https://somebody-elses-project.vercel.app",
      "https://aalishaan-studio-preview.vercel.app",
      "https://aalishaan-studio-app-git-preview-another-team.vercel.app",
      "https://aalishaan-studio-abc123def-86400studios-projects.vercel.app",
      "https://aalishaan-studio-app-86400studios-projects.vercel.app",
      "https://aalishaan-studio-app-git-main-86400studios-projects.vercel.app",
      ...PRODUCTION_HOSTS.map((host: string) => `https://${host}`),
    ])
      expect(validateWorkerAlias(bad).ok, String(bad)).toBe(false);
  });

  it("says so when no deployment could take the secret: it is too short, or holds a sign the route refuses", () => {
    const long = "k".repeat(32);
    const usable = [long, `${"aB3-._~+/".repeat(4)}==`];
    const refused = [
      ...["", "k".repeat(31)],
      ...["!", "#", "$", " ", ",", "é", "\n", "=k"].map((s) => long + s),
      ...['"', "'", " "].map((s) => s + long),
    ];
    for (const secret of [...usable, ...refused]) {
      const problem = cronSecretProblem(secret);
      expect(problem === null, JSON.stringify(secret)).toBe(
        usable.includes(secret),
      );
      // The route's own rule, so that the two cannot drift apart.
      expect(isAuthorized(`Bearer ${secret}`, secret)).toBe(problem === null);
      if (secret.length >= 32 && problem !== null) {
        expect(problem).toContain("letters and digits only");
        expect(problem).not.toContain(long);
      }
    }
  });

  it("by hand it takes the secrets from the operator's own env file; the schedule never looks for one", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "worker-trigger-"));
    try {
      writeFileSync(
        path.join(folder, ".env.local"),
        `CRON_SECRET=${"placeholder-".repeat(4)}\n`,
      );
      const refusal = (mode: string) => {
        const { status, stderr } = spawnSync(
          process.execPath,
          [path.resolve("scripts/testing/trigger-worker.mjs"), mode],
          { cwd: folder, env: { NODE_ENV: "test" }, encoding: "utf8" },
        );
        // Nothing was sent: there is no target.
        expect(status).toBe(2);
        return stderr;
      };
      expect(refusal("--candidate")).not.toContain("CRON_SECRET");
      expect(refusal("--alias")).toContain("CRON_SECRET is not set");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("sends the bearer and the bypass to exactly the origin's worker, and follows no redirect", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ status: "ok", ...COUNTS }),
    );
    const result = await triggerWorker({
      origin: ORIGIN,
      cronSecret: "c".repeat(48),
      bypassSecret: "b".repeat(32),
      fetchImpl,
    });
    expect(result).toEqual({ ok: true, status: 200, counts: COUNTS });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${ORIGIN}/api/jobs/run`);
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${"c".repeat(48)}`);
    expect(headers.get("x-vercel-protection-bypass")).toBe("b".repeat(32));
  });

  it("a redirect, a refusal and an answer that is not the worker's are not a run", async () => {
    for (const response of [
      new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example" },
      }),
      Response.json({ status: "not_found" }, { status: 404 }),
      new Response("<html>login</html>", { status: 200 }),
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => response);
      const result = await triggerWorker({
        origin: ORIGIN,
        cronSecret: "c".repeat(48),
        fetchImpl,
      });
      expect(result.ok).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("can be loaded by the browser suite, which compiles it to CommonJS", () => {
    // tests/e2e/harness/worker.ts imports it; `import.meta` there stops every test file from loading.
    expect(read("scripts/testing/trigger-worker.mjs")).not.toContain(
      "import.meta",
    );
  });

  it("prints counts only: any other field of an answer is dropped", () => {
    expect(countsOf(JSON.stringify({ ...COUNTS, order: "AS-1001" }))).toEqual(
      COUNTS,
    );
    expect(countsOf(JSON.stringify({ ...COUNTS, dead: "x" }))).toBeNull();
  });
});
