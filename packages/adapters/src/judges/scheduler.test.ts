import { describe, expect, it, vi } from "vitest";
import type { JudgePriority, JudgeSchedulerConfig, JudgeSlot } from "./scheduler.js";
import { createJudgeScheduler, judgeSchedulerConfig, judgeTicket } from "./scheduler.js";

const logged: Array<{ event: string; fields: Record<string, unknown> }> = [];
vi.mock("@rakazo/logging", () => {
  const line = (event: string, fields: Record<string, unknown>) => logged.push({ event, fields });
  return { getLogger: () => ({ info: line, warn: line, error: line }) };
});

const config =
  (over: Partial<JudgeSchedulerConfig> = {}) =>
  (): JudgeSchedulerConfig => ({
    maxConcurrent: 2,
    p2MaxConcurrent: 1,
    queueWaitMs: { p0: 200, p1: 400, p2: 5_000 },
    ...over,
  });

/** A judge call the test ends by hand. */
function gate() {
  let open: (value: string) => void = () => {};
  const done = new Promise<string>((resolve) => {
    open = resolve;
  });
  return { done, open };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function start(
  scheduler: ReturnType<typeof createJudgeScheduler>,
  name: string,
  priority: JudgePriority,
  order: string[],
  extra: {
    ticket?: ReturnType<typeof judgeTicket>;
    signal?: AbortSignal;
    queueWaitMs?: number;
    personWaits?: boolean;
  } = {},
) {
  const held = gate();
  let slot: JudgeSlot | undefined;
  const result = scheduler.run(
    { name, priority, ...extra },
    (got) => {
      slot = got;
      order.push(name);
      return held.done;
    },
    (why) => `default:${why}`,
  );
  return { result, finish: () => held.open(`verdict:${name}`), slot: () => slot };
}

describe("judge scheduler (FORK.md 1.52)", () => {
  it("runs at most the limit at once and gives a freed slot to the highest class waiting", async () => {
    const scheduler = createJudgeScheduler({ config: config() });
    const order: string[] = [];
    const a = start(scheduler, "a", "p1", order);
    const b = start(scheduler, "b", "p1", order);
    const recording = start(scheduler, "recording", "p2", order);
    const interactive = start(scheduler, "interactive", "p1", order);
    const urgent = start(scheduler, "urgent", "p0", order);
    await tick();
    expect(order).toEqual(["a", "b"]);
    expect(scheduler.state()).toEqual({
      running: 2,
      runningP2: 0,
      queued: { p0: 1, p1: 1, p2: 1 },
    });
    a.finish();
    await tick();
    // The p0 that arrived last passes the queued p1 and p2.
    expect(order).toEqual(["a", "b", "urgent"]);
    b.finish();
    await tick();
    expect(order).toEqual(["a", "b", "urgent", "interactive"]);
    urgent.finish();
    await tick();
    expect(order).toEqual(["a", "b", "urgent", "interactive", "recording"]);
    interactive.finish();
    recording.finish();
    expect(await Promise.all([a.result, urgent.result, recording.result])).toEqual([
      "verdict:a",
      "verdict:urgent",
      "verdict:recording",
    ]);
    expect(scheduler.state().running).toBe(0);
  });

  it("recording calls never hold the last slot: a p0 starts at once beside them", async () => {
    const scheduler = createJudgeScheduler({ config: config() });
    const order: string[] = [];
    const first = start(scheduler, "rec1", "p2", order);
    const second = start(scheduler, "rec2", "p2", order);
    await tick();
    expect(order).toEqual(["rec1"]);
    const urgent = start(scheduler, "urgent", "p0", order);
    await tick();
    expect(order).toEqual(["rec1", "urgent"]);
    expect(urgent.slot()?.queueMs).toBeLessThan(50);
    first.finish();
    await tick();
    expect(order).toEqual(["rec1", "urgent", "rec2"]);
    urgent.finish();
    second.finish();
    await Promise.all([first.result, second.result, urgent.result]);
  });

  it("the time limit is the judge's own, from the start of its call; the queue wait is bounded apart and ends in the safe default", async () => {
    const scheduler = createJudgeScheduler({ config: config({ maxConcurrent: 1 }) });
    const order: string[] = [];
    const running = start(scheduler, "running", "p0", order);
    const waits = start(scheduler, "waits", "p0", order, { queueWaitMs: 30 });
    const patient = start(scheduler, "patient", "p2", order);
    expect(await waits.result).toBe("default:queue_timeout");
    expect(order).toEqual(["running"]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    running.finish();
    await tick();
    // The recording call waited far longer than the p0 wait and still ran, with its queue time told.
    expect(order).toEqual(["running", "patient"]);
    expect(patient.slot()?.queueMs).toBeGreaterThanOrEqual(100);
    patient.finish();
    expect(await patient.result).toBe("verdict:patient");
    const lines = logged.filter((line) => line.event === "judge.call").map((line) => line.fields);
    expect(lines.find((line) => line["judge.name"] === "waits")).toMatchObject({
      "judge.class": "p0",
      "judge.outcome": "queue_timeout",
      "judge.run_ms": 0,
    });
    const told = lines.find((line) => line["judge.name"] === "patient");
    expect(told).toMatchObject({ "judge.class": "p2", "judge.outcome": "ran" });
    expect(Number(told?.["judge.queue_ms"])).toBeGreaterThanOrEqual(100);
  });

  it("a hedge needs a free slot with nobody waiting, and a recording call never hedges", async () => {
    const scheduler = createJudgeScheduler({
      config: config({ maxConcurrent: 3, p2MaxConcurrent: 2 }),
    });
    const order: string[] = [];
    const urgent = start(scheduler, "urgent", "p0", order);
    const recording = start(scheduler, "recording", "p2", order);
    await tick();
    expect(recording.slot()?.tryHedge()).toBeUndefined();
    const release = urgent.slot()?.tryHedge();
    expect(release).toBeTypeOf("function");
    expect(scheduler.state().running).toBe(3);
    // Saturated now: no second hedge, and a new call waits.
    expect(urgent.slot()?.tryHedge()).toBeUndefined();
    const next = start(scheduler, "next", "p1", order);
    await tick();
    expect(order).toEqual(["urgent", "recording"]);
    release?.();
    release?.();
    await tick();
    expect(order).toEqual(["urgent", "recording", "next"]);
    expect(scheduler.state().running).toBe(3);
    // A slot is free again only after a call ends; with a call waiting there is no hedge.
    const waiting = start(scheduler, "waiting", "p1", order);
    next.finish();
    await tick();
    expect(urgent.slot()?.tryHedge()).toBeUndefined();
    for (const call of [urgent, recording, waiting]) call.finish();
    await Promise.all([urgent.result, recording.result, next.result, waiting.result]);
    expect(scheduler.state()).toEqual({
      running: 0,
      runningP2: 0,
      queued: { p0: 0, p1: 0, p2: 0 },
    });
  });

  it("a waiting call can be raised to p0, and a cancelled one leaves the queue", async () => {
    const scheduler = createJudgeScheduler({ config: config({ maxConcurrent: 1 }) });
    const order: string[] = [];
    const running = start(scheduler, "running", "p1", order);
    const other = start(scheduler, "other", "p1", order);
    const ticket = judgeTicket();
    const gateCall = start(scheduler, "gate", "p1", order, { ticket });
    const abort = new AbortController();
    const cancelled = start(scheduler, "cancelled", "p0", order, { signal: abort.signal });
    await tick();
    abort.abort();
    expect(await cancelled.result).toBe("default:aborted");
    ticket.promote("p0");
    running.finish();
    await tick();
    expect(order).toEqual(["running", "gate"]);
    expect(gateCall.slot()?.priority).toBe("p0");
    gateCall.finish();
    await tick();
    other.finish();
    await Promise.all([running.result, other.result, gateCall.result]);
    expect(order).toEqual(["running", "gate", "other"]);
  });

  it("a call a person waits for goes ahead of the calls of its class that a run waits for", async () => {
    const scheduler = createJudgeScheduler({ config: config({ maxConcurrent: 1 }) });
    const order: string[] = [];
    const running = start(scheduler, "running", "p0", order);
    const decision = start(scheduler, "decision", "p0", order);
    const routingA = start(scheduler, "routingA", "p0", order, { personWaits: true });
    const routingB = start(scheduler, "routingB", "p0", order, { personWaits: true });
    for (const call of [running, routingA, routingB, decision]) {
      await tick();
      call.finish();
      await call.result;
    }
    expect(order).toEqual(["running", "routingA", "routingB", "decision"]);
  });

  it("says once a minute that it is saturated, with the queue depths", async () => {
    logged.length = 0;
    let at = 1_000_000;
    const scheduler = createJudgeScheduler({ config: config({ maxConcurrent: 1 }), now: () => at });
    const order: string[] = [];
    const running = start(scheduler, "running", "p0", order);
    const second = start(scheduler, "second", "p1", order);
    const third = start(scheduler, "third", "p2", order);
    const saturated = () => logged.filter((line) => line.event === "judge.saturated");
    expect(saturated()).toHaveLength(1);
    expect(saturated()[0]?.fields).toMatchObject({
      "judge.running": 1,
      "judge.max_concurrent": 1,
      "judge.queued_p0": 0,
      "judge.queued_p1": 1,
      "judge.queued_p2": 0,
    });
    at += 61_000;
    const fourth = start(scheduler, "fourth", "p2", order);
    expect(saturated()).toHaveLength(2);
    expect(saturated()[1]?.fields).toMatchObject({ "judge.queued_p1": 1, "judge.queued_p2": 2 });
    for (const call of [running, second, third, fourth]) {
      call.finish();
      await call.result;
    }
  });

  it("reads its limits from the environment; 0 turns the limit off", async () => {
    expect(judgeSchedulerConfig({})).toMatchObject({ maxConcurrent: 2, p2MaxConcurrent: 1 });
    expect(
      judgeSchedulerConfig({ JUDGE_MAX_CONCURRENT: "5", JUDGE_QUEUE_WAIT_P0_MS: "1500" }),
    ).toMatchObject({
      maxConcurrent: 5,
      p2MaxConcurrent: 4,
      queueWaitMs: { p0: 1_500 },
    });
    const scheduler = createJudgeScheduler({ config: config({ maxConcurrent: 0 }) });
    const order: string[] = [];
    const calls = ["a", "b", "c", "d"].map((name) => start(scheduler, name, "p2", order));
    await tick();
    expect(order).toEqual(["a", "b", "c", "d"]);
    for (const call of calls) call.finish();
    await Promise.all(calls.map((call) => call.result));
  });
});

describe("live 1129d N6: a call that hit its limit", () => {
  it("is told as timeout, not ran", async () => {
    const { judgeResultTimedOut } = await import("./scheduler.js");
    expect(judgeResultTimedOut("timeout")).toBe(true);
    expect(judgeResultTimedOut({ answer: "timeout", ms: 20_002 })).toBe(true);
    expect(judgeResultTimedOut({ answer: { verdict: "none" }, ms: 5 })).toBe(false);
    expect(judgeResultTimedOut("error")).toBe(false);
    expect(judgeResultTimedOut(undefined)).toBe(false);
  });
});
