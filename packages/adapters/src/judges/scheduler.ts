/**
 * Fork (FORK.md 1.52): ONE scheduler for every model judge of this process.
 *
 * Why: the judges share one small-model endpoint, and that endpoint slows sharply when more than
 * a few calls run at once (capacity curve: `judges/eval/capacity.ts`, numbers in FORK.md 1.52).
 * Each judge had its own time limit and some a hedged second call, so several agents working at
 * once pushed every judge past its limit together: the safe defaults ruled (the owner was asked,
 * gates went soft) exactly when the platform was busy.
 *
 * What it does:
 *   - at most `JUDGE_MAX_CONCURRENT` judge calls run at once IN THIS PROCESS (api and worker are
 *     two processes: the endpoint sees up to the sum of both);
 *   - three classes, by who waits for the verdict:
 *       p0  a person or a run waits for it now (routing, decision judge, the brief gate once a
 *           tool call waits on it);
 *       p1  interactive (the reply judge of the finish notice, inbox dedupe at intake, the open-
 *           work judge that ends a run, the queue's merge writer);
 *       p2  recording (work intake and workstream, endings, deliverable picking, direction
 *           change, "settled" judges, the standing review);
 *   - a free slot goes to the highest class waiting (first come within a class; a call a person
 *     waits for, the routing judge, before the ones a run waits for), so a p0 arriving under
 *     saturation passes every queued p1/p2 call. Running calls are never cut. p2 never holds
 *     the last slot (`JUDGE_P2_MAX_CONCURRENT`, default one less than the limit);
 *   - a judge's own time limit starts when its call STARTS (`run` is invoked with the slot), and
 *     the wait for a slot is bounded apart, per class (`JUDGE_QUEUE_WAIT_P0_MS` ...). A call that
 *     gets no slot in that time ends with the judge's own safe default (`onNoSlot`);
 *   - a hedged second call needs a second slot that is free with nobody waiting for it, and p2
 *     never hedges (`slot.tryHedge()`);
 *   - one `judge.call` line per call (name, class, queue_ms, run_ms, outcome; no content) and at
 *     most one `judge.saturated` line a minute with the queue depths.
 *
 * `JUDGE_MAX_CONCURRENT=0` turns the limit off (every call starts at once, as before 1.52).
 */
import { getLogger } from "@rakazo/logging";

export type JudgePriority = "p0" | "p1" | "p2";

const PRIORITIES: readonly JudgePriority[] = ["p0", "p1", "p2"];

/**
 * Per process, from the capacity curve (FORK.md 1.52): the endpoint keeps its latency up to about
 * four new calls at once and slows above that; api and worker each run a scheduler, so two each.
 * (With three each, six owner messages at once pushed the endpoint past that point and half of
 * the routing calls ended without a verdict.)
 */
export const JUDGE_MAX_CONCURRENT_DEFAULT = 2;
/**
 * The wait for a slot of a p0/p1 judge that an agent's tool call waits for, not a person (the
 * decision judge, the brief gate): longer than the class's, because the other outcome is a wrongly
 * asked owner or a gate that goes soft.
 */
export const RUN_WAITS_QUEUE_WAIT_MS = 30_000;
export const JUDGE_QUEUE_WAIT_DEFAULT_MS: Record<JudgePriority, number> = {
  p0: 8_000,
  p1: 20_000,
  p2: 600_000,
};
const SATURATED_LOG_EVERY_MS = 60_000;

export interface JudgeSchedulerConfig {
  /** 0 = no limit. */
  maxConcurrent: number;
  p2MaxConcurrent: number;
  queueWaitMs: Record<JudgePriority, number>;
}

function whole(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text) return fallback;
  const value = Number(text);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

export function judgeSchedulerConfig(
  env: Record<string, string | undefined> = process.env,
): JudgeSchedulerConfig {
  const maxConcurrent = whole(env.JUDGE_MAX_CONCURRENT, JUDGE_MAX_CONCURRENT_DEFAULT, 0, 64);
  return {
    maxConcurrent,
    p2MaxConcurrent: whole(
      env.JUDGE_P2_MAX_CONCURRENT,
      Math.max(1, maxConcurrent - 1),
      1,
      Math.max(1, maxConcurrent),
    ),
    queueWaitMs: {
      p0: whole(env.JUDGE_QUEUE_WAIT_P0_MS, JUDGE_QUEUE_WAIT_DEFAULT_MS.p0, 0, 3_600_000),
      p1: whole(env.JUDGE_QUEUE_WAIT_P1_MS, JUDGE_QUEUE_WAIT_DEFAULT_MS.p1, 0, 3_600_000),
      p2: whole(env.JUDGE_QUEUE_WAIT_P2_MS, JUDGE_QUEUE_WAIT_DEFAULT_MS.p2, 0, 3_600_000),
    },
  };
}

/** The longest a call of this class waits for a slot (for callers that bound a judge from outside). */
export function judgeQueueWaitMs(
  priority: JudgePriority,
  env: Record<string, string | undefined> = process.env,
): number {
  const config = judgeSchedulerConfig(env);
  return config.maxConcurrent === 0 ? 0 : config.queueWaitMs[priority];
}

/** What a running judge call holds. */
export interface JudgeSlot {
  /** How long the call waited for its slot. */
  queueMs: number;
  priority: JudgePriority;
  /**
   * A second slot for a hedged call: the release function, or undefined when none is free, a
   * call is waiting for one, or the class is p2. The caller releases it when the hedge ends.
   */
  tryHedge(): (() => void) | undefined;
}

/**
 * Lets the owner of a queued call raise its class while it waits (the brief gate becomes p0 when
 * a tool call starts waiting on it). No effect once the call runs or has ended.
 */
export interface JudgeTicket {
  promote(priority: JudgePriority): void;
  /** Set by the scheduler while the call is queued. */
  attach?: ((move: ((priority: JudgePriority) => void) | undefined) => void) | undefined;
}

export function judgeTicket(): JudgeTicket {
  let move: ((priority: JudgePriority) => void) | undefined;
  let wanted: JudgePriority | undefined;
  return {
    promote(priority) {
      wanted = priority;
      move?.(priority);
    },
    attach(next) {
      move = next;
      if (next && wanted) next(wanted);
    },
  };
}

export interface JudgeCallSpec {
  /** A stable name for the log, e.g. `decision`, `work_intake`. */
  name: string;
  priority: JudgePriority;
  ticket?: JudgeTicket | undefined;
  /**
   * A person waits for this verdict (the routing judge holds his message for it): it goes ahead
   * of the waiting calls of its class that a run waits for.
   */
  personWaits?: boolean | undefined;
  /** The caller's cancellation: a queued call leaves the queue. */
  signal?: AbortSignal | undefined;
  /** Overrides the class's queue wait for this judge. */
  queueWaitMs?: number | undefined;
  env?: Record<string, string | undefined> | undefined;
}

interface Waiting {
  spec: JudgeCallSpec;
  priority: JudgePriority;
  enqueuedAt: number;
  grant: () => void;
}

/** One finished judge call, as the `judge.call` line tells it. */
export interface JudgeCallRecord {
  name: string;
  priority: JudgePriority;
  queueMs: number;
  runMs: number;
  outcome: "ran" | "timeout" | "threw" | "queue_timeout" | "aborted";
  hedged: boolean;
}

/**
 * Live fix 1129d (N6): a call that hit its own limit returns the judges' "timeout" failure instead
 * of throwing; the line says `timeout`, not `ran`. Reads only the judges' own result shapes.
 */
export function judgeResultTimedOut(value: unknown): boolean {
  if (value === "timeout") return true;
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.answer === "timeout" || record.failure === "timeout" || record.error === "timeout";
}

const observers = new Set<(record: JudgeCallRecord) => void>();

/** For measuring scripts and tests: every finished judge call of this process. Returns the undo. */
export function observeJudgeCalls(listener: (record: JudgeCallRecord) => void): () => void {
  observers.add(listener);
  return () => observers.delete(listener);
}

export interface JudgeScheduler {
  run<T>(
    spec: JudgeCallSpec,
    run: (slot: JudgeSlot) => Promise<T>,
    onNoSlot: (why: "queue_timeout" | "aborted") => T,
  ): Promise<T>;
  /** For tests and the saturation line. */
  state(): { running: number; runningP2: number; queued: Record<JudgePriority, number> };
}

export function createJudgeScheduler(
  options: {
    config?: (env?: Record<string, string | undefined>) => JudgeSchedulerConfig;
    now?: () => number;
  } = {},
): JudgeScheduler {
  const now = options.now ?? Date.now;
  const readConfig = options.config ?? judgeSchedulerConfig;
  const queues: Record<JudgePriority, Waiting[]> = { p0: [], p1: [], p2: [] };
  let running = 0;
  let runningP2 = 0;
  let saturatedLoggedAt = 0;
  // The limit of the last call that asked: the dispatcher needs one when a slot is released.
  let current = readConfig();

  const depths = () => ({ p0: queues.p0.length, p1: queues.p1.length, p2: queues.p2.length });
  const unlimited = () => current.maxConcurrent === 0;
  const canStart = (priority: JudgePriority) =>
    unlimited() ||
    (running < current.maxConcurrent && (priority !== "p2" || runningP2 < current.p2MaxConcurrent));

  const take = (priority: JudgePriority) => {
    running += 1;
    if (priority === "p2") runningP2 += 1;
  };
  const release = (priority: JudgePriority) => {
    running -= 1;
    if (priority === "p2") runningP2 -= 1;
    dispatch();
  };
  function dispatch() {
    for (;;) {
      const priority = PRIORITIES.find((name) => queues[name].length > 0 && canStart(name));
      if (!priority) return;
      const next = queues[priority].shift();
      if (!next) return;
      take(priority);
      next.grant();
    }
  }
  const noteSaturated = () => {
    const at = now();
    if (at - saturatedLoggedAt < SATURATED_LOG_EVERY_MS) return;
    saturatedLoggedAt = at;
    const queued = depths();
    getLogger().warn("judge.saturated", {
      "judge.running": running,
      "judge.max_concurrent": current.maxConcurrent,
      "judge.queued_p0": queued.p0,
      "judge.queued_p1": queued.p1,
      "judge.queued_p2": queued.p2,
    });
  };

  return {
    state: () => ({ running, runningP2, queued: depths() }),
    async run(spec, run, onNoSlot) {
      current = readConfig(spec.env);
      const enqueuedAt = now();
      let priority = spec.priority;
      const log = (
        outcome: JudgeCallRecord["outcome"],
        queueMs: number,
        runMs: number,
        hedged: boolean,
      ) => {
        for (const observer of observers)
          observer({ name: spec.name, priority, queueMs, runMs, outcome, hedged });
        getLogger().info("judge.call", {
          "judge.name": spec.name,
          "judge.class": priority,
          "judge.queue_ms": queueMs,
          "judge.run_ms": runMs,
          "judge.outcome": outcome,
          ...(hedged ? { "judge.hedged": true } : {}),
        });
      };
      if (spec.signal?.aborted) {
        log("aborted", 0, 0, false);
        return onNoSlot("aborted");
      }
      if (queues[priority].length === 0 && canStart(priority)) take(priority);
      else {
        const waitMs = Math.max(0, spec.queueWaitMs ?? current.queueWaitMs[priority]);
        const got = await new Promise<"slot" | "queue_timeout" | "aborted">((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const entry: Waiting = { spec, priority, enqueuedAt, grant: () => finish("slot") };
          const leave = () => {
            const queue = queues[entry.priority];
            const at = queue.indexOf(entry);
            if (at >= 0) queue.splice(at, 1);
          };
          const onAbort = () => finish("aborted");
          function finish(value: "slot" | "queue_timeout" | "aborted") {
            clearTimeout(timer);
            spec.signal?.removeEventListener("abort", onAbort);
            spec.ticket?.attach?.(undefined);
            if (value !== "slot") leave();
            priority = entry.priority;
            resolve(value);
          }
          if (spec.personWaits) {
            const queue = queues[priority];
            let at = 0;
            while (at < queue.length && queue[at]?.spec.personWaits) at += 1;
            queue.splice(at, 0, entry);
          } else queues[priority].push(entry);
          noteSaturated();
          timer = setTimeout(() => finish("queue_timeout"), waitMs);
          spec.signal?.addEventListener("abort", onAbort, { once: true });
          spec.ticket?.attach?.((to) => {
            // Only upwards, and only while it still waits.
            if (PRIORITIES.indexOf(to) >= PRIORITIES.indexOf(entry.priority)) return;
            const queue = queues[entry.priority];
            const at = queue.indexOf(entry);
            if (at < 0) return;
            queue.splice(at, 1);
            entry.priority = to;
            queues[to].push(entry);
            dispatch();
          });
          // A slot may be free for this class though its queue was not empty a moment ago.
          dispatch();
        });
        if (got !== "slot") {
          log(got, now() - enqueuedAt, 0, false);
          return onNoSlot(got);
        }
      }
      const startedAt = now();
      const held = priority;
      let hedged = false;
      const slot: JudgeSlot = {
        queueMs: startedAt - enqueuedAt,
        priority: held,
        tryHedge() {
          if (held === "p2") return undefined;
          if (!unlimited()) {
            if (running >= current.maxConcurrent) return undefined;
            if (queues.p0.length > 0 || queues.p1.length > 0) return undefined;
          }
          take(held);
          hedged = true;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            release(held);
          };
        },
      };
      let outcome: JudgeCallRecord["outcome"] = "ran";
      try {
        const result = await run(slot);
        if (judgeResultTimedOut(result)) outcome = "timeout";
        return result;
      } catch (error) {
        outcome = "threw";
        throw error;
      } finally {
        log(outcome, slot.queueMs, now() - startedAt, hedged);
        release(held);
      }
    },
  };
}

/** The process's one scheduler. */
const processScheduler = createJudgeScheduler();

export function scheduleJudge<T>(
  spec: JudgeCallSpec,
  run: (slot: JudgeSlot) => Promise<T>,
  onNoSlot: (why: "queue_timeout" | "aborted") => T,
): Promise<T> {
  return processScheduler.run(spec, run, onNoSlot);
}

export function judgeSchedulerState() {
  return processScheduler.state();
}
