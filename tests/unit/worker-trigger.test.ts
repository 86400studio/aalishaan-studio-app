import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({}));

import { isAuthorized } from "@/lib/server/catalogue-revalidation";
import { isEmailLinkOrigin } from "@/lib/server/email/config";
import { deploymentProof, type JobsRouteEnv } from "@/lib/server/jobs/route";

import globalSetup, { verifyPreview } from "../e2e/global-setup";
import { resolveTargetFromEnv } from "../e2e/harness/target";
import { runCandidateWorker } from "../e2e/harness/worker";
import {
  approvedTarget,
  askForProof,
  candidateTarget,
  countsOf,
  cronSecretProblem,
  run,
  triggerWorker,
} from "../../scripts/testing/trigger-worker.mjs";

/**
 * What starts the worker — S1.8 (D-16): Vercel Cron on Production, a GitHub schedule on the Preview deployment of one
 * approved commit.
 */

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
    expect(workflow).toMatch(
      /\npermissions:\n {2}contents: read\n {2}deployments: read\n\n/,
    );
    expect(workflow.match(/permissions:/g)).toHaveLength(1);
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("cancel-in-progress: false");
    // Only the default branch's own file, only once the owner has approved a commit.
    expect(workflow).toContain(
      "if: ${{ github.ref == 'refs/heads/main' && vars.PREVIEW_WORKER_SHA != '' }}",
    );
    expect(workflow).toContain("trigger-worker.mjs --approved\n");
    expect(workflow).toContain("GITHUB_TOKEN: ${{ github.token }}");
    // No address is typed anywhere: it comes from GitHub's record of the approved commit.
    expect(
      [...workflow.matchAll(/vars\.([A-Z_]+)/g)].map(([, v]) => v),
    ).toEqual(["PREVIEW_WORKER_SHA", "PREVIEW_WORKER_SHA"]);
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
    // Each under the name that the program reads.
    for (const line of [
      "CRON_SECRET: ${{ secrets.PREVIEW_CRON_SECRET }}\n",
      "VERCEL_AUTOMATION_BYPASS_SECRET: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}\n",
    ])
      expect(workflow).toContain(`          ${line}`);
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
  const at = (hash: string) =>
    `https://aalishaan-studio-${hash}-86400studios-projects.vercel.app`;
  const ORIGIN = at("0a1b2c3d4");
  const SHA = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const CRON_SECRET = "c".repeat(48);
  /** Vercel's GitHub app, the publisher that counts. */
  const VERCEL = { id: 35613825, login: "vercel[bot]" };
  /** What a deployment at the origin answers to the question for its proof: the route's own code, with its own settings. */
  const proofFrom = (
    origin: string,
    init: RequestInit | undefined,
    over: JobsRouteEnv = {},
  ) =>
    deploymentProof(new Headers(init?.headers).get("x-worker-challenge"), {
      CRON_SECRET,
      VERCEL_ENV: "preview",
      VERCEL_URL: new URL(origin).host,
      VERCEL_GIT_COMMIT_SHA: SHA,
      ...over,
    });
  /** The candidate's deployment behind one `fetch`: it proves itself, then the worker gives the answer. */
  const deployed = (answer: () => Response) =>
    vi.fn<typeof fetch>(async (input, init) =>
      init?.method === "OPTIONS"
        ? Response.json({
            status: "ok",
            proof: proofFrom(new URL(String(input)).origin, init),
          })
        : answer(),
    );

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
      expect(refusal("--approved")).toContain("CRON_SECRET is not set");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("a worker that cannot be reached is a failed run; the error's own words are not printed", () => {
    // The program itself, as the workflow runs it, with a network that knows the deployment and loses the question.
    const commit = "a".repeat(40);
    const built = new Date(Date.now() - 60_000).toISOString();
    const network = `const by = { creator: ${JSON.stringify(VERCEL)}, environment: "Preview" };
    globalThis.fetch = async (input) => {
      const { hostname, pathname } = new URL(String(input));
      if (hostname !== "api.github.com") throw new Error("reset while sending ${"c".repeat(48)}");
      return Response.json(pathname.endsWith("/statuses")
        ? [{ ...by, state: "success", environment_url: "${ORIGIN}" }]
        : [{ ...by, id: 7, sha: "${commit}", created_at: "${built}" }]);
    };`;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(network)}`,
        path.resolve("scripts/testing/trigger-worker.mjs"),
        "--approved",
      ],
      {
        env: {
          NODE_ENV: "test",
          PREVIEW_WORKER_SHA: commit,
          CRON_SECRET: "c".repeat(48),
        },
        encoding: "utf8",
      },
    );
    expect(stdout).toBe(`application ${commit}\ndeployment 7 of ${built}\n`);
    expect(stderr).toBe("The worker could not be reached.\n");
    expect(status).toBe(1);
  });

  it("asks for the proof first, without a secret; then sends the bearer and the bypass to exactly the origin's worker", async () => {
    const fetchImpl = deployed(() =>
      Response.json({ status: "ok", ...COUNTS }),
    );
    const call = () =>
      triggerWorker({
        origin: ORIGIN,
        sha: SHA,
        cronSecret: CRON_SECRET,
        bypassSecret: "b".repeat(32),
        fetchImpl,
      });
    const limits = vi.spyOn(AbortSignal, "timeout");
    expect(await call()).toEqual({
      ok: true,
      proven: true,
      status: 200,
      counts: COUNTS,
    });
    // A run may take the route's whole 60 seconds.
    expect(limits.mock.calls[1][0]).toBeGreaterThan(60_000);
    limits.mockRestore();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [question, order] = fetchImpl.mock.calls;
    for (const [url, init] of [question, order]) {
      expect(String(url)).toBe(`${ORIGIN}/api/jobs/run`);
      expect(init?.redirect).toBe("manual");
    }
    expect(question[1]?.method).toBe("OPTIONS");
    expect(question[1]?.headers).toEqual({
      "x-worker-challenge": expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(question[1]?.body).toBeUndefined();
    const headers = new Headers(order[1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${CRON_SECRET}`);
    expect(headers.get("x-vercel-protection-bypass")).toBe("b".repeat(32));
    // Another number every time: an answer that somebody kept is of no use.
    await call();
    expect(fetchImpl.mock.calls[2][1]?.headers).not.toEqual(
      question[1]?.headers,
    );
  });

  const elsewhere = at("zyxwv9876");
  it.each<[string, (init: RequestInit | undefined) => unknown]>([
    [
      "a deployment with another secret",
      (init) => proofFrom(ORIGIN, init, { CRON_SECRET: "d".repeat(48) }),
    ],
    [
      "another deployment of ours, asked by whoever has the address now",
      (init) => proofFrom(elsewhere, init),
    ],
    [
      "another commit at this address",
      (init) => proofFrom(ORIGIN, init, { VERCEL_GIT_COMMIT_SHA: OTHER }),
    ],
    [
      "a proof for another question",
      () =>
        proofFrom(ORIGIN, {
          headers: { "x-worker-challenge": "0".repeat(64) },
        }),
    ],
    [
      "the question sent back",
      (init) => new Headers(init?.headers).get("x-worker-challenge"),
    ],
    ["no proof", () => undefined],
    ["something that is no text", () => ({ proof: true })],
  ])("denied: %s — no secret is sent", async (_label, proof) => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) =>
      Response.json({ status: "ok", ...COUNTS, proof: proof(init) }),
    );
    const result = await triggerWorker({
      origin: ORIGIN,
      sha: SHA,
      cronSecret: CRON_SECRET,
      bypassSecret: "b".repeat(32),
      fetchImpl,
    });
    expect(result).toEqual({
      ok: false,
      proven: false,
      status: 200,
      counts: null,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toMatch(/c{48}|b{32}/);
  });

  it("denied: the right proof under any status but 200, and a page that is no JSON", async () => {
    const ask = (answer: (proof: string | null) => Response) =>
      askForProof({
        origin: ORIGIN,
        sha: SHA,
        cronSecret: CRON_SECRET,
        fetchImpl: async (_input, init) => answer(proofFrom(ORIGIN, init)),
      });
    expect(await ask((proof) => Response.json({ proof }))).toEqual({
      proven: true,
      status: 200,
    });
    for (const status of [201, 302, 401, 404, 405, 410, 503])
      expect(
        await ask((proof) => Response.json({ proof }, { status })),
      ).toEqual({ proven: false, status });
    for (const page of ["<html>somebody else's</html>", "", "null", "[]"])
      expect(await ask(() => new Response(page))).toEqual({
        proven: false,
        status: 200,
      });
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
      const fetchImpl = deployed(() => response);
      const result = await triggerWorker({
        origin: ORIGIN,
        sha: SHA,
        cronSecret: CRON_SECRET,
        fetchImpl,
      });
      expect(result).toMatchObject({ ok: false, proven: true });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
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

  describe("which deployment it calls", () => {
    const NOW = Date.parse("2026-12-23T12:00:00Z");
    const DAYS_30 = 30 * 24 * 60 * 60 * 1000;
    const ENV = {
      PREVIEW_WORKER_SHA: SHA,
      GITHUB_SHA: OTHER,
      GITHUB_TOKEN: "placeholder-github-token",
      CRON_SECRET,
      VERCEL_AUTOMATION_BYPASS_SECRET: "p".repeat(32),
    };
    type Recorded = {
      id: number;
      sha: string;
      environment: string;
      created_at?: string;
      /** The addresses of its successful builds, the newest first, as GitHub lists them. */
      urls: string[];
      /** GitHub's last word on it is "inactive". */
      gone?: boolean;
      /** Who published the deployment, and its statuses with what they say themselves. */
      creator?: object;
      status?: object;
    };
    const deployment = (over: Partial<Recorded> = {}): Recorded => ({
      id: 7,
      sha: SHA,
      environment: "Preview",
      created_at: "2026-12-20T12:00:00Z",
      urls: [ORIGIN],
      creator: VERCEL,
      ...over,
    });
    /** GitHub's record and every other host behind one `fetch`, with what each was asked. */
    function network(
      record: Recorded[],
      worker = 200,
      github = 200,
      question = 200,
    ) {
      const asked: { method: string; url: URL; headers: Headers }[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        asked.push({ method, url, headers: new Headers(init?.headers) });
        if (method === "OPTIONS")
          return Response.json(
            { status: "ok", proof: proofFrom(url.origin, init) },
            { status: question },
          );
        if (url.hostname !== "api.github.com")
          return Response.json({ status: "ok", ...COUNTS }, { status: worker });
        if (github !== 200) return new Response("{}", { status: github });
        const one = /\/deployments\/(\d+)\/statuses$/.exec(url.pathname);
        if (one !== null)
          return Response.json([
            ...record
              .filter(({ id }) => String(id) === one[1])
              .flatMap(({ urls, gone, status }) => [
                ...(gone ? [{ state: "inactive", environment_url: "" }] : []),
                ...urls.map((environment_url) => ({
                  creator: VERCEL,
                  environment: "Preview",
                  state: "success",
                  environment_url,
                  ...status,
                })),
              ]),
            { state: "pending", environment_url: "https://not-ready.example" },
          ]);
        return Response.json(
          record.filter(
            ({ sha, environment }) =>
              sha === url.searchParams.get("sha") &&
              environment === url.searchParams.get("environment"),
          ),
        );
      });
      const called = (wanted: string) =>
        asked
          .filter(
            ({ method, url }) =>
              method === wanted && url.hostname !== "api.github.com",
          )
          .map(({ url }) => url.href);
      const workers = () => called("GET");
      const questions = () => called("OPTIONS");
      return { asked, fetchImpl, workers, questions };
    }
    const printed: string[] = [];
    async function approved(
      net: ReturnType<typeof network>,
      env: Record<string, string | undefined> = {},
      now = NOW,
    ) {
      const keep = (line: unknown) => void printed.push(String(line));
      vi.spyOn(console, "log").mockImplementation(keep);
      vi.spyOn(console, "error").mockImplementation(keep);
      const code = await run(
        "--approved",
        { ...ENV, ...env },
        { now, fetchImpl: net.fetchImpl },
      );
      return { code, said: printed.join("\n") };
    }
    afterEach(() => {
      printed.length = 0;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it("the approved commit's own — a branch that has moved on to another commit changes nothing", async () => {
      const net = network([
        deployment(),
        deployment({ id: 9, sha: OTHER, urls: [at("zzzzzzzzz")] }),
      ]);
      const { code, said } = await approved(net);
      expect(code).toBe(0);
      expect(net.workers()).toEqual([`${ORIGIN}/api/jobs/run`]);
      // The two commits, each on a line of its own, and nothing secret.
      expect(printed).toContain(`application ${SHA}`);
      expect(printed).toContain(`workflow ${OTHER}`);
      for (const secret of [
        ENV.GITHUB_TOKEN,
        ENV.CRON_SECRET,
        ENV.VERCEL_AUTOMATION_BYPASS_SECRET,
      ])
        expect(said).not.toContain(secret);
    });

    it("GitHub's token goes to GitHub alone, the two secrets to the approved deployment alone", async () => {
      const net = network([deployment()]);
      await approved(net);
      expect(
        net.asked.map(({ method, url, headers }) => [
          method,
          url.origin,
          headers.get("authorization"),
          headers.get("x-vercel-protection-bypass"),
        ]),
      ).toEqual([
        ["GET", "https://api.github.com", `Bearer ${ENV.GITHUB_TOKEN}`, null],
        ["GET", "https://api.github.com", `Bearer ${ENV.GITHUB_TOKEN}`, null],
        ["OPTIONS", ORIGIN, null, null],
        [
          "GET",
          ORIGIN,
          `Bearer ${ENV.CRON_SECRET}`,
          ENV.VERCEL_AUTOMATION_BYPASS_SECRET,
        ],
      ]);
    });

    it("the newest one, when the commit was deployed again", async () => {
      const [newer, older] = [at("nnnnnnnnn"), at("ooooooooo")];
      for (const record of [
        // As Vercel records it: a second address on the same deployment. And as a deployment of its own.
        [deployment({ urls: [newer, older] })],
        [deployment({ urls: [older] }), deployment({ id: 8, urls: [newer] })],
        [
          deployment({ id: 8, urls: [newer] }),
          deployment({ urls: [older] }),
          deployment({ id: 9, urls: [] }),
        ],
      ]) {
        const net = network(record);
        expect((await approved(net)).code).toBe(0);
        expect(net.workers()).toEqual([`${newer}/api/jobs/run`]);
      }
    });

    it.each<[string, Recorded[]]>([
      ["GitHub knows no deployment of it", []],
      ["it was never built", [deployment({ urls: [] })]],
      ["GitHub calls it inactive", [deployment({ gone: true })]],
      [
        "it is Production, as a merge commit is",
        [deployment({ environment: "Production" })],
      ],
      ["another commit's", [deployment({ sha: OTHER })]],
      [
        "somebody else published the record of it",
        [deployment({ creator: { id: 1, login: "another-app[bot]" } })],
      ],
      [
        "somebody else published its status, with an address of our form",
        [
          deployment({
            urls: [at("zyxwv9876")],
            status: { creator: { id: 1, login: "another-app[bot]" } },
          }),
        ],
      ],
      [
        "its status says Production",
        [deployment({ status: { environment: "Production" } })],
      ],
      [
        "its newest address is none of this project's, though an older one is",
        [
          deployment(),
          deployment({
            id: 8,
            urls: ["https://somebody-elses-project.vercel.app"],
          }),
        ],
      ],
    ])("denied: %s — nothing is called", async (_label, record) => {
      const net = network(record);
      const { code, said } = await approved(net);
      expect(code).toBe(2);
      expect([...net.questions(), ...net.workers()]).toEqual([]);
      expect(said).toContain("PREVIEW_WORKER_SHA");
      expect(said).not.toContain("PLAYWRIGHT_");
    });

    it("denied: an address that is not one deployment of this project — the rule the email's link has too", () => {
      const own = ORIGIN.slice("https://".length);
      /** The approved commit's and the tester's candidate alike: one rule for both. */
      const judge = (url: string, over = {}) => {
        const evidence = [
          {
            id: 7,
            sha: SHA,
            ref: SHA,
            environment: "Preview",
            productionEnvironment: false,
            environmentUrl: url,
            createdAt: "2026-12-20T12:00:00Z",
            ...over,
          },
        ];
        const approval = approvedTarget(SHA, evidence, NOW);
        const candidate = candidateTarget(SHA, url, evidence, NOW);
        expect(candidate.ok, url).toBe(approval.ok);
        return approval;
      };
      for (const good of [ORIGIN, at("zyxwv9876")]) {
        expect(judge(good), good).toMatchObject({ ok: true, origin: good });
        expect(isEmailLinkOrigin(good), good).toBe(true);
      }
      for (const bad of [
        `http://${own}`,
        `https://${own}:8443`,
        `https://${own}.example.com`,
        `https://www.${own}`,
        "https://somebody-elses-project.vercel.app",
        "https://aalishaan-studio-0a1b2c3d4-another-team.vercel.app",
        "https://aalishaan-studio-app-git-preview-86400studios-projects.vercel.app",
        "https://aalishaan-studio-app-git-main-86400studios-projects.vercel.app",
        "https://aalishaan-studio-app-86400studios-projects.vercel.app",
        "https://aalishaan-studio-app.vercel.app",
      ]) {
        expect(judge(bad).ok, bad).toBe(false);
        expect(isEmailLinkOrigin(bad), bad).toBe(false);
      }
      // The right address, but by a record that is another commit's or Production's.
      expect(judge(ORIGIN, { sha: OTHER }).ok).toBe(false);
      expect(judge(ORIGIN, { environment: "Production" }).ok).toBe(false);
      expect(judge(ORIGIN, { productionEnvironment: true }).ok).toBe(false);
    });

    it("an approval holds for 30 days from the build, then the schedule is idle: a warning and no failed run", async () => {
      const built = Date.parse("2026-12-20T12:00:00Z");
      const last = network([deployment()]);
      expect((await approved(last, {}, built + DAYS_30)).code).toBe(0);
      expect(last.workers()).toHaveLength(1);
      printed.length = 0;
      const over = network([deployment()]);
      const { code, said } = await approved(over, {}, built + DAYS_30 + 1);
      expect(code).toBe(0);
      expect(over.workers()).toEqual([]);
      expect(said).toMatch(
        /^::warning::Nothing was sent: .*PREVIEW_WORKER_SHA$/,
      );
    });

    it("denied: a build whose date is missing, unreadable or still to come", async () => {
      for (const created_at of [undefined, "soon", "2026-12-24T12:00:00Z"]) {
        const net = network([deployment({ created_at })]);
        expect((await approved(net)).code, String(created_at)).toBe(2);
        expect(net.workers()).toEqual([]);
      }
    });

    it("denied: without a whole commit or a usable secret nobody is asked, not even GitHub", async () => {
      for (const env of [
        { PREVIEW_WORKER_SHA: undefined },
        { PREVIEW_WORKER_SHA: SHA.slice(0, 7) },
        { PREVIEW_WORKER_SHA: SHA.toUpperCase() },
        { PREVIEW_WORKER_SHA: ORIGIN },
        { CRON_SECRET: undefined },
        { CRON_SECRET: "short" },
      ]) {
        const net = network([deployment()]);
        const { code, said } = await approved(net, env);
        expect(code, JSON.stringify(env)).toBe(2);
        expect(net.asked).toEqual([]);
        expect(said).toContain(Object.keys(env)[0]);
        printed.length = 0;
      }
      // A line end that came along when the commit was pasted is no reason to refuse.
      const net = network([deployment()]);
      const pasted = { PREVIEW_WORKER_SHA: `${SHA}\n` };
      expect((await approved(net, pasted)).code).toBe(0);
    });

    it("denied: while GitHub's record cannot be read nothing is sent, and the message says whose fault it is", async () => {
      const offline = network([deployment()]);
      offline.fetchImpl.mockRejectedValue(new Error("no network"));
      for (const net of [
        network([deployment()], 200, 403),
        network([deployment()], 200, 502),
        offline,
      ]) {
        const { code, said } = await approved(net);
        expect(code).toBe(2);
        expect(net.workers()).toEqual([]);
        expect(said).toContain("GitHub's record");
        printed.length = 0;
      }
    });

    it("denied: a deployment that does not prove itself is sent no secret, and the message says what to do", async () => {
      for (const [status, why] of [
        [302, "OPTIONS requests"],
        [401, "OPTIONS requests"],
        [404, "no such deployment any more"],
        [410, "no such deployment any more"],
        [405, "no usable CRON_SECRET"],
        [403, "No proof came back (status 403): try again"],
        [429, "No proof came back (status 429): try again"],
        [500, "No proof came back (status 500): try again"],
        [503, "No proof came back (status 503): try again"],
      ] as const) {
        // The proof itself is right each time: the status alone refuses it.
        const net = network([deployment()], 200, 200, status);
        const { code, said } = await approved(net);
        expect(code, String(status)).toBe(2);
        expect(net.questions()).toEqual([`${ORIGIN}/api/jobs/run`]);
        expect(net.workers()).toEqual([]);
        expect(said).toContain(`answered ${status} to the question`);
        expect(said).toContain(why);
        expect(said).toContain("No secret was sent");
        printed.length = 0;
      }
    });

    it("the browser suite starts only on a deployment that has proven itself, and sends it no secret before", async () => {
      const suite = (net: ReturnType<typeof network>, env = {}, now = NOW) =>
        verifyPreview(
          { origin: ORIGIN, sha: SHA },
          { ...ENV, ...env },
          { now, fetchImpl: net.fetchImpl },
        );
      const right = network([deployment()]);
      await expect(suite(right)).resolves.toMatchObject({ sha: SHA });
      expect(right.questions()).toEqual([`${ORIGIN}/api/jobs/run`]);

      const another = { creator: { id: 1, login: "another-app[bot]" } };
      const record = [deployment()];
      const month = 31 * 24 * 60 * 60 * 1000;
      const refused = [
        [network([]), "no successful Preview deployment"],
        [network([deployment(another)]), "no successful Preview deployment"],
        [
          network([deployment({ urls: [at("zyxwv9876")] })]),
          "no successful Preview deployment",
        ],
        [network(record), "30 days", {}, NOW + month],
        [network(record), "CRON_SECRET is not set", { CRON_SECRET: "" }],
        [
          network(record),
          "not this deployment's proof",
          { CRON_SECRET: "d".repeat(48) },
        ],
        [network(record, 200, 200, 302), "OPTIONS requests"],
        [network(record, 200, 200, 410), "no such deployment any more"],
        [network(record, 200, 200, 503), "No proof came back"],
      ] as const;
      for (const [net, why, env, now] of refused)
        await expect(suite(net, env, now), why).rejects.toThrow(why);
      // What GitHub's record, the age or the settings refuse is not even asked.
      expect(refused.map(([net]) => net.questions().length)).toEqual([
        0, 0, 0, 0, 0, 1, 1, 1, 1,
      ]);
      for (const net of [right, ...refused.map(([each]) => each)]) {
        expect(net.workers()).toEqual([]);
        for (const { url, headers } of net.asked) {
          if (url.origin === ORIGIN)
            expect(headers.has("authorization")).toBe(false);
          expect(headers.has("x-vercel-protection-bypass")).toBe(false);
        }
      }
    });

    it("Playwright's own start makes that check, and after a refusal no test of the run can start", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const start = async (over = {}) => {
        // The start goes by the real clock.
        const net = network([
          deployment({ created_at: new Date().toISOString() }),
        ]);
        vi.stubGlobal("fetch", net.fetchImpl);
        for (const [name, value] of Object.entries({
          ...ENV,
          PLAYWRIGHT_TARGET_MODE: "preview",
          PLAYWRIGHT_BASE_URL: ORIGIN,
          PLAYWRIGHT_CANDIDATE_SHA: SHA,
          ...over,
        }))
          vi.stubEnv(name, value);
        const refusal = await globalSetup().then(
          () => null,
          (error: Error) => error.message,
        );
        expect(net.questions()).toEqual([`${ORIGIN}/api/jobs/run`]);
        expect(net.workers()).toEqual([]);
        for (const { headers } of net.asked)
          expect(headers.has("x-vercel-protection-bypass")).toBe(false);
        return refusal;
      };
      expect(await start()).toBeNull();
      expect(resolveTargetFromEnv(process.env).bypassSecret).toBe(
        ENV.VERCEL_AUTOMATION_BYPASS_SECRET,
      );
      expect(await start({ CRON_SECRET: "d".repeat(48) })).toContain(
        "not this deployment's proof",
      );
      // Every worker of Playwright resolves the target again, also in its watch mode, which goes on after a refusal.
      expect(() => resolveTargetFromEnv(process.env)).toThrow(
        "VERCEL_AUTOMATION_BYPASS_SECRET is not set",
      );
    });

    it("denied: a browser test cannot start the worker of a deployment that gives no proof", async () => {
      const net = network([], 200, 200, 302);
      vi.stubGlobal("fetch", net.fetchImpl);
      vi.stubEnv("CRON_SECRET", CRON_SECRET);
      await expect(
        runCandidateWorker({
          mode: "preview",
          origin: ORIGIN,
          candidateSha: SHA,
          bypassSecret: ENV.VERCEL_AUTOMATION_BYPASS_SECRET,
        }),
      ).rejects.toThrow("OPTIONS requests");
      expect(net.asked).toHaveLength(1);
      expect([...net.asked[0].headers.keys()]).toEqual(["x-worker-challenge"]);
    });

    it("an answer that is no run ends in a failure that says why", async () => {
      for (const [status, why] of [
        [302, "bypass secret"],
        [401, "bypass secret"],
        [404, "did not finish"],
        [503, "did not finish"],
      ] as const) {
        const net = network([deployment()], status);
        const { code, said } = await approved(net);
        expect(code, String(status)).toBe(1);
        expect(said).toContain(`answered ${status}`);
        expect(said).toContain(why);
        printed.length = 0;
      }
    });

    it("a candidate is called at the address its tester names, once GitHub's record proves it", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const call = async (origin: string, over: Partial<Recorded> = {}) => {
        const net = network([deployment(over)]);
        const env = {
          ...ENV,
          PREVIEW_WORKER_SHA: OTHER,
          PLAYWRIGHT_CANDIDATE_SHA: SHA,
          PLAYWRIGHT_BASE_URL: origin,
        };
        const { fetchImpl } = net;
        const code = await run("--candidate", env, { now: NOW, fetchImpl });
        return [code, net.workers()];
      };
      expect(await call(ORIGIN)).toEqual([0, [`${ORIGIN}/api/jobs/run`]]);
      expect(await call(at("zyxwv9876"))).toEqual([2, []]);
      // GitHub's record agrees, but it is another project's address, or a build of 31 days ago.
      const foreign = "https://somebody-elses-project.vercel.app";
      expect(await call(foreign, { urls: [foreign] })).toEqual([2, []]);
      const old = { created_at: "2026-11-22T12:00:00Z" };
      expect(await call(ORIGIN, old)).toEqual([2, []]);
    });
  });
});
