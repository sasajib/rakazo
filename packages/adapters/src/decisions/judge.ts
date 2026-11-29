/**
 * Fork (FORK.md 1.46): the model calls of decision rights and the owner's inbox.
 *
 * Four small readings, each one bounded call to the judges' endpoint (its own when
 * `DECISION_JUDGE_URL` is set, else the memory ledger's, as the routing and open-work judges):
 *   - judgePendingDecision: what a pending decision is about (class, facts, the co-worker's choice);
 *   - judgeFinalReply:      what a finished reply is (asks / offers / result / ack);
 *   - judgeSameQuestion:    which open inbox items one answer would settle together with a new one;
 *   - judgeSettledByAnswer: which open items an answer just given also settles.
 * None throws and none takes longer than its timeout. A missing endpoint, an error, an unreadable
 * answer or the timeout is reported as such, and every caller's default for it is the one that
 * decides nothing for the owner, merges nothing and retires nothing. Each call logs its verdict
 * and its time, never the text.
 */
import type {
  DecisionJudgeAnswer,
  DecisionJudgeFailure,
  DecisionPolicy,
  PendingDecision,
  ReplyJudgeAnswer,
  ReplyJudgeFailure,
  ReplyJudgeInput,
} from "@rakazo/core";
import {
  DECISION_JUDGE_BRIEF,
  DECISION_JUDGE_INSTRUCTIONS,
  decisionJudgeInput,
  INBOX_SAME_QUESTION_INSTRUCTIONS,
  INBOX_SETTLED_INSTRUCTIONS,
  parseDecisionJudgeAnswer,
  parseReplyJudgeAnswer,
  parseSameQuestionAnswer,
  REPLY_JUDGE_INSTRUCTIONS,
  replyJudgeInput,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { StandingEntry } from "../memory/standing-orders.js";
import { ledgerConfig } from "../memory-ledger/config.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import type { ModelEndpoint } from "../memory-ledger/model.js";
import { chatWithBudget, envModelEndpoint } from "../memory-ledger/model.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import type { StandingReview } from "./standing-review.js";
import {
  parseStandingReview,
  STANDING_REVIEW_INSTRUCTIONS,
  shownStandingReview,
  standingReviewInput,
} from "./standing-review.js";

export interface DecisionJudgeOptions {
  fetchImpl?: FetchLike | undefined;
  env?: Record<string, string | undefined> | undefined;
  signal?: AbortSignal | undefined;
  config?: DecisionsConfig | undefined;
}

type Failure = "off" | "timeout" | "error" | "invalid";

/** The judges' endpoint: their own when set, else the memory ledger's. Undefined = no model. */
export function decisionJudgeEndpoint(
  config: Pick<DecisionsConfig, "judgeModel" | "judgeUrl" | "judgeApiKey">,
  env: Record<string, string | undefined> = process.env,
): ModelEndpoint | undefined {
  const ledger = envModelEndpoint(ledgerConfig(env).model);
  const baseUrl = config.judgeUrl ?? ledger?.baseUrl;
  if (!baseUrl) return undefined;
  const apiKey = config.judgeApiKey ?? (config.judgeUrl ? undefined : ledger?.apiKey);
  const model = config.judgeModel ?? ledger?.model;
  if (!model) return undefined;
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

/** One bounded judge call: the parsed answer, or why there is none. */
async function ask<T>(input: {
  event: string;
  enabled: boolean;
  instructions: string;
  content: string;
  timeoutMs: number;
  maxTokens: number;
  parse: (content: unknown) => T | undefined;
  /** What to log of a verdict (labels and numbers only). */
  describe: (answer: T) => Record<string, unknown>;
  options: DecisionJudgeOptions;
  config: DecisionsConfig;
}): Promise<{ answer: T | Failure; ms: number; model?: string }> {
  const started = Date.now();
  const env = input.options.env ?? process.env;
  const endpoint = input.enabled ? decisionJudgeEndpoint(input.config, env) : undefined;
  const done = (answer: T | Failure) => {
    const ms = Date.now() - started;
    // "off" with no endpoint is every test and every install without a model: not worth a line.
    if (answer !== "off")
      getLogger().info(input.event, {
        "judge.verdict": typeof answer === "string" ? answer : "ok",
        "judge.ms": ms,
        "judge.model": endpoint?.model,
        "judge.input_bytes": Buffer.byteLength(input.content),
        ...(typeof answer === "string" ? {} : input.describe(answer)),
      });
    return { answer, ms, ...(endpoint ? { model: endpoint.model } : {}) };
  };
  if (!endpoint) return done("off");
  const deadline = AbortSignal.timeout(input.timeoutMs);
  const signal = input.options.signal
    ? AbortSignal.any([input.options.signal, deadline])
    : deadline;
  try {
    const call = chatWithBudget({
      fetchImpl: input.options.fetchImpl ?? (fetch as unknown as FetchLike),
      url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      endpoint,
      messages: [
        { role: "system", content: input.instructions },
        { role: "user", content: input.content },
      ],
      maxTokens: input.maxTokens,
      timeoutMs: input.timeoutMs,
      budgetMs: input.timeoutMs,
      retries: 0,
      signal,
      retryEvent: `${input.event}_retry`,
    });
    // The deadline also ends a call that ignores its own signal.
    const timedOut = new Promise<"timeout">((resolve) => {
      if (signal.aborted) resolve("timeout");
      signal.addEventListener("abort", () => resolve("timeout"), { once: true });
    });
    const got = await Promise.race([call, timedOut]);
    if (got === "timeout") return done(deadline.aborted ? "timeout" : "error");
    if (!got.ok) return done("error");
    return done(input.parse(got.content) ?? "invalid");
  } catch {
    return done(deadline.aborted ? "timeout" : "error");
  }
}

export async function judgePendingDecision(
  pending: PendingDecision,
  policy: DecisionPolicy,
  options: DecisionJudgeOptions = {},
): Promise<{ answer: DecisionJudgeAnswer | DecisionJudgeFailure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  return ask({
    event: "decision.judge",
    enabled: config.policy && config.judge,
    instructions: `${DECISION_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`,
    content: decisionJudgeInput(pending, policy),
    timeoutMs: config.judgeTimeoutMs,
    maxTokens: 2_000,
    parse: parseDecisionJudgeAnswer,
    describe: (answer) => ({
      "decision.class": answer.class,
      "decision.confidence": answer.confidence,
      "decision.flags": Object.entries(answer.flags)
        .filter(([, set]) => set)
        .map(([name]) => name)
        .join(","),
      "decision.covered": Boolean(answer.coveredBy),
    }),
    options,
    config,
  });
}

export async function judgeFinalReply(
  input: ReplyJudgeInput,
  options: DecisionJudgeOptions = {},
): Promise<{ answer: ReplyJudgeAnswer | ReplyJudgeFailure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  const known = (input.openItems ?? []).map((item) => item.id);
  return ask({
    event: "reply.judge",
    enabled: config.replyJudge,
    instructions: `${REPLY_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`,
    content: replyJudgeInput(input),
    timeoutMs: config.replyJudgeTimeoutMs,
    maxTokens: 2_000,
    parse: (content) => parseReplyJudgeAnswer(content, known),
    describe: (answer) => ({
      "reply.kind": answer.kind,
      "reply.carries_result": answer.carriesResult,
      "reply.closes_work": answer.closesWork,
      "reply.settled": answer.settled.length,
      "reply.confidence": answer.confidence,
    }),
    options,
    config,
  });
}

type SameAnswer = Array<{ id: string; same: boolean; confidence: number }>;

async function judgeSame(
  event: string,
  instructions: string,
  content: Record<string, unknown>,
  candidates: ReadonlyArray<{ id: string }>,
  options: DecisionJudgeOptions,
): Promise<{ answer: SameAnswer | Failure; ms: number }> {
  const config = options.config ?? decisionsConfig(options.env);
  const known = candidates.map((candidate) => candidate.id);
  return ask<SameAnswer>({
    event,
    enabled: config.inbox && config.inboxDedupe && known.length > 0,
    instructions: `${instructions}${DECISION_JUDGE_BRIEF}`,
    content: JSON.stringify(content),
    timeoutMs: config.judgeTimeoutMs,
    maxTokens: 1_500,
    parse: (raw) => parseSameQuestionAnswer(raw, known),
    describe: (answer) => ({
      "inbox.candidates": known.length,
      "inbox.same": answer.filter((entry) => entry.same).length,
    }),
    options,
    config,
  });
}

/** Which of the open items one answer would settle together with a new question. */
export function judgeSameQuestion(
  fresh: { question: string; options: readonly string[] },
  candidates: ReadonlyArray<{ id: string; question: string; options: readonly string[] }>,
  options: DecisionJudgeOptions = {},
) {
  return judgeSame(
    "inbox.dedupe_judge",
    INBOX_SAME_QUESTION_INSTRUCTIONS,
    {
      new: { question: fresh.question.slice(0, 500), options: fresh.options.slice(0, 6) },
      open: candidates.map((candidate) => ({
        id: candidate.id,
        question: candidate.question.slice(0, 500),
        options: candidate.options.slice(0, 6),
      })),
    },
    candidates,
    options,
  );
}

/** Which open items the answer to another question also settles. */
export function judgeSettledByAnswer(
  answered: { question: string; answer: string },
  candidates: ReadonlyArray<{ id: string; question: string; options: readonly string[] }>,
  options: DecisionJudgeOptions = {},
) {
  return judgeSame(
    "inbox.settled_judge",
    INBOX_SETTLED_INSTRUCTIONS,
    {
      answered: {
        question: answered.question.slice(0, 500),
        answer: answered.answer.slice(0, 400),
      },
      waiting: candidates.map((candidate) => ({
        id: candidate.id,
        question: candidate.question.slice(0, 500),
        options: candidate.options.slice(0, 6),
      })),
    },
    candidates,
    options,
  );
}

/**
 * Fork (FORK.md 1.46, D5): the meaning-reading review of the standing orders. Proposals only;
 * a failure is no proposals. `STANDING_CURATOR_JUDGE=0` asks no model.
 */
export async function judgeStandingReview(
  entries: readonly StandingEntry[],
  today: string,
  options: DecisionJudgeOptions = {},
): Promise<{ answer: StandingReview | Failure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  const keys = entries.map((entry) => entry.key);
  return ask({
    event: "standing.review_judge",
    enabled: config.standingCuratorJudge && entries.length > 0,
    instructions: STANDING_REVIEW_INSTRUCTIONS,
    content: standingReviewInput(entries, today),
    // A whole list is read at once, by a person who asked for it: twice the ask seam's time.
    timeoutMs: Math.min(60_000, config.judgeTimeoutMs * 2),
    maxTokens: 3_000,
    parse: (content) => {
      const parsed = parseStandingReview(content, keys);
      return parsed ? shownStandingReview(parsed) : undefined;
    },
    describe: (answer) => ({
      "standing.entries": entries.length,
      "standing.retire_proposals": answer.retire.length,
      "standing.asking_rules": answer.retire.filter((entry) => entry.why === "asking_rule").length,
      "standing.one_rule": Boolean(answer.decisionRightsRule),
    }),
    options,
    config,
  });
}
