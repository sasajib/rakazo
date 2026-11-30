/**
 * Fork (FORK.md 1.49): settings of the brief gate, directions first, the budget guard and the
 * direction-change judge. Every behaviour is on unless its switch is 0 / false / off. Values are
 * read by literal name so the compose-env test can see each key.
 */
import { JUDGE_BLOCKING_HEDGE_DEFAULT_MS, judgeBudgetMs } from "@rakazo/core";

export interface BriefConfig {
  /** `BRIEF_GATE=0`: no gate at all (every verdict is none; plan mode alone decides, as before). */
  gate: boolean;
  /** `BRIEF_GATE_JUDGE=0`: no model is asked; the gate is off (a gate without a judge reads nothing). */
  judge: boolean;
  /** Wall time of one judge call. A run's start waits at most this long. */
  judgeTimeoutMs: number;
  /**
   * `BRIEF_GATE_FIRST_CALL_WAIT_MS` (integration 1129; default 0 = not at all: the real judge
   * takes about 2 s, so any wait is only lost time): how long a run's first model call may
   * wait for the gate and the direction-change judge. A verdict that is there in time goes into
   * the prompt; a later one is applied when it arrives (the run's first hand-off or first tool
   * that is not a reporting one waits for it). A value of the judge's limit or more restores the
   * earlier behaviour: the run always waits for the verdict.
   */
  firstCallWaitMs: number;
  /** A call unanswered after this long gets a second one beside it (0 = off). */
  judgeHedgeMs: number;
  /** Model, endpoint and key of both judges; empty = the routing judge's, else the ledger's. */
  judgeModel: string | undefined;
  judgeUrl: string | undefined;
  judgeApiKey: string | undefined;
  judgeMaxInputBytes: number;
  /** `BRIEF_GATE_JUDGE_SHORT=0`: the judge is not asked to keep its reasoning short. */
  judgeShort: boolean;
  /** An `owner_brief` reading below this confidence is `self_brief`. */
  minConfidence: number;
  /** `BRIEF_GATE_TASTE_MIN_CONFIDENCE` (0.5): the bar for a high-taste reading (FORK.md 1.57, live D16). */
  tasteMinConfidence: number;
  /** `BRIEF_GATE_LARGE_NEEDS_OWNER=1`: large work with no taste and nothing outward needs his brief too (default off, live fix 1129d D2). */
  largeNeedsOwner: boolean;
  /** `BRIEF_GATE_TASTE_NEEDS_OWNER=0`: medium taste-bound work is `self_brief`. */
  tasteNeedsOwner: boolean;
  /** `BRIEF_GATE_HANDOFF=0`: hand-offs of runs the owner did not start are not judged. */
  handoff: boolean;
  /** `BRIEF_REUSE=0`: an approved brief / brand kit / standing decision does not cover later work. */
  reuse: boolean;
  /**
   * `BRIEF_GATE_BYPASS=0`: a run that built the work in the same turn although the gate asked for
   * the owner's brief is left as it is (integration 1129).
   */
  bypassCheck: boolean;
  /** Producing tool steps (not reading, not reporting) from which a turn counts as having built. */
  bypassMinSteps: number;
  /** `BRIEF_OPTIONS_FIRST=0`: an owner-locked brief goes straight to production. */
  optionsFirst: boolean;
  /** How many cheap directions the agent shows first. */
  optionsCount: number;
  /** Budget of the directions stage. */
  optionsMaxRuns: number;
  optionsMaxMinutes: number;
  /** `BRIEF_BUDGET_GUARD=0`: a spent budget stops nothing. */
  budgetGuard: boolean;
  /** Budget of a brief that names none. */
  defaultMaxRuns: number;
  defaultMaxMinutes: number;
  /** A brief not touched for this long no longer binds new runs of its chat. */
  liveHours: number;
  /** `DIRECTION_CHANGE=0`: the owner's messages are not read for a change of direction. */
  pivot: boolean;
  pivotTimeoutMs: number;
  /** Below this the message is a normal message. */
  pivotMinConfidence: number;
  pivotMaxInputBytes: number;
  /** `DIRECTION_CHANGE_VAULT=0`: a change of direction / brand kit is not written to the vault. */
  vault: boolean;
}

function on(setting: string | undefined): boolean {
  const flag = setting?.trim().toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "off" || flag === "no");
}

function intEnv(setting: string | undefined, fallback: number, min: number, max: number): number {
  const raw = setting?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function numberEnv(setting: string | undefined, fallback: number, min: number, max: number) {
  const raw = setting?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function text(setting: string | undefined): string | undefined {
  return setting?.trim() || undefined;
}

export function briefConfig(env: Record<string, string | undefined> = process.env): BriefConfig {
  return {
    gate: on(env.BRIEF_GATE),
    judge: on(env.BRIEF_GATE_JUDGE),
    // Integration 1129: both judges of this feature are "blocking" (judge-budget.ts): they run
    // together before the run's first model call, each within the same limit.
    judgeTimeoutMs: judgeBudgetMs("blocking", env.BRIEF_GATE_JUDGE_TIMEOUT_MS, env, {
      min: 1_000,
      max: 30_000,
    }),
    firstCallWaitMs: intEnv(env.BRIEF_GATE_FIRST_CALL_WAIT_MS, 0, 0, 30_000),
    judgeHedgeMs: intEnv(env.BRIEF_GATE_JUDGE_HEDGE_MS, JUDGE_BLOCKING_HEDGE_DEFAULT_MS, 0, 30_000),
    judgeModel: text(env.BRIEF_GATE_JUDGE_MODEL),
    judgeUrl: text(env.BRIEF_GATE_JUDGE_URL),
    judgeApiKey: text(env.BRIEF_GATE_JUDGE_API_KEY),
    judgeMaxInputBytes: intEnv(env.BRIEF_GATE_JUDGE_MAX_INPUT_BYTES, 4_000, 1_000, 20_000),
    judgeShort: on(env.BRIEF_GATE_JUDGE_SHORT),
    // Live fix 1129d (D2): 0.75 (was 0.6); large mechanical work is the agent's brief unless =1.
    minConfidence: numberEnv(env.BRIEF_GATE_MIN_CONFIDENCE, 0.75, 0, 1),
    tasteMinConfidence: numberEnv(env.BRIEF_GATE_TASTE_MIN_CONFIDENCE, 0.5, 0, 1),
    largeNeedsOwner: env.BRIEF_GATE_LARGE_NEEDS_OWNER?.trim()
      ? on(env.BRIEF_GATE_LARGE_NEEDS_OWNER)
      : false,
    tasteNeedsOwner: on(env.BRIEF_GATE_TASTE_NEEDS_OWNER),
    handoff: on(env.BRIEF_GATE_HANDOFF),
    reuse: on(env.BRIEF_REUSE),
    bypassCheck: on(env.BRIEF_GATE_BYPASS),
    bypassMinSteps: intEnv(env.BRIEF_GATE_BYPASS_MIN_STEPS, 4, 1, 200),
    optionsFirst: on(env.BRIEF_OPTIONS_FIRST),
    optionsCount: intEnv(env.BRIEF_OPTIONS_COUNT, 3, 2, 6),
    optionsMaxRuns: intEnv(env.BRIEF_OPTIONS_MAX_RUNS, 4, 1, 50),
    optionsMaxMinutes: intEnv(env.BRIEF_OPTIONS_MAX_MINUTES, 20, 1, 600),
    budgetGuard: on(env.BRIEF_BUDGET_GUARD),
    defaultMaxRuns: intEnv(env.BRIEF_DEFAULT_MAX_RUNS, 12, 1, 500),
    defaultMaxMinutes: intEnv(env.BRIEF_DEFAULT_MAX_MINUTES, 120, 1, 100_000),
    liveHours: intEnv(env.BRIEF_LIVE_HOURS, 72, 1, 24 * 60),
    pivot: on(env.DIRECTION_CHANGE),
    pivotTimeoutMs: judgeBudgetMs("blocking", env.DIRECTION_CHANGE_JUDGE_TIMEOUT_MS, env, {
      min: 1_000,
      max: 30_000,
    }),
    pivotMinConfidence: numberEnv(env.DIRECTION_CHANGE_MIN_CONFIDENCE, 0.8, 0, 1),
    pivotMaxInputBytes: intEnv(env.DIRECTION_CHANGE_JUDGE_MAX_INPUT_BYTES, 6_000, 1_000, 30_000),
    vault: on(env.DIRECTION_CHANGE_VAULT),
  };
}
