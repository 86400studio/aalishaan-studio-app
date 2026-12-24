import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type {
  BeginSend,
  DeadLetter,
  PreparedConfirmation,
  SendResult,
  WorkSettled,
  WorkTask,
} from "@/lib/schemas/messages";
import {
  confirmationTokenHash,
  deriveConfirmationToken,
} from "@/lib/server/checkout/tokens";
import type { EmailConfig } from "@/lib/server/email/config";
import {
  createWorkStore,
  type WorkResult,
  type WorkStore,
} from "@/lib/server/jobs/store";
import { runConfirmation, runReceipt } from "@/lib/server/jobs/tasks";
import {
  ALERT_BATCH,
  CLAIM_WINDOW_MS,
  EXPIRY_BATCH,
  LEASE_SECONDS,
  MAX_TASKS,
  runWorker,
  type TaskHandler,
  type WorkerDependencies,
} from "@/lib/server/jobs/worker";

/**
 * The pending-work worker — S1.8 (docs/sprint-prompts/S1.8-worker-email-receipt.md §H.3). The database and the
 * provider are doubles; the functions behind the store are proven against a real database in tests/integration/
 * worker.test.ts and messages.test.ts. Proven here: what a run does with each end of a task, that the send is recorded
 * before it is made, and that a run cut off after the provider took the message sends the same request under the same
 * key — one email.
 */

const ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const LEASE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ORDER = "9b2f0c1e-1d2a-4c55-8f0e-0c8f2a7f6b11";

const task = (overrides: Partial<WorkTask> = {}): WorkTask => ({
  id: ID,
  lease: LEASE,
  kind: "probe",
  entity_type: "order",
  entity_id: ORDER,
  payload: { v: 1 },
  attempt: 1,
  max_attempts: 5,
  ...overrides,
});
const ok = <T>(value: T): WorkResult<T> => ({ ok: true, value });
const ended = (
  outcome: WorkSettled["outcome"],
  code = "done",
): WorkResult<WorkSettled> =>
  ok({
    outcome,
    status:
      outcome === "succeeded" ? "done" : outcome === "dead" ? "dead" : "queued",
    code,
  });

function doubles(tasks: WorkTask[] = []) {
  const never = async (): Promise<never> => {
    throw new Error("not expected");
  };
  const store = {
    claim: vi.fn<WorkStore["claim"]>(async () =>
      ok({ task: tasks.shift() ?? null, expired_leases: 0, dead_leases: 0 }),
    ),
    settle: vi.fn<WorkStore["settle"]>(async (_task, outcome, code) =>
      ended(outcome, code),
    ),
    unalerted: vi.fn<WorkStore["unalerted"]>(async () => ok([])),
    markAlerted: vi.fn<WorkStore["markAlerted"]>(async (dead) =>
      ok(dead.length),
    ),
    enqueueExpiries: vi.fn<WorkStore["enqueueExpiries"]>(async () => ok(0)),
    prepareConfirmation: vi.fn<WorkStore["prepareConfirmation"]>(never),
    beginSend: vi.fn<WorkStore["beginSend"]>(never),
    finishSend: vi.fn<WorkStore["finishSend"]>(never),
    prepareReceipt: vi.fn<WorkStore["prepareReceipt"]>(never),
    finishReceipt: vi.fn<WorkStore["finishReceipt"]>(never),
    expireOrder: vi.fn<WorkStore["expireOrder"]>(never),
    receiptView: vi.fn<WorkStore["receiptView"]>(never),
  };
  return {
    store,
    report: vi.fn(),
    alarm: vi.fn<WorkerDependencies["alarm"]>(async () => true),
  };
}

function run(
  d: ReturnType<typeof doubles>,
  handlers: Record<string, TaskHandler>,
  now: () => number = () => 0,
) {
  return runWorker({
    store: d.store,
    handlers,
    worker: "run:test",
    now,
    report: d.report,
    alarm: d.alarm,
  });
}

describe("one run", () => {
  it("claims one task at a time, only of the open kinds, until nothing is due", async () => {
    const d = doubles([task(), task()]);
    const probe = vi.fn<TaskHandler>(async () => ended("succeeded"));
    const result = await run(d, { probe });
    expect(result).toMatchObject({
      ok: true,
      summary: { claimed: 2, succeeded: 2, dead: 0 },
    });
    expect(d.store.claim).toHaveBeenCalledTimes(3);
    expect(d.store.claim).toHaveBeenCalledWith(
      "run:test",
      ["probe"],
      LEASE_SECONDS,
    );
    // No expiry handler: no expiry is queued either.
    expect(d.store.enqueueExpiries).not.toHaveBeenCalled();
    expect(d.alarm).not.toHaveBeenCalled();
  });

  it("each claim prefers the next kind, so that one kind's backlog never keeps the others waiting", async () => {
    const d = doubles([task(), task(), task(), task()]);
    const done: TaskHandler = async () => ended("succeeded");
    await run(d, { probe: done, second: done, third: done });
    expect(d.store.claim.mock.calls.map(([, kinds]) => kinds)).toEqual([
      ["probe", "second", "third"],
      ["second", "third", "probe"],
      ["third", "probe", "second"],
      ["probe", "second", "third"],
      ["second", "third", "probe"],
    ]);
  });

  it("with the expiry open, the overdue orders are queued once, before the first claim", async () => {
    const d = doubles([task({ kind: "expire_order" })]);
    d.store.enqueueExpiries.mockResolvedValue(ok(3));
    const { summary } = await run(d, {
      expire_order: async () => ended("succeeded"),
    });
    expect(d.store.enqueueExpiries.mock.calls).toEqual([[EXPIRY_BATCH]]);
    expect(d.store.enqueueExpiries.mock.invocationCallOrder[0]).toBeLessThan(
      d.store.claim.mock.invocationCallOrder[0],
    );
    expect(summary).toMatchObject({ expiries_queued: 3, succeeded: 1 });
  });

  it("when they could not be queued the run is not ok, and still does what is due", async () => {
    const d = doubles([task({ kind: "expire_order" })]);
    d.store.enqueueExpiries.mockResolvedValue({
      ok: false,
      refusal: "unavailable",
    });
    const result = await run(d, {
      expire_order: async () => ended("succeeded"),
    });
    expect(result).toMatchObject({ ok: false, summary: { succeeded: 1 } });
  });

  it("with nothing open it asks the database for nothing", async () => {
    const d = doubles([task()]);
    expect((await run(d, {})).ok).toBe(true);
    expect(d.store.claim).not.toHaveBeenCalled();
  });

  it("starts no task after its time or past its number; the rest waits", async () => {
    let clock = 0;
    const slow = doubles(Array.from({ length: 9 }, () => task()));
    const result = await run(
      slow,
      {
        probe: async () => {
          clock += CLAIM_WINDOW_MS / 2;
          return ended("succeeded");
        },
      },
      () => clock,
    );
    expect(result.summary.claimed).toBe(2);
    const many = doubles(Array.from({ length: MAX_TASKS + 5 }, () => task()));
    const full = await run(many, { probe: async () => ended("succeeded") });
    expect(full.summary.claimed).toBe(MAX_TASKS);
  });

  it("a lease outlasts the route by a wide margin, so no two runs hold one task", () => {
    expect(LEASE_SECONDS).toBeGreaterThanOrEqual(2 * 60);
    expect(CLAIM_WINDOW_MS).toBeLessThan(60_000);
  });

  it.each<[string, Partial<WorkTask>]>([
    ["another payload version", { payload: { v: 2 } }],
    ["a payload with anything more in it", { payload: { v: 1, email: "x" } }],
    ["a payload that is a list", { payload: [1] }],
    ["no payload", { payload: null }],
    ["an entity that is not an order", { entity_type: "customer" }],
    ["no entity", { entity_id: null }],
    ["a kind it was never given", { kind: "toString" }],
  ])("%s is dead — no handler runs", async (_l, change) => {
    const d = doubles([task(change)]);
    const probe = vi.fn<TaskHandler>();
    const { summary } = await run(d, { probe });
    expect(probe).not.toHaveBeenCalled();
    expect(d.store.settle.mock.calls[0].slice(1)).toEqual([
      "dead",
      "unsupported_task",
    ]);
    expect(summary.dead).toBe(1);
  });

  it("a handler that throws is tried again, and its error's text is not reported", async () => {
    const d = doubles([task()]);
    const { summary } = await run(d, {
      probe: async () => {
        throw new Error("secret detail");
      },
    });
    expect(d.store.settle.mock.calls[0].slice(1)).toEqual([
      "retry",
      "unexpected_error",
    ]);
    expect(summary.retried).toBe(1);
    expect(JSON.stringify(d.report.mock.calls)).not.toContain("secret detail");
  });

  it("a lost lease writes nothing: the task is somebody else's now", async () => {
    const d = doubles([task()]);
    const { summary } = await run(d, {
      probe: async () => ({ ok: false, refusal: "lease_lost" }),
    });
    expect(d.store.settle).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ claimed: 1, unsettled: 1, dead: 0 });
  });

  it("a database that could not answer is tried again; any other refusal needs a person", async () => {
    const d = doubles([task(), task()]);
    const probe = vi
      .fn<TaskHandler>()
      .mockResolvedValueOnce({ ok: false, refusal: "unavailable" })
      .mockResolvedValueOnce({ ok: false, refusal: "state_conflict" });
    const { summary } = await run(d, { probe });
    expect(d.store.settle.mock.calls.map((call) => call.slice(1))).toEqual([
      ["retry", "database_unavailable"],
      ["dead", "state_conflict"],
    ]);
    expect(summary).toMatchObject({ retried: 1, dead: 1 });
  });

  it("leases that ran out for the last time are counted as dead letters", async () => {
    const d = doubles();
    d.store.claim.mockResolvedValueOnce(
      ok({ task: null, expired_leases: 2, dead_leases: 1 }),
    );
    const { summary } = await run(d, { probe: async () => ended("succeeded") });
    expect(summary).toMatchObject({ expired_leases: 2, dead: 1 });
  });

  it("a paused task is counted, never as a failure", async () => {
    const d = doubles([task()]);
    const { summary } = await run(d, {
      probe: async () => ended("paused", "paused"),
    });
    expect(summary).toMatchObject({ paused: 1, retried: 0, dead: 0 });
    expect(d.alarm).not.toHaveBeenCalled();
  });

  it("a claim the database refuses ends the run as not ok", async () => {
    const d = doubles();
    d.store.claim.mockResolvedValue({ ok: false, refusal: "unavailable" });
    expect((await run(d, { probe: async () => ended("dead") })).ok).toBe(false);
    expect(d.store.claim).toHaveBeenCalledTimes(1);
  });
});

describe("dead letters — the owner is told from what the table holds", () => {
  const LETTERS: DeadLetter[] = [
    {
      id: ID,
      kind: "send_confirmation",
      code: "provider_refused",
      died_at: "2026-12-22T09:05:00.654321+00:00",
    },
    {
      id: ORDER,
      kind: "expire_order",
      code: "under_review",
      died_at: "2026-12-22T09:00:00+00:00",
    },
  ];
  const probe: TaskHandler = async () => ended("succeeded");

  it("after its tasks a run tells of every one nobody was told of, whoever left it, and marks exactly those", async () => {
    const d = doubles([task()]);
    const steps: string[] = [];
    d.store.unalerted.mockImplementation(async () => {
      steps.push("read");
      return ok(LETTERS);
    });
    const { ok: well, summary } = await run(d, {
      probe: async () => {
        steps.push("task");
        return ended("succeeded");
      },
    });
    expect(well).toBe(true);
    expect(steps).toEqual(["task", "read"]);
    expect(d.store.unalerted.mock.calls).toEqual([[ALERT_BATCH]]);
    expect(d.alarm.mock.calls).toEqual([[LETTERS]]);
    expect(d.store.markAlerted.mock.calls).toEqual([[LETTERS]]);
    expect(d.report).not.toHaveBeenCalled();
    // This run's own tasks ended well: what it tells of was left by others.
    expect(summary.dead).toBe(0);
  });

  it("a run that could claim nothing still tells", async () => {
    const d = doubles();
    d.store.claim.mockResolvedValue({ ok: false, refusal: "unavailable" });
    d.store.unalerted.mockResolvedValue(ok(LETTERS));
    expect((await run(d, { probe })).ok).toBe(false);
    expect(d.alarm).toHaveBeenCalledTimes(1);
  });

  it("an alert that did not leave is not marked: the next run tells again", async () => {
    const d = doubles();
    d.store.unalerted.mockResolvedValue(ok(LETTERS));
    d.alarm.mockResolvedValue(false);
    expect((await run(d, { probe })).ok).toBe(true);
    expect(d.store.markAlerted).not.toHaveBeenCalled();
    expect(d.report).toHaveBeenCalledTimes(1);
  });

  it("with nothing to tell, nothing is sent and nothing is marked", async () => {
    const d = doubles([task()]);
    await run(d, { probe });
    expect(d.alarm).not.toHaveBeenCalled();
    expect(d.store.markAlerted).not.toHaveBeenCalled();
  });

  it("dead letters that could not be read make the run not ok; a mark that was lost only repeats the alert", async () => {
    const unread = doubles();
    unread.store.unalerted.mockResolvedValue({
      ok: false,
      refusal: "unavailable",
    });
    expect((await run(unread, { probe })).ok).toBe(false);
    expect(unread.alarm).not.toHaveBeenCalled();
    const unmarked = doubles();
    unmarked.store.unalerted.mockResolvedValue(ok(LETTERS));
    unmarked.store.markAlerted.mockResolvedValue({
      ok: false,
      refusal: "unavailable",
    });
    expect((await run(unmarked, { probe })).ok).toBe(true);
    expect(unmarked.report).toHaveBeenCalledTimes(1);
  });

  it("a mark that reaches fewer than were told is one line in the log: somebody was faster, and the next run looks again", async () => {
    const d = doubles();
    d.store.unalerted.mockResolvedValue(ok(LETTERS));
    d.store.markAlerted.mockResolvedValue(ok(1));
    expect((await run(d, { probe })).ok).toBe(true);
    expect(d.report.mock.calls).toEqual([
      ["[worker] told of 2 dead letters, marked 1"],
    ]);
  });
});

describe("the store — one call each, every refusal a name", () => {
  it.each([
    ["ZW001", "invalid_request"],
    ["ZW010", "lease_lost"],
    ["ZW011", "task_mismatch"],
    ["ZW012", "state_conflict"],
    ["23505", "unavailable"],
    ["toString", "unavailable"],
    [null, "unavailable"],
  ])("a database error %s is %s", async (code, refusal) => {
    const store = createWorkStore(async () => ({
      data: null,
      error: { code },
    }));
    expect(await store.enqueueExpiries(5)).toEqual({ ok: false, refusal });
  });

  it("an answer that does not parse, and a call that throws, are unavailable", async () => {
    const odd = createWorkStore(async () => ({
      data: { task: { id: "x" } },
      error: null,
    }));
    const unavailable = { ok: false, refusal: "unavailable" };
    expect(await odd.claim("w", ["a"], 120)).toEqual(unavailable);
    const broken = createWorkStore(async () => {
      throw new Error("reset");
    });
    expect(await broken.claim("w", ["a"], 120)).toEqual(unavailable);
  });

  it("dead letters are read and marked by their own two calls; the time of death goes back as it came", async () => {
    const letter = {
      id: ID,
      kind: "expire_order",
      code: "under_review",
      died_at: "2026-12-22T09:00:00.123456+00:00",
    };
    // Postgres prints no fraction for a whole second.
    const older = {
      ...letter,
      id: ORDER,
      died_at: "2026-12-22T08:00:00+00:00",
    };
    const calls: [string, Record<string, unknown>][] = [];
    const store = createWorkStore(async (name, args) => {
      calls.push([name, args]);
      return {
        data: name === "work_unalerted" ? [letter, older] : 2,
        error: null,
      };
    });
    const told = await store.unalerted(7);
    expect(told).toEqual(ok([letter, older]));
    expect(await store.markAlerted(told.ok ? told.value : [])).toEqual(ok(2));
    expect(calls).toEqual([
      ["work_unalerted", { p_limit: 7 }],
      [
        "work_mark_alerted",
        { p_ids: [ID, ORDER], p_died_at: [letter.died_at, older.died_at] },
      ],
    ]);
  });

  it("every call about a task carries its lease", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const store = createWorkStore(async (name, args) => {
      calls.push([name, args]);
      return { data: null, error: { code: null } };
    });
    const held = task();
    await store.settle(held, "retry", "x");
    await store.prepareConfirmation(held, {} as never);
    await store.beginSend(held, "a".repeat(64));
    await store.finishSend(held, { result: "unknown", code: "x" });
    await store.prepareReceipt(held);
    await store.finishReceipt(held, {
      templateVersion: 1,
      sha256: "a".repeat(64),
      byteSize: 1,
    });
    await store.expireOrder(held, true);
    expect(calls.map(([name]) => name)).toEqual([
      "work_settle",
      "message_prepare_confirmation",
      "message_begin_send",
      "message_finish_send",
      "receipt_prepare",
      "receipt_finish",
      "order_expire",
    ]);
    for (const [name, args] of calls)
      expect(args, name).toMatchObject({ p_work: ID, p_lease: LEASE });
  });
});

const SECRET = "S".repeat(43);
const SALT = "ab".repeat(32);
const TOKEN = deriveConfirmationToken(SECRET, SALT);
const CONFIG: EmailConfig = {
  apiKey: "re_placeholder_placeholder",
  sender: "Aalishaan Studio <orders@example.com>",
  recipientPolicy: "test_inbox",
  testRecipient: "inbox@example.com",
  linkOrigin:
    "https://aalishaan-studio-0a1b2c3d4-86400studios-projects.vercel.app",
  orderTokenSecret: SECRET,
};
type Render = Extract<PreparedConfirmation, { step: "render" }>;
const prepared = (
  message: Partial<Render["message"]> = {},
  order: Partial<Render["order"]> = {},
): Render => ({
  step: "render",
  message: {
    template_id: "order-confirmation",
    template_version: 1,
    sender: CONFIG.sender,
    // What the customer typed: it must not be where the message goes.
    recipient: "customer@example.org",
    recipient_policy: "test_inbox",
    link_origin: CONFIG.linkOrigin,
    provider: "resend",
    provider_key: "order-confirmation/key-1",
    ...message,
  },
  order: {
    order_number: "AS-1001",
    confirmed_at: new Date("2026-12-22T06:30:00.000Z"),
    synthetic: true,
    token_salt: SALT,
    token_hash: confirmationTokenHash(TOKEN),
    items: [
      {
        variant_code: "lantern:white",
        finish_code: "white",
        finish_name: "White",
        artwork_slug: "lantern",
        artwork_title: "Lantern",
        orientation: "Portrait",
        quantity: 2,
        unit_price_paise: BigInt(2200000),
        line_total_paise: BigInt(4400000),
      },
    ],
    totals: {
      subtotal_paise: BigInt(4400000),
      shipping_paise: null,
      tax_paise: null,
      total_paise: BigInt(4400000),
    },
    ...order,
  },
});

/** A provider that keeps its keys as Resend does: a repeat of a key and a body is answered, not sent again. */
function provider() {
  const taken = new Map<string, { body: string; id: string }>();
  const inbox: string[] = [];
  const send = async (request: {
    body: string;
    idempotencyKey: string;
  }): Promise<SendResult> => {
    const known = taken.get(request.idempotencyKey);
    if (known !== undefined)
      return known.body === request.body
        ? { result: "accepted", code: "accepted", messageId: known.id }
        : { result: "conflict", code: "provider_key_conflict" };
    const id = `email-${taken.size + 1}-placeholder`;
    taken.set(request.idempotencyKey, { body: request.body, id });
    inbox.push(request.body);
    return { result: "accepted", code: "accepted", messageId: id };
  };
  return { inbox, send };
}

describe("send_confirmation — one email, also after a crash", () => {
  function confirmation(answer: PreparedConfirmation = prepared()) {
    const d = doubles();
    const order: string[] = [];
    d.store.prepareConfirmation.mockResolvedValue(ok(answer));
    d.store.beginSend.mockImplementation(async () => {
      order.push("begin");
      return ok<BeginSend>({
        step: "send",
        provider_key: "order-confirmation/key-1",
        attempt: 1,
      });
    });
    d.store.finishSend.mockImplementation(async (_task, result) => {
      order.push("finish");
      return ended(result.result === "accepted" ? "succeeded" : "retry");
    });
    return { d, order };
  }

  it("records the send before it is made, then what is known of it", async () => {
    const { d, order } = confirmation();
    const mail = provider();
    const end = await runConfirmation(task(), {
      store: d.store,
      config: CONFIG,
      send: async (request) => {
        order.push("send");
        return mail.send(request);
      },
    });
    expect(end).toEqual(ended("succeeded"));
    expect(order).toEqual(["begin", "send", "finish"]);
    expect(d.store.beginSend.mock.calls[0][1]).toBe(
      createHash("sha256").update(mail.inbox[0]).digest("hex"),
    );
  });

  it("goes to the test inbox — never to the address on the order — and carries the order's own link", async () => {
    const { d } = confirmation();
    const mail = provider();
    await runConfirmation(task(), {
      store: d.store,
      config: CONFIG,
      send: mail.send,
    });
    const body = JSON.parse(mail.inbox[0]) as Record<string, unknown>;
    expect(body.to).toEqual(["inbox@example.com"]);
    expect(Object.keys(body).sort()).toEqual([
      "from",
      "html",
      "subject",
      "tags",
      "text",
      "to",
    ]);
    expect(mail.inbox[0]).not.toContain("customer@example.org");
    expect(body.text).toContain(`${CONFIG.linkOrigin}/order/${TOKEN}`);
  });

  it("cut off after the provider took it: the next run sends the same request under the same key — one email", async () => {
    const { d } = confirmation();
    const mail = provider();
    await expect(
      runConfirmation(task(), {
        store: d.store,
        config: CONFIG,
        send: async (request) => {
          await mail.send(request);
          throw new Error("the process ended here");
        },
      }),
    ).rejects.toThrow();
    expect(d.store.finishSend).not.toHaveBeenCalled();
    const end = await runConfirmation(task({ attempt: 2 }), {
      store: d.store,
      config: CONFIG,
      send: mail.send,
    });
    expect(end).toEqual(ended("succeeded"));
    expect(mail.inbox).toHaveLength(1);
    const [first, second] = d.store.beginSend.mock.calls;
    expect(second[1]).toBe(first[1]);
    expect(d.store.finishSend.mock.calls[0][1]).toMatchObject({
      result: "accepted",
      messageId: "email-1-placeholder",
    });
  });

  it("a message another deployment began keeps that deployment's link: the request is the same", async () => {
    const earlier =
      "https://aalishaan-studio-zyxwv9876-86400studios-projects.vercel.app";
    const { d } = confirmation(prepared({ link_origin: earlier }));
    const mail = provider();
    await runConfirmation(task(), {
      store: d.store,
      config: CONFIG,
      send: mail.send,
    });
    expect(mail.inbox[0]).toContain(`${earlier}/order/${TOKEN}`);
    expect(mail.inbox[0]).not.toContain(CONFIG.linkOrigin);
  });

  it.each<[string, Parameters<typeof prepared>, string, string]>([
    [
      "a message meant for the customer",
      [{ recipient_policy: "customer" }],
      "dead",
      "recipient_not_allowed",
    ],
    [
      // With an order whose link does not fit either: the address is judged before a link is made.
      "a link to an address that is not this project's",
      [
        { link_origin: "https://unrelated.example" },
        { token_hash: "0".repeat(64) },
      ],
      "dead",
      "link_not_allowed",
    ],
    [
      "an order without a link",
      [{}, { token_salt: null }],
      "dead",
      "link_missing",
    ],
    [
      "a link issued under another secret",
      [{}, { token_hash: "0".repeat(64) }],
      "dead",
      "link_mismatch",
    ],
    [
      "a template this deployment does not know",
      [{ template_version: 2 }],
      "retry",
      "template_unknown",
    ],
  ])("denied: %s — nothing is sent", async (_label, change, outcome, code) => {
    const { d } = confirmation(prepared(...change));
    const send = vi.fn();
    await runConfirmation(task(), { store: d.store, config: CONFIG, send });
    expect(send).not.toHaveBeenCalled();
    expect(d.store.beginSend).not.toHaveBeenCalled();
    expect(d.store.settle.mock.calls[0].slice(1)).toEqual([outcome, code]);
  });

  it("denied: a send the database does not allow is not made", async () => {
    const { d } = confirmation();
    d.store.beginSend.mockResolvedValue(
      ok({
        step: "settled",
        outcome: "paused",
        status: "queued",
        code: "paused",
      }),
    );
    const send = vi.fn();
    const end = await runConfirmation(task(), {
      store: d.store,
      config: CONFIG,
      send,
    });
    expect(send).not.toHaveBeenCalled();
    expect(end).toMatchObject({ ok: true, value: { outcome: "paused" } });
  });
});

describe("receipt_pdf — stored first, recorded second", () => {
  const PDF = new Uint8Array([37, 80, 68, 70, 45]);
  function receipt() {
    const d = doubles();
    d.store.prepareReceipt.mockResolvedValue(
      ok({ step: "render", order_id: ORDER, receipt: {} as never }),
    );
    d.store.finishReceipt.mockResolvedValue(ended("succeeded"));
    return d;
  }

  it("records the file the bucket holds for the order", async () => {
    const d = receipt();
    const keep = vi.fn(async () => ({ sha256: "b".repeat(64), byteSize: 5 }));
    await runReceipt(task(), {
      store: d.store,
      render: async () => PDF,
      keep,
    });
    expect(keep).toHaveBeenCalledWith(ORDER, PDF);
    expect(d.store.finishReceipt.mock.calls[0][1]).toEqual({
      templateVersion: 1,
      sha256: "b".repeat(64),
      byteSize: 5,
    });
  });

  it.each<
    [string, () => Promise<Uint8Array>, "mismatch" | null, string, string]
  >([
    [
      "a render that throws",
      async () => {
        throw new Error("font");
      },
      null,
      "retry",
      "render_failed",
    ],
    [
      "a bucket that does not answer",
      async () => PDF,
      null,
      "retry",
      "storage_unavailable",
    ],
    [
      "another file at the order's path",
      async () => PDF,
      "mismatch",
      "dead",
      "file_mismatch",
    ],
    [
      "a file over the bucket's limit",
      async () => new Uint8Array(1024 * 1024 + 1),
      null,
      "dead",
      "file_too_large",
    ],
  ])("%s records no file", async (_label, render, kept, outcome, code) => {
    const d = receipt();
    await runReceipt(task(), {
      store: d.store,
      render,
      keep: async () => kept,
    });
    expect(d.store.finishReceipt).not.toHaveBeenCalled();
    expect(d.store.settle.mock.calls[0].slice(1)).toEqual([outcome, code]);
  });
});
