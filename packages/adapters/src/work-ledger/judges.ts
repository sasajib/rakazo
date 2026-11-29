/**
 * Fork (FORK.md 1.45): the work ledger's two judges, on the routing judge's plumbing (its
 * endpoint, `chatWithBudget`, one bounded call, no retry). Neither throws; a missing endpoint, an
 * error, an unreadable answer or the timeout is reported as such and the caller takes the safe
 * default (intake: keep the item; ending: never close it). The log lines carry the verdict and the
 * milliseconds, never text.
 */
import type { WorkEndingAnswer, WorkIntakeAnswer, WorkJudgeFailure } from "@rakazo/core";
import {
  parseWorkEndingAnswer,
  parseWorkIntakeAnswer,
  WORK_ENDING_JUDGE_INSTRUCTIONS,
  WORK_INTAKE_JUDGE_INSTRUCTIONS,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { scheduleJudge } from "../judges/scheduler.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import { chatWithBudget } from "../memory-ledger/model.js";
import { routingConfig } from "../runs/routing/routing-config.js";
import { routingJudgeEndpoint } from "../runs/routing/routing-judge.js";
import type { WorkLedgerConfig } from "./config.js";

export interface WorkJudgeOptions {
  fetchImpl?: FetchLike;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /**
   * Fork (FORK.md 1.52): the longest this call waits for a slot of the judge scheduler (default:
   * the p2 class's minutes). The intake at message time passes a short one: its item is not
   * written yet, so past it the item is kept `unjudged` and the worker's pass asks again.
   */
  queueWaitMs?: number;
}

/**
 * The wait for a judge slot where something waits or nothing is written yet (the intake at
 * message time, the ending judge at a run's end); the worker's pass asks again without it.
 */
export const WORK_FIRST_QUEUE_WAIT_MS = 45_000;

type JudgeConfig = Pick<WorkLedgerConfig, "judge" | "judgeTimeoutMs">;

async function ask<T>(
  name: string,
  instructions: string,
  input: string,
  parse: (raw: unknown) => T | undefined,
  config: JudgeConfig,
  options: WorkJudgeOptions,
): Promise<{ answer: T | WorkJudgeFailure; ms: number }> {
  const started = Date.now();
  const done = (answer: T | WorkJudgeFailure) => ({ answer, ms: Date.now() - started });
  if (!config.judge) return done("off");
  const env = options.env ?? process.env;
  const endpoint = routingJudgeEndpoint(routingConfig(env), env);
  if (!endpoint) return done("off");
  // Fork (FORK.md 1.52): recording judges are p2 of the process's judge scheduler: they may wait
  // minutes for a slot and then still run with their whole limit.
  return scheduleJudge(
    { name, priority: "p2", signal: options.signal, env, queueWaitMs: options.queueWaitMs },
    async () => {
      const deadline = AbortSignal.timeout(config.judgeTimeoutMs);
      // A hard wall-clock bound beside the call's own timeout (live test 1129a N3: the model call's
      // timeout alone let a judge run past its limit): the caller never waits longer than this.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), config.judgeTimeoutMs + 500);
        timer.unref?.();
      });
      try {
        const got = await Promise.race([
          chatWithBudget({
            fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
            url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
            endpoint,
            judge: true,
            messages: [
              { role: "system", content: instructions },
              { role: "user", content: input },
            ],
            maxTokens: 1_500,
            timeoutMs: config.judgeTimeoutMs,
            budgetMs: config.judgeTimeoutMs,
            retries: 0,
            signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
            retryEvent: "work.judge_retry",
          }),
          late,
        ]);
        if (got === "late") return done("timeout");
        if (!got.ok) return done(deadline.aborted ? "timeout" : "error");
        const parsed = parse(got.content);
        return done(parsed ?? "invalid");
      } catch {
        return done(deadline.aborted ? "timeout" : "error");
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    (why) => done(why === "aborted" ? "error" : "timeout"),
  );
}

/** Is this message a piece of work, what is it called, and which workstream is it part of? */
export async function judgeWorkIntake(
  input: string,
  config: JudgeConfig,
  options: WorkJudgeOptions = {},
): Promise<{ answer: WorkIntakeAnswer | WorkJudgeFailure; ms: number }> {
  const judged = await ask(
    "work_intake",
    WORK_INTAKE_JUDGE_INSTRUCTIONS,
    input,
    parseWorkIntakeAnswer,
    config,
    options,
  );
  getLogger().info("work.intake_judged", {
    "work.verdict": typeof judged.answer === "string" ? judged.answer : judged.answer.kind,
    "work.confidence": typeof judged.answer === "string" ? undefined : judged.answer.confidence,
    "work.judge_ms": judged.ms,
  });
  return judged;
}

/** Did the run that just ended handle this item, and did its reply report it? */
export async function judgeWorkEnding(
  input: string,
  config: JudgeConfig,
  options: WorkJudgeOptions = {},
): Promise<{ answer: WorkEndingAnswer | WorkJudgeFailure; ms: number }> {
  const judged = await ask(
    "work_ending",
    WORK_ENDING_JUDGE_INSTRUCTIONS,
    input,
    parseWorkEndingAnswer,
    config,
    options,
  );
  getLogger().info("work.ending_judged", {
    "work.verdict": typeof judged.answer === "string" ? judged.answer : judged.answer.handled,
    "work.reported": typeof judged.answer === "string" ? undefined : judged.answer.reported,
    "work.confidence": typeof judged.answer === "string" ? undefined : judged.answer.confidence,
    "work.judge_ms": judged.ms,
  });
  return judged;
}
