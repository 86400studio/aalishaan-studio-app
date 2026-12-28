import "server-only";

import type { DeadLetter, WorkTask } from "@/lib/schemas/messages";

import type { TaskEnd } from "./tasks";
import type { WorkStore } from "./store";

/**
 * One run of the pending-work worker — S1.8 (docs/TECH-ARCHITECTURE.md §2 "Background work and idempotency"; docs/
 * sprint-prompts/S1.8-worker-email-receipt.md §H.3 "Worker"). A run queues the expiries that are due, then takes one
 * task at a time and carries it out, until nothing is due or its time or its number is used up. Whatever is left
 * waits for the next run: nothing is held in memory, so a run may be missed, repeated, cut off or overlap another.
 *
 * - **Time.** No task is started after `CLAIM_WINDOW_MS`; the route itself is cut off at 60 s (its `maxDuration`),
 *   and a claim lasts `LEASE_SECONDS` = 120 s. A task can therefore be taken over only once the run that held it is
 *   certainly gone.
 * - **Kinds.** Only the kinds whose configuration is open are asked for. The first claim prefers the first kind of
 *   `handlers`, the next claim the next one, and so round: a backlog of expiries, or one provider that is down, never
 *   keeps the other kinds waiting. A task of any other kind is never claimed: it keeps its attempts and waits for a
 *   deployment that can do it (Production sends no email before S3.3).
 * - **Alarm.** A task that has run out of attempts, can never succeed or has found an order under review is a dead
 *   letter: it needs a person, stays in the table, and no later run carries it out. The owner is told of it from what
 *   the table holds, never from what this run saw — so the dead letter of a run that was cut off, or whose answer was
 *   lost, is told by the next one — and it is marked only once the alert has left. The mark names the death that was
 *   told: work that was put back and died again meanwhile is news, and the next run tells it.
 */

export const LEASE_SECONDS = 120;
export const CLAIM_WINDOW_MS = 30_000;
export const MAX_TASKS = 20;
/** The most overdue orders one run queues for expiry. */
export const EXPIRY_BATCH = 50;
/** The most dead letters one run tells the owner of. */
export const ALERT_BATCH = 100;

export type TaskHandler = (task: WorkTask) => Promise<TaskEnd>;

export type WorkerDependencies = {
  store: WorkStore;
  /** The open kinds and what carries each one out, the most urgent kind first. */
  handlers: Readonly<Record<string, TaskHandler>>;
  /** This run's name in the claims it makes. */
  worker: string;
  /** Milliseconds from any fixed point. */
  now: () => number;
  /** Where a sanitised reason code goes. */
  report: (message: string) => void;
  /** Tells the owner of work that needs a person. True only once the alert has left. */
  alarm: (dead: readonly DeadLetter[]) => Promise<boolean>;
};

/** What a run did, in numbers. No id, no order, no address. */
export type RunSummary = {
  claimed: number;
  succeeded: number;
  retried: number;
  dead: number;
  paused: number;
  /** Claims whose end this run does not know. One that did not end runs out and is taken again. */
  unsettled: number;
  expiries_queued: number;
  expired_leases: number;
};

export type RunResult = { ok: boolean; summary: RunSummary };

/** The one payload version every kind has: the task is its order, and nothing else is read from it. */
function supported(task: WorkTask): boolean {
  const { payload } = task;
  return (
    task.entity_type === "order" &&
    task.entity_id !== null &&
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    Object.keys(payload).length === 1 &&
    (payload as { v?: unknown }).v === 1
  );
}

async function carryOut(
  task: WorkTask,
  deps: WorkerDependencies,
): Promise<TaskEnd> {
  if (!Object.hasOwn(deps.handlers, task.kind) || !supported(task))
    return deps.store.settle(task, "dead", "unsupported_task");
  let end: TaskEnd;
  try {
    end = await deps.handlers[task.kind](task);
  } catch {
    // Only the kind is reported: an error's own text may quote what it was working on.
    deps.report(`[worker] ${task.kind} threw`);
    return deps.store.settle(task, "retry", "unexpected_error");
  }
  if (end.ok) return end;
  switch (end.refusal) {
    // Somebody else holds the task now: nothing about it may be written here.
    case "lease_lost":
      return end;
    case "unavailable":
      return deps.store.settle(task, "retry", "database_unavailable");
    default:
      return deps.store.settle(task, "dead", end.refusal);
  }
}

/** Tells the owner of every dead letter nobody has been told of. False when the database did not say which. */
async function tellOwner(deps: WorkerDependencies): Promise<boolean> {
  const dead = await deps.store.unalerted(ALERT_BATCH);
  if (!dead.ok) {
    deps.report(`[worker] dead letters not read (${dead.refusal})`);
    return false;
  }
  if (dead.value.length === 0) return true;
  if (!(await deps.alarm(dead.value))) {
    deps.report("[worker] the alert did not leave; the next run tries again");
    return true;
  }
  // If this is lost the next run says it again, in the same Sentry issue (./route.ts).
  const marked = await deps.store.markAlerted(dead.value);
  if (!marked.ok) deps.report(`[worker] alert not marked (${marked.refusal})`);
  else if (marked.value < dead.value.length)
    deps.report(
      `[worker] told of ${dead.value.length} dead letters, marked ${marked.value}`,
    );
  return true;
}

export async function runWorker(deps: WorkerDependencies): Promise<RunResult> {
  const summary: RunSummary = {
    claimed: 0,
    succeeded: 0,
    retried: 0,
    dead: 0,
    paused: 0,
    unsettled: 0,
    expiries_queued: 0,
    expired_leases: 0,
  };
  const kinds = Object.keys(deps.handlers);
  if (kinds.length === 0) return { ok: true, summary };

  const started = deps.now();
  let ok = true;

  if (Object.hasOwn(deps.handlers, "expire_order")) {
    const queued = await deps.store.enqueueExpiries(EXPIRY_BATCH);
    if (queued.ok) summary.expiries_queued = queued.value;
    else {
      ok = false;
      deps.report(`[worker] expiries not queued (${queued.refusal})`);
    }
  }

  while (
    summary.claimed < MAX_TASKS &&
    deps.now() - started < CLAIM_WINDOW_MS
  ) {
    const first = summary.claimed % kinds.length;
    const claim = await deps.store.claim(
      deps.worker,
      [...kinds.slice(first), ...kinds.slice(0, first)],
      LEASE_SECONDS,
    );
    if (!claim.ok) {
      ok = false;
      deps.report(`[worker] no claim (${claim.refusal})`);
      break;
    }
    summary.expired_leases += claim.value.expired_leases;
    summary.dead += claim.value.dead_leases;
    const { task } = claim.value;
    if (task === null) break;
    summary.claimed += 1;

    const end = await carryOut(task, deps);
    if (!end.ok) {
      summary.unsettled += 1;
      deps.report(`[worker] ${task.kind} not settled (${end.refusal})`);
      continue;
    }
    switch (end.value.outcome) {
      case "succeeded":
        summary.succeeded += 1;
        break;
      case "retry":
        summary.retried += 1;
        deps.report(`[worker] ${task.kind} put off (${end.value.code})`);
        break;
      case "paused":
        summary.paused += 1;
        break;
      case "dead":
        summary.dead += 1;
        break;
    }
  }
  return { ok: (await tellOwner(deps)) && ok, summary };
}
