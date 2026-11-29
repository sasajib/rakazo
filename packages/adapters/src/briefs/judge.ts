/**
 * Fork (FORK.md 1.49): one bounded call to the small judge model, shared by the brief gate and the
 * direction-change judge. Same plumbing as the routing judge (runs/routing/routing-judge.ts): the
 * memory ledger's endpoint unless the routing judge or this feature names its own, a hard wall
 * time, an optional hedged second call, never throws. The caller turns a failure into its safe
 * default. Logs never carry content.
 */
import type { GateJudgeAnswer, JudgeFailure, PivotJudgeAnswer } from "@rakazo/core";
import {
  BRIEF_GATE_JUDGE_INSTRUCTIONS,
  BRIEF_JUDGE_SHORT,
  PIVOT_JUDGE_INSTRUCTIONS,
  parseGateJudgeAnswer,
  parsePivotJudgeAnswer,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { JudgePriority, JudgeSlot, JudgeTicket } from "../judges/scheduler.js";
import { judgeQueueWaitMs, RUN_WAITS_QUEUE_WAIT_MS, scheduleJudge } from "../judges/scheduler.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import type { ModelEndpoint } from "../memory-ledger/model.js";
import { chatWithBudget } from "../memory-ledger/model.js";
import { routingConfig } from "../runs/routing/routing-config.js";
import { routingJudgeEndpoint } from "../runs/routing/routing-judge.js";
import type { BriefConfig } from "./config.js";

/** The longest the direction-change judge waits for a slot of the judge scheduler. */
export const DIRECTION_CHANGE_QUEUE_WAIT_MS = 120_000;

export interface JudgeOptions {
  fetchImpl?: FetchLike | undefined;
  env?: Record<string, string | undefined> | undefined;
  signal?: AbortSignal | undefined;
  /**
   * Fork (FORK.md 1.52): lets the caller raise the class of a call that still waits for a slot
   * (the gate becomes p0 when a tool call starts waiting on its verdict).
   */
  ticket?: JudgeTicket | undefined;
}

export interface Judged<T> {
  answer: T | JudgeFailure;
  ms: number;
  model?: string;
  hedged?: boolean;
}

/** This feature's endpoint, else the routing judge's, else the memory ledger's. */
export function briefJudgeEndpoint(
  config: Pick<BriefConfig, "judgeModel" | "judgeUrl" | "judgeApiKey">,
  env: Record<string, string | undefined> = process.env,
): ModelEndpoint | undefined {
  const base = routingJudgeEndpoint(routingConfig(env), env);
  const baseUrl = config.judgeUrl ?? base?.baseUrl;
  if (!baseUrl) return undefined;
  const apiKey = config.judgeApiKey ?? (config.judgeUrl ? undefined : base?.apiKey);
  const model = config.judgeModel ?? base?.model;
  if (!model) return undefined;
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

async function boundedJudge<T>(input: {
  instructions: string;
  judgeInput: string;
  parse: (raw: unknown) => T | undefined;
  timeoutMs: number;
  hedgeMs: number;
  endpoint: ModelEndpoint | undefined;
  retryEvent: string;
  options: JudgeOptions;
  name: string;
  priority: JudgePriority;
  queueWaitMs?: number | undefined;
}): Promise<Judged<T>> {
  const started = Date.now();
  const { endpoint } = input;
  const done = (answer: T | JudgeFailure, hedged?: boolean): Judged<T> => ({
    answer,
    ms: Date.now() - started,
    ...(endpoint ? { model: endpoint.model } : {}),
    ...(hedged ? { hedged } : {}),
  });
  if (!endpoint) return done("off");
  // Fork (FORK.md 1.52): through the process's judge scheduler; the limit starts with the call.
  return scheduleJudge(
    {
      name: input.name,
      priority: input.priority,
      ticket: input.options.ticket,
      queueWaitMs: input.queueWaitMs,
      signal: input.options.signal,
      env: input.options.env,
    },
    (slot) => inSlot(slot, endpoint),
    (why) => done(why === "aborted" ? "error" : "timeout"),
  );
  async function inSlot(slot: JudgeSlot, endpoint: ModelEndpoint): Promise<Judged<T>> {
    const deadline = AbortSignal.timeout(input.timeoutMs);
    const signal = input.options.signal
      ? AbortSignal.any([input.options.signal, deadline])
      : deadline;
    const hedging = input.hedgeMs > 0 && input.hedgeMs < input.timeoutMs;
    const aborts: AbortController[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    type Got = Awaited<ReturnType<typeof chatWithBudget>>;
    // The hedge's body differs by one trailing newline, so a shared endpoint does not fold it into
    // the first (slow) call.
    const launch = (hedge = false): Promise<Got> => {
      const own = new AbortController();
      aborts.push(own);
      return chatWithBudget({
        fetchImpl: input.options.fetchImpl ?? (fetch as unknown as FetchLike),
        url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        endpoint,
        judge: true,
        messages: [
          { role: "system", content: input.instructions },
          { role: "user", content: hedge ? `${input.judgeInput}\n` : input.judgeInput },
        ],
        maxTokens: 1_500,
        timeoutMs: input.timeoutMs,
        budgetMs: input.timeoutMs,
        retries: 0,
        signal: AbortSignal.any([signal, own.signal]),
        retryEvent: input.retryEvent,
      });
    };
    try {
      const call = new Promise<{ value: T; hedged: boolean } | "invalid" | "error">((resolve) => {
        let pending = 0;
        let settled = false;
        let hedgeFired = !hedging;
        let last: "invalid" | "error" = "error";
        const finish = (value: { value: T; hedged: boolean } | "invalid" | "error") => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        };
        const watch = (attempt: Promise<Got>, hedged: boolean) => {
          pending += 1;
          attempt.then(
            (got) => {
              pending -= 1;
              const value = got.ok ? input.parse(got.content) : undefined;
              if (value !== undefined) return finish({ value, hedged });
              last = got.ok ? "invalid" : "error";
              if (pending === 0 && hedgeFired) finish(last);
            },
            () => {
              pending -= 1;
              if (pending === 0 && hedgeFired) finish(last);
            },
          );
        };
        watch(launch(), false);
        if (hedging)
          timer = setTimeout(() => {
            hedgeFired = true;
            if (settled) return;
            // A failed first call is repeated in this call's own slot; a hedge beside a running
            // call needs a second, free slot (1.52) and a recording judge (p2) never hedges.
            if (pending === 0) return watch(launch(true), true);
            const release = slot.tryHedge();
            if (release) watch(launch(true).finally(release), true);
          }, input.hedgeMs);
      });
      // The deadline also ends a call that ignores its own signal.
      const timedOut = new Promise<"timeout">((resolve) => {
        if (signal.aborted) resolve("timeout");
        signal.addEventListener("abort", () => resolve("timeout"), { once: true });
      });
      const answer = await Promise.race([call, timedOut]);
      if (answer === "timeout") return done(deadline.aborted ? "timeout" : "error");
      if (answer === "invalid" || answer === "error")
        return done(deadline.aborted ? "timeout" : answer);
      return done(answer.value, answer.hedged);
    } catch (error) {
      if (deadline.aborted) return done("timeout");
      getLogger().info("brief.judge_unavailable", { error: String(error).slice(0, 200) });
      return done("error");
    } finally {
      if (timer) clearTimeout(timer);
      for (const own of aborts) own.abort();
    }
  }
}

export type BriefJudgeConfig = Pick<
  BriefConfig,
  "judge" | "judgeTimeoutMs" | "judgeHedgeMs" | "judgeModel" | "judgeUrl" | "judgeApiKey"
> &
  Partial<Pick<BriefConfig, "judgeShort">>;

/** Size up a piece of work. Never throws, never takes longer than the timeout. */
export async function judgeBriefGate(
  judgeInput: string,
  config: BriefJudgeConfig,
  options: JudgeOptions = {},
): Promise<Judged<GateJudgeAnswer>> {
  if (!config.judge) return { answer: "off", ms: 0 };
  return boundedJudge({
    instructions:
      config.judgeShort === false
        ? BRIEF_GATE_JUDGE_INSTRUCTIONS
        : `${BRIEF_GATE_JUDGE_INSTRUCTIONS}${BRIEF_JUDGE_SHORT}`,
    judgeInput,
    parse: parseGateJudgeAnswer,
    timeoutMs: config.judgeTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
    endpoint: briefJudgeEndpoint(config, options.env ?? process.env),
    retryEvent: "brief.gate_judge_retry",
    options,
    // The run goes on without the verdict (p1); a tool call that waits on it promotes it to p0
    // through `options.ticket`.
    name: "brief_gate",
    priority: "p1",
    // A run waits for it, not a person: past this the gate is soft (its safe default).
    queueWaitMs: RUN_WAITS_QUEUE_WAIT_MS,
  });
}

/** Does the owner's message change a standing direction, and what does it affect? */
export async function judgeDirectionChange(
  judgeInput: string,
  config: BriefJudgeConfig & Pick<BriefConfig, "pivot" | "pivotTimeoutMs">,
  options: JudgeOptions = {},
): Promise<Judged<PivotJudgeAnswer>> {
  if (!config.pivot || !config.judge) return { answer: "off", ms: 0 };
  return boundedJudge({
    instructions:
      config.judgeShort === false
        ? PIVOT_JUDGE_INSTRUCTIONS
        : `${PIVOT_JUDGE_INSTRUCTIONS}${BRIEF_JUDGE_SHORT}`,
    judgeInput,
    parse: parsePivotJudgeAnswer,
    timeoutMs: config.pivotTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
    endpoint: briefJudgeEndpoint(config, options.env ?? process.env),
    retryEvent: "brief.pivot_judge_retry",
    options,
    // It only records (its card, STANDING.md): p2, no hedge.
    name: "direction_change",
    priority: "p2",
    // Nothing asks this judge again later, so it does not wait the class's minutes: past this
    // the message is not recorded as a change (its safe default).
    queueWaitMs: Math.min(DIRECTION_CHANGE_QUEUE_WAIT_MS, judgeQueueWaitMs("p2", options.env)),
  });
}
