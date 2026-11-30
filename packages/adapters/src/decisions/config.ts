/**
 * Fork (FORK.md 1.46): settings of decision rights, the reply judge, the owner's inbox and the
 * push policy. Every behaviour is on unless its switch is set to 0 / false / off. Values are read
 * by literal name so the compose-env test can see each key.
 */
import { JUDGE_BLOCKING_HEDGE_DEFAULT_MS, judgeBudgetMs } from "@rakazo/core";

export interface DecisionsConfig {
  /** `DECISION_POLICY=0`: agents ask as before; nothing is decided for the owner. */
  policy: boolean;
  /** `DECISION_JUDGE=0`: no model is asked; every pending decision goes to the owner. */
  judge: boolean;
  /**
   * Wall time of one decision reading (at most two calls). The asking tool call is held at most
   * this long: the "blocking" class of the shared judge budget (judge-budget.ts) unless
   * `DECISION_JUDGE_TIMEOUT_MS` is set.
   */
  judgeTimeoutMs: number;
  /** `DECISION_JUDGE_HEDGE_MS`: a call unanswered after this long gets its second call (0 = off). */
  judgeHedgeMs: number;
  /** Model, endpoint and key of the judges; empty = the memory ledger's (1.10). */
  judgeModel: string | undefined;
  judgeUrl: string | undefined;
  judgeApiKey: string | undefined;
  /** Under this the platform never does more than decide_notify. */
  minConfidence: number;
  /** Under this it asks. */
  askBelowConfidence: number;
  /** Platform-made decisions per chat and hour; past it the question goes to the owner. */
  maxAutoPerHour: number;
  /** `DECISION_FINAL_REPLY=0`: a question at the end of a reply is tracked, never decided. */
  finalReply: boolean;
  /** `REPLY_JUDGE=0`: final replies are not read (no prose asks tracked, pushes as before). */
  replyJudge: boolean;
  replyJudgeTimeoutMs: number;
  /**
   * `REPLY_JUDGE_PUSH_WAIT_MS` (integration 1129): how long a run's "finished" notification may
   * wait for the reply judge. Past it the notification goes out by the earlier rule (every reply
   * that marks the chat unread). The reply itself and the run's later steps never wait.
   */
  replyJudgePushWaitMs: number;
  replyJudgeMinConfidence: number;
  /** `OWNER_INBOX=0`: no inbox items are made. */
  inbox: boolean;
  /** `OWNER_INBOX_DEDUPE=0`: the same question from several runs stays several items. */
  inboxDedupe: boolean;
  inboxDedupeMinSimilarity: number;
  inboxDedupeMinConfidence: number;
  /** `OWNER_INBOX_RETIRE=0`: a card whose run ended, or whose question was settled, stays open. */
  inboxRetire: boolean;
  /** How far back the first scan of a Space's chats looks for waiting cards. */
  inboxBackfillDays: number;
  /** `PUSH_POLICY=0`: every completed run pushes, as before. */
  pushPolicy: boolean;
  /** `PUSH_DIGEST_TIMES`: local times of the digest, e.g. "09:00,18:00"; empty = no digest. */
  digestTimes: string[];
  /** `MEMORY_CHECK_MODE`: inbox (one batched item a day), chat (a line per run, as before), off. */
  memoryCheckMode: "inbox" | "chat" | "off";
  /** `STANDING_CURATOR_JUDGE=0`: the review of standing orders uses no model. */
  standingCuratorJudge: boolean;
  /**
   * Fork (FORK.md 1.54): `OWNER_INBOX_RECHECK=0`: open items are never read again against what
   * happened after them (no sweep, no re-asking of questions filed on a judge timeout).
   * Optional so older literals keep compiling; absent = on.
   */
  inboxRecheck?: boolean | undefined;
  /** `OWNER_INBOX_RECHECK_AFTER_MS`: an open item is read again this long after it was filed. */
  inboxRecheckAfterMs?: number | undefined;
  /** `OWNER_INBOX_RECHECK_BATCH`: items the worker's sweep reads per pass. */
  inboxRecheckBatch?: number | undefined;
  /** `OWNER_INBOX_RECHECK_MAX`: readings one item gets in all (then it simply waits for him). */
  inboxRecheckMax?: number | undefined;
  /** `OWNER_INBOX_REASK_TIMEOUTS=0`: a question filed on a judge timeout is not put to it again. */
  inboxReaskTimeouts?: boolean | undefined;
  /**
   * Fork (FORK.md 1.62): `RULE_SCOPE=0`: every rule he gives an agent is Space-wide again (as
   * before 1.62). On: a judge reads his words for whom it is (this agent / named agents / all).
   * Optional so older literals keep compiling; absent = on.
   */
  ruleScope?: boolean | undefined;
  /** `RULE_SCOPE_MIN_CONFIDENCE`: the bar for widening past this agent (default 0.8). */
  ruleScopeMinConfidence?: number | undefined;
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

export const DEFAULT_DIGEST_TIMES = ["09:00", "18:00"];

/** "09:00,18:30" -> ["09:00","18:30"]; "0" / "off" -> []; anything unreadable -> the default. */
export function parseDigestTimes(setting: string | undefined): string[] {
  const raw = setting?.trim();
  if (!raw) return DEFAULT_DIGEST_TIMES;
  if (/^(0|off|false|no|none)$/i.test(raw)) return [];
  const times = raw
    .split(/[,\s]+/)
    .map((part) => /^(\d{1,2}):(\d{2})$/.exec(part))
    .flatMap((match) => {
      if (!match) return [];
      const hour = Number(match[1]);
      const minute = Number(match[2]);
      return hour < 24 && minute < 60
        ? [`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`]
        : [];
    });
  return times.length ? [...new Set(times)].sort().slice(0, 6) : DEFAULT_DIGEST_TIMES;
}

export function decisionsConfig(
  env: Record<string, string | undefined> = process.env,
): DecisionsConfig {
  const memoryMode = env.MEMORY_CHECK_MODE?.trim().toLowerCase();
  return {
    policy: on(env.DECISION_POLICY),
    judge: on(env.DECISION_JUDGE),
    judgeTimeoutMs: judgeBudgetMs("blocking", env.DECISION_JUDGE_TIMEOUT_MS, env, {
      min: 1_000,
      max: 30_000,
    }),
    judgeHedgeMs: intEnv(env.DECISION_JUDGE_HEDGE_MS, JUDGE_BLOCKING_HEDGE_DEFAULT_MS, 0, 30_000),
    judgeModel: text(env.DECISION_JUDGE_MODEL),
    judgeUrl: text(env.DECISION_JUDGE_URL),
    judgeApiKey: text(env.DECISION_JUDGE_API_KEY),
    minConfidence: numberEnv(env.DECISION_MIN_CONFIDENCE, 0.6, 0, 1),
    askBelowConfidence: numberEnv(env.DECISION_ASK_BELOW_CONFIDENCE, 0.4, 0, 1),
    maxAutoPerHour: intEnv(env.DECISION_MAX_AUTO_PER_HOUR, 8, 0, 100),
    finalReply: on(env.DECISION_FINAL_REPLY),
    replyJudge: on(env.REPLY_JUDGE),
    // Nobody waits for the reading of a reply (the finish notice waits REPLY_JUDGE_PUSH_WAIT_MS at
    // most): the "background" class.
    replyJudgeTimeoutMs: judgeBudgetMs("background", env.REPLY_JUDGE_TIMEOUT_MS, env, {
      min: 1_000,
      max: 60_000,
    }),
    replyJudgePushWaitMs: intEnv(env.REPLY_JUDGE_PUSH_WAIT_MS, 6_000, 0, 60_000),
    replyJudgeMinConfidence: numberEnv(env.REPLY_JUDGE_MIN_CONFIDENCE, 0.5, 0, 1),
    inbox: on(env.OWNER_INBOX),
    inboxDedupe: on(env.OWNER_INBOX_DEDUPE),
    inboxDedupeMinSimilarity: numberEnv(env.OWNER_INBOX_DEDUPE_MIN_SIMILARITY, 0.7, 0, 1),
    inboxDedupeMinConfidence: numberEnv(env.OWNER_INBOX_DEDUPE_MIN_CONFIDENCE, 0.75, 0, 1),
    inboxRetire: on(env.OWNER_INBOX_RETIRE),
    inboxBackfillDays: intEnv(env.OWNER_INBOX_BACKFILL_DAYS, 14, 0, 90),
    pushPolicy: on(env.PUSH_POLICY),
    digestTimes: parseDigestTimes(env.PUSH_DIGEST_TIMES),
    memoryCheckMode: memoryMode === "chat" || memoryMode === "off" ? memoryMode : "inbox",
    standingCuratorJudge: on(env.STANDING_CURATOR_JUDGE),
    inboxRecheck: on(env.OWNER_INBOX_RECHECK),
    inboxRecheckAfterMs: intEnv(
      env.OWNER_INBOX_RECHECK_AFTER_MS,
      7_200_000,
      60_000,
      30 * 86_400_000,
    ),
    inboxRecheckBatch: intEnv(env.OWNER_INBOX_RECHECK_BATCH, 3, 1, 50),
    inboxRecheckMax: intEnv(env.OWNER_INBOX_RECHECK_MAX, 4, 1, 50),
    inboxReaskTimeouts: on(env.OWNER_INBOX_REASK_TIMEOUTS),
    ruleScope: on(env.RULE_SCOPE),
    ruleScopeMinConfidence: numberEnv(env.RULE_SCOPE_MIN_CONFIDENCE, 0.8, 0, 1),
  };
}
