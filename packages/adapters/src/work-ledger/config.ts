/**
 * Fork (FORK.md 1.45): settings of the work ledger. Every behaviour is on unless its switch is set
 * to 0 / false / off. Values are read by literal name so the compose-env test can see each key.
 */
import {
  DEFAULT_WORK_DONE_MIN_CONFIDENCE,
  DEFAULT_WORK_INTAKE_MIN_CONFIDENCE,
  DEFAULT_WORKSTREAM_ATTACH_MIN_CONFIDENCE,
  DEFAULT_WORKSTREAM_NOW_CAP,
  judgeBudgetMs,
} from "@rakazo/core";

export interface WorkLedgerConfig {
  /** `WORK_LEDGER=0`: no work items are kept and the worker pass does nothing. */
  enabled: boolean;
  /** `WORK_LEDGER_JUDGE=0`: no model is asked (items only where the router says so; none closed). */
  judge: boolean;
  judgeTimeoutMs: number;
  intakeMinConfidence: number;
  doneMinConfidence: number;
  /**
   * `WORK_ITEM_CLOSE_JUDGE=0`: an addition's open item is closed by the earlier rule (the run took
   * the message and made any tool call) instead of on evidence that the item itself was handled.
   */
  closeJudge: boolean;
  /**
   * `WORK_FALLBACK_OPEN_ITEM=0`: a message attached to a task by a routing fallback (judge timeout,
   * error, low confidence) and read as work gets no open-work item of its own.
   */
  fallbackOpenItem: boolean;
  /** `WORK_STALL_WATCH=0`: the worker pass does not run. */
  stallWatch: boolean;
  stallWatchIntervalMs: number;
  /** An item with no progress this long, while nothing waits on him, is nudged, then stalled. */
  stallMs: number;
  /** Platform reminders to the owner agent per item before it is marked stalled. */
  nudgesMax: number;
  /** `WORK_STALL_DIGEST=0`: stalled items are counted for the inbox but no chat line is posted. */
  digest: boolean;
  /** `WORKSTREAMS=0`: items are kept without a workstream. */
  workstreams: boolean;
  /** Soft cap on workstreams in `now`; 0 = no cap. Over it the stalest one is parked. */
  nowCap: number;
  attachMinConfidence: number;
  /**
   * Fork (FORK.md 1.54): `WORK_NOTE_JUDGE=0`: an agent's note that stopped moving is not read by
   * the ending judge before it becomes work (it is kept as open work; no inbox item, nothing
   * closed by its text). Optional so older literals keep compiling; absent = on.
   */
  noteJudge?: boolean | undefined;
  /** `WORK_NOTE_JUDGE_BATCH`: notes read per pass and Space (default 3). */
  noteJudgeBatch?: number | undefined;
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

function unitEnv(setting: string | undefined, fallback: number): number {
  const raw = setting?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

export function workLedgerConfig(
  env: Record<string, string | undefined> = process.env,
): WorkLedgerConfig {
  return {
    enabled: on(env.WORK_LEDGER),
    judge: on(env.WORK_LEDGER_JUDGE),
    // Integration 1129: "background" judges (judge-budget.ts): no reply ever waits for them.
    judgeTimeoutMs: judgeBudgetMs("background", env.WORK_LEDGER_JUDGE_TIMEOUT_MS, env, {
      min: 500,
      max: 120_000,
    }),
    intakeMinConfidence: unitEnv(
      env.WORK_INTAKE_MIN_CONFIDENCE,
      DEFAULT_WORK_INTAKE_MIN_CONFIDENCE,
    ),
    doneMinConfidence: unitEnv(env.WORK_DONE_MIN_CONFIDENCE, DEFAULT_WORK_DONE_MIN_CONFIDENCE),
    closeJudge: on(env.WORK_ITEM_CLOSE_JUDGE),
    fallbackOpenItem: on(env.WORK_FALLBACK_OPEN_ITEM),
    stallWatch: on(env.WORK_STALL_WATCH),
    stallWatchIntervalMs: intEnv(env.WORK_STALL_WATCH_INTERVAL_MS, 60_000, 1_000, 3_600_000),
    stallMs: intEnv(env.WORK_STALL_MINUTES, 30, 1, 7 * 24 * 60) * 60_000,
    nudgesMax: intEnv(env.WORK_STALL_NUDGES_MAX, 1, 0, 10),
    digest: on(env.WORK_STALL_DIGEST),
    workstreams: on(env.WORKSTREAMS),
    nowCap: intEnv(env.WORKSTREAM_NOW_CAP, DEFAULT_WORKSTREAM_NOW_CAP, 0, 100),
    attachMinConfidence: unitEnv(
      env.WORKSTREAM_ATTACH_MIN_CONFIDENCE,
      DEFAULT_WORKSTREAM_ATTACH_MIN_CONFIDENCE,
    ),
    noteJudge: on(env.WORK_NOTE_JUDGE),
    noteJudgeBatch: intEnv(env.WORK_NOTE_JUDGE_BATCH, 3, 1, 50),
  };
}
