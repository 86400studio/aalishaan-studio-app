import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

const sentry = vi.hoisted(() => {
  type Answered = (
    event: { event_id?: string },
    response: { statusCode?: number },
  ) => void;
  const scope = { clearBreadcrumbs: vi.fn() };
  const listening = new Set<Answered>();
  return {
    scope,
    listening,
    captureMessage: vi.fn<(message: string, context: object) => string>(),
    flush: vi.fn<(timeout?: number) => Promise<boolean>>(),
    isEnabled: vi.fn<() => boolean>(),
    getClient: () => ({
      on: (_hook: "afterSendEvent", answered: Answered) => {
        listening.add(answered);
        return () => listening.delete(answered);
      },
    }),
    withIsolationScope: vi.fn((tell: (own: typeof scope) => string) =>
      tell(scope),
    ),
  };
});
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => sentry);
// The two adapters over a privileged client: no test here makes one.
vi.mock("@/lib/server/jobs/store", async (original) => ({
  ...(await original<typeof import("@/lib/server/jobs/store")>()),
  privilegedWorkStore: vi.fn(),
}));
vi.mock("@/lib/server/payments/client", () => ({
  privilegedPaymentStore: vi.fn(),
}));

import * as route from "@/app/api/jobs/run/route";
import type { DeadLetter } from "@/lib/schemas/messages";
import {
  alertOwner,
  deploymentProof,
  handleJobsRun,
  openHandlers,
  type JobsRouteDependencies,
} from "@/lib/server/jobs/route";
import {
  privilegedWorkStore,
  WORK_CALL_TIMEOUT_MS,
  type WorkStore,
} from "@/lib/server/jobs/store";
import { privilegedPaymentStore } from "@/lib/server/payments/client";
import type { PaymentStore } from "@/lib/server/payments/store";

/** `GET /api/jobs/run` — S1.8 (D-16): who may start a run, and what an answer says. */

const SECRET = "c".repeat(48);
const URL_ = "https://preview.example/api/jobs/run";
const SUMMARY = {
  claimed: 1,
  succeeded: 1,
  retried: 0,
  dead: 0,
  paused: 0,
  unsettled: 0,
  expiries_queued: 0,
  expired_leases: 0,
};

function deps(over: Partial<JobsRouteDependencies> = {}) {
  return {
    env: { CRON_SECRET: SECRET },
    store: vi.fn(() => ({}) as WorkStore),
    run: vi.fn(async () => ({ ok: true, summary: SUMMARY })),
    ...over,
    report: vi.fn<(message: string) => void>(),
  };
}
const call = (method = "GET", authorization?: string) =>
  new Request(URL_, {
    method,
    headers: authorization === undefined ? {} : { authorization },
  });

describe("GET /api/jobs/run", () => {
  it("allowed: the exact bearer runs the worker once and answers with counts only", async () => {
    const d = deps();
    const response = await handleJobsRun(call("GET", `Bearer ${SECRET}`), d);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok", ...SUMMARY });
    expect(d.run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no credential", undefined],
    ["a wrong one", `Bearer ${"d".repeat(48)}`],
    ["a prefix of it", `Bearer ${SECRET.slice(0, 40)}`],
    ["the secret without its scheme", SECRET],
    ["another scheme", `Basic ${SECRET}`],
    ["an empty bearer", "Bearer "],
  ])("denied: %s is a plain 404, and nothing is read", async (_l, header) => {
    const d = deps();
    const response = await handleJobsRun(call("GET", header), d);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ status: "not_found" });
    expect(d.store).not.toHaveBeenCalled();
    expect(d.run).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "short"])(
    "denied: a deployment whose secret is %j starts for nobody",
    async (CRON_SECRET) => {
      const d = deps({ env: { CRON_SECRET } });
      const response = await handleJobsRun(
        call("GET", `Bearer ${CRON_SECRET ?? "undefined"}`),
        d,
      );
      expect(response.status).toBe(404);
      expect(d.store).not.toHaveBeenCalled();
    },
  );

  it.each(["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])(
    "denied: %s with the right credential is 405 and starts nothing",
    async (method) => {
      const d = deps();
      const response = await handleJobsRun(call(method, `Bearer ${SECRET}`), d);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(d.store).not.toHaveBeenCalled();
    },
  );

  describe("the proof a Preview gives before it is sent a secret", () => {
    const PREVIEW = {
      CRON_SECRET: SECRET,
      VERCEL_ENV: "preview",
      VERCEL_URL: "aalishaan-studio-0a1b2c3d4-86400studios-projects.vercel.app",
      VERCEL_GIT_COMMIT_SHA: "a".repeat(40),
    };
    const CHALLENGE = "0123456789abcdef".repeat(4);
    const ask = async (
      env: JobsRouteDependencies["env"] = PREVIEW,
      challenge: string | null = CHALLENGE,
      method = "OPTIONS",
    ) => {
      const d = deps({ env });
      const request = new Request(URL_, {
        method,
        headers: challenge === null ? {} : { "x-worker-challenge": challenge },
      });
      const response = await handleJobsRun(request, d);
      // Whatever is asked and answered: nothing is read and nothing runs.
      expect(d.store).not.toHaveBeenCalled();
      expect(d.run).not.toHaveBeenCalled();
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response;
    };

    it("allowed: the question under the worker's secret, for its own address and commit alone", async () => {
      const response = await ask();
      expect(response.status).toBe(200);
      const text = await response.text();
      const { proof, ...rest } = JSON.parse(text) as Record<string, string>;
      expect(rest).toEqual({ status: "ok" });
      expect(proof).toMatch(/^[0-9a-f]{64}$/);
      expect(text).not.toContain(SECRET);
      const proofs = new Set([proof]);
      for (const over of [
        { CRON_SECRET: "d".repeat(48) },
        { VERCEL_URL: "aalishaan-studio-zyxwv9876-86400studios-projects.v" },
        { VERCEL_GIT_COMMIT_SHA: "b".repeat(40) },
      ])
        proofs.add((await (await ask({ ...PREVIEW, ...over })).json()).proof);
      proofs.add((await (await ask(PREVIEW, "f".repeat(64))).json()).proof);
      expect(proofs.size).toBe(5);
    });

    it.each<[string, Partial<JobsRouteDependencies["env"]>]>([
      ["Production", { VERCEL_ENV: "production" }],
      ["a computer of ours", { VERCEL_ENV: undefined }],
      ["a deployment without the secret", { CRON_SECRET: undefined }],
      ["one whose secret is too short", { CRON_SECRET: "c".repeat(31) }],
      ["one that does not know its address", { VERCEL_URL: undefined }],
      ["one that does not know its commit", { VERCEL_GIT_COMMIT_SHA: "" }],
    ])("denied: %s gives none — 405, as before", async (_label, over) => {
      const response = await ask({ ...PREVIEW, ...over });
      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({ status: "method_not_allowed" });
    });

    it.each([null, "", "0", "f".repeat(63), "f".repeat(65), "G".repeat(64)])(
      "denied: the question %j is none — 405",
      async (challenge) => {
        expect((await ask(PREVIEW, challenge)).status).toBe(405);
      },
    );

    it("denied: no other method answers it, and it opens nothing for GET", async () => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"])
        expect((await ask(PREVIEW, CHALLENGE, method)).status).toBe(405);
      expect((await ask(PREVIEW, CHALLENGE, "GET")).status).toBe(404);
    });
  });

  it("no privileged client, and a run that fails, are 503 without a detail", async () => {
    const none = await handleJobsRun(
      call("GET", `Bearer ${SECRET}`),
      deps({ store: () => null }),
    );
    expect(none.status).toBe(503);
    const d = deps({
      run: async () => {
        throw new Error("internal detail");
      },
    });
    const failed = await handleJobsRun(call("GET", `Bearer ${SECRET}`), d);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("detail");
    expect(JSON.stringify(d.report.mock.calls)).not.toContain("detail");
  });

  it("the route file gives the proof from what Vercel says of this deployment; Production's gives none", async () => {
    onTestFinished(() => void vi.unstubAllEnvs());
    const own = {
      CRON_SECRET: SECRET,
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.example",
      VERCEL_GIT_COMMIT_SHA: "a".repeat(40),
    };
    for (const [name, value] of Object.entries(own)) vi.stubEnv(name, value);
    const challenge = "0a".repeat(32);
    const ask = () =>
      route.OPTIONS(
        new Request(URL_, {
          method: "OPTIONS",
          headers: { "x-worker-challenge": challenge },
        }),
      );
    const proven = await ask();
    expect(proven.status).toBe(200);
    expect(await proven.json()).toEqual({
      status: "ok",
      proof: deploymentProof(challenge, own),
    });
    vi.stubEnv("VERCEL_ENV", "production");
    expect((await ask()).status).toBe(405);
  });

  it("the route file answers every method itself, on Node, never cached, within 60 s", () => {
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
    expect(route.maxDuration).toBe(60);
    for (const method of [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ])
      expect(typeof (route as Record<string, unknown>)[method]).toBe(
        "function",
      );
  });
});

/** Everything the three kinds need, in placeholders: a Preview on the TEST project. */
const CONFIGURED = {
  VERCEL_ENV: "preview",
  NEXT_PUBLIC_SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_placeholder",
  SUPABASE_SECRET_KEY: "sb_secret_placeholder",
  SUPABASE_TEST_PROJECT_REF: "abcdefghijklmnopqrst",
  SUPABASE_PROD_PROJECT_REF: "tsrqponmlkjihgfedcba",
  NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_PLACEHOLDER0001",
  RAZORPAY_KEY_SECRET: "placeholder-key-secret",
  RAZORPAY_WEBHOOK_SECRET: "placeholder-webhook-secret",
  ORDER_TOKEN_SECRET: "S".repeat(43),
  EMAIL_API_KEY: "re_placeholder_placeholder",
  EMAIL_FROM_ADDRESS: "orders@example.com",
  EMAIL_TEST_RECIPIENT: "inbox@example.com",
  VERCEL_URL: "aalishaan-studio-0a1b2c3d4-86400studios-projects.vercel.app",
};
const configure = (over: Partial<Record<keyof typeof CONFIGURED, string>>) => {
  for (const [name, value] of Object.entries({ ...CONFIGURED, ...over }))
    vi.stubEnv(name, value);
};

describe("which kinds a deployment carries out", () => {
  beforeEach(() => {
    vi.mocked(privilegedPaymentStore).mockReturnValue({} as PaymentStore);
  });
  afterEach(() => {
    vi.mocked(privilegedPaymentStore).mockReset();
    vi.unstubAllEnvs();
  });
  const open = () => {
    const report = vi.fn<(message: string) => void>();
    const kinds = Object.keys(openHandlers({} as WorkStore, report));
    return { kinds, reported: report.mock.calls.flat() };
  };

  it("fully configured: the three kinds, the one a customer waits for first", () => {
    configure({});
    expect(open()).toEqual({
      kinds: ["send_confirmation", "receipt_pdf", "expire_order"],
      reported: [],
    });
    // No call of a run is without a limit, the payments' included.
    expect(vi.mocked(privilegedPaymentStore).mock.calls).toEqual([
      [WORK_CALL_TIMEOUT_MS],
    ]);
  });

  it.each<[string, Parameters<typeof configure>[0], string[], string]>([
    [
      "Production, with everything configured",
      { VERCEL_ENV: "production" },
      ["receipt_pdf"],
      "payments_closed",
    ],
    [
      "without the payments",
      { NEXT_PUBLIC_RAZORPAY_KEY_ID: "" },
      ["receipt_pdf"],
      "payments_closed",
    ],
    [
      "without the email",
      { EMAIL_API_KEY: "" },
      ["receipt_pdf", "expire_order"],
      "api_key",
    ],
    [
      "on a deployment whose address is not this project's",
      { VERCEL_URL: "unrelated.example" },
      ["receipt_pdf", "expire_order"],
      "link_origin",
    ],
  ])("%s: %s leaves %j", (_label, over, kinds, reason) => {
    configure(over);
    expect(open()).toEqual({
      kinds,
      reported: [`[worker] email closed (${reason})`],
    });
  });

  it("without a client for the payments no order is asked about", () => {
    configure({});
    vi.mocked(privilegedPaymentStore).mockReturnValue(null);
    expect(open().kinds).toEqual(["send_confirmation", "receipt_pdf"]);
  });
});

const DIED = "2026-12-22T09:00:00.123456+00:00";
const letter = (n: number, kind: string, code: string): DeadLetter => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  kind,
  code,
  died_at: DIED,
});

describe("telling the owner of a dead letter", () => {
  const logged = vi.spyOn(console, "error");
  /** What Sentry answers to each message of a run, by its place; a request that failed has no status. */
  const answering = (...statuses: (number | undefined)[]) =>
    sentry.flush.mockImplementation(async () => {
      sentry.captureMessage.mock.results.forEach(({ value }, n) => {
        for (const answered of sentry.listening)
          answered({ event_id: value }, { statusCode: statuses[n] });
      });
      return true;
    });

  beforeEach(() => {
    vi.clearAllMocks();
    logged.mockImplementation(() => undefined);
    sentry.isEnabled.mockReturnValue(true);
    sentry.captureMessage.mockImplementation(
      () => `event-${sentry.captureMessage.mock.calls.length}`,
    );
    answering(200, 200);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is one message for a kind and a code, an issue of its own, and names no order", async () => {
    const newest = letter(3, "send_confirmation", "refused");
    const other = letter(2, "expire_order", "under_review");
    await expect(
      alertOwner([newest, other, letter(1, "send_confirmation", "refused")]),
    ).resolves.toBe(true);
    expect(sentry.captureMessage.mock.calls).toEqual([
      [
        "Pending work needs a person: send_confirmation (refused)",
        {
          level: "error",
          tags: { work_kind: "send_confirmation", work_code: "refused" },
          extra: { count: 2 },
          fingerprint: ["pending-work-dead", newest.id, DIED],
        },
      ],
      [
        "Pending work needs a person: expire_order (under_review)",
        {
          level: "error",
          tags: { work_kind: "expire_order", work_code: "under_review" },
          extra: { count: 1 },
          fingerprint: ["pending-work-dead", other.id, DIED],
        },
      ],
    ]);
  });

  it("the same work, put back and dead again, is an issue of its own; the same death told twice is not", async () => {
    const dead = letter(5, "send_confirmation", "attempts_exhausted");
    // A microsecond later is another death.
    const later = DIED.replace("456", "457");
    for (const died_at of [DIED, DIED, later])
      await alertOwner([{ ...dead, died_at }]);
    const [first, repeated, again] = sentry.captureMessage.mock.calls.map(
      ([, context]) => (context as { fingerprint: string[] }).fingerprint,
    );
    expect(repeated).toEqual(first);
    expect(again).not.toEqual(first);
    expect(again.slice(0, 2)).toEqual(first.slice(0, 2));
  });

  it("leaves out the trail of the run's own requests, before each message", async () => {
    await alertOwner([
      letter(2, "receipt_pdf", "attempts_exhausted"),
      letter(1, "expire_order", "under_review"),
    ]);
    const [cleared, told] = [
      sentry.scope.clearBreadcrumbs,
      sentry.captureMessage,
    ].map(({ mock }) => mock.invocationCallOrder);
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toBeLessThan(told[0]);
    expect(told[0]).toBeLessThan(cleared[1]);
    expect(cleared[1]).toBeLessThan(told[1]);
  });

  it("counts as told only once Sentry has accepted every message", async () => {
    const dead = [
      letter(2, "receipt_pdf", "attempts_exhausted"),
      letter(1, "expire_order", "under_review"),
    ];
    const told = () => {
      sentry.captureMessage.mockClear();
      return alertOwner(dead);
    };
    expect(await told()).toBe(true);
    for (const refused of [429, 503, 302, undefined]) {
      answering(200, refused);
      expect(await told(), String(refused)).toBe(false);
      answering(refused, 200);
      expect(await told(), String(refused)).toBe(false);
    }
    // Nothing is left to send, and no answer has come: the message was dropped on its way.
    sentry.flush.mockResolvedValue(true);
    expect(await told()).toBe(false);
    // Still on its way when the time is up.
    sentry.flush.mockResolvedValue(false);
    expect(await told()).toBe(false);
    // Switched off, Sentry answers that nothing is left to send.
    answering(200, 200);
    sentry.isEnabled.mockReturnValue(false);
    expect(await told()).toBe(false);
    // Nobody goes on listening after its own run.
    expect(sentry.listening.size).toBe(0);
  });

  it("is a run's last act, and only then is the letter marked — through the route's own parts", async () => {
    const dead = letter(7, "receipt_pdf", "attempts_exhausted");
    const store = {
      claim: vi.fn<WorkStore["claim"]>(async () => ({
        ok: true,
        value: { task: null, expired_leases: 0, dead_leases: 0 },
      })),
      unalerted: vi.fn<WorkStore["unalerted"]>(async () => ({
        ok: true,
        value: [dead],
      })),
      markAlerted: vi.fn<WorkStore["markAlerted"]>(async () => ({
        ok: true,
        value: 1,
      })),
    };
    vi.mocked(privilegedWorkStore).mockReturnValue(
      store as unknown as WorkStore,
    );
    configure({ VERCEL_ENV: "production" });
    vi.stubEnv("CRON_SECRET", SECRET);

    const denied = await route.GET(call("GET", `Bearer ${"d".repeat(48)}`));
    expect(denied.status).toBe(404);
    expect(privilegedWorkStore).not.toHaveBeenCalled();

    const response = await route.GET(call("GET", `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", claimed: 0 });
    expect(store.claim).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^run:[0-9a-f-]{36}$/),
      ["receipt_pdf"],
      120,
    );
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(store.markAlerted).toHaveBeenCalledExactlyOnceWith([dead]);
    expect(sentry.flush.mock.invocationCallOrder[0]).toBeLessThan(
      store.markAlerted.mock.invocationCallOrder[0],
    );
  });
});

/**
 * How the SDK reports a message it could not deliver is the library's own behaviour, so nothing of it is a stand-in
 * here: `register()` as the server runs it, the SDK's own transport, and a server on this machine in Sentry's place.
 */
describe("the alert, as the installed Sentry SDK delivers it", () => {
  const heard: string[] = [];
  let status = 200;
  const place = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      if (body.includes('"type":"event"')) heard.push(body);
      if (status === 0) request.socket.destroy();
      else response.writeHead(status).end("{}");
    });
  });
  let tell: typeof alertOwner;
  let trail: (message: string) => void;

  beforeAll(async () => {
    await new Promise<void>((ready) => place.listen(0, "127.0.0.1", ready));
    const { port } = place.address() as AddressInfo;
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("SENTRY_DSN", `http://placeholder@127.0.0.1:${port}/1`);
    vi.doUnmock("@sentry/nextjs");
    vi.resetModules();
    (await import("@/instrumentation")).register();
    tell = (await import("@/lib/server/jobs/route")).alertOwner;
    const { addBreadcrumb } = await import("@sentry/nextjs");
    trail = (message) => addBreadcrumb({ message });
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    place.closeAllConnections();
    place.close();
  });

  it("is told once accepted; refused, cut off or over the limit it is not, and the next run says it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dead = [letter(9, "expire_order", "under_review")];
    const run = async (answer: number) => {
      heard.length = 0;
      status = answer;
      return { told: await tell(dead), requests: heard.length };
    };
    trail("GET /rest/v1/orders?id=eq.1");
    expect(await run(200)).toEqual({ told: true, requests: 1 });
    const [, , event] = heard[0].split("\n");
    expect(JSON.parse(event)).toMatchObject({
      message: "Pending work needs a person: expire_order (under_review)",
      fingerprint: ["pending-work-dead", dead[0].id, DIED],
    });
    expect(heard[0]).not.toContain("/rest/v1/orders");
    expect(await run(503)).toEqual({ told: false, requests: 1 });
    // No answer at all: the connection is closed.
    expect(await run(0)).toEqual({ told: false, requests: 1 });
    // Word for word the message that was refused: the SDK does not drop it as a repeat.
    expect(await run(200)).toEqual({ told: true, requests: 1 });
    expect(await run(429)).toEqual({ told: false, requests: 1 });
    // For as long as the limit lasts the SDK does not even ask.
    expect(await run(200)).toEqual({ told: false, requests: 0 });
  });
});
