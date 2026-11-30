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
  BriefWordsAnswer,
  BriefWordsCard,
  DecisionJudgeAnswer,
  DecisionJudgeFailure,
  DecisionPolicy,
  PendingDecision,
  ReplyJudgeAnswer,
  ReplyJudgeFailure,
  ReplyJudgeInput,
} from "@rakazo/core";
import {
  BRIEF_WORDS_JUDGE_INSTRUCTIONS,
  briefWordsJudgeInput,
  DECISION_JUDGE_BRIEF,
  DECISION_JUDGE_INSTRUCTIONS,
  decisionJudgeInput,
  INBOX_SAME_QUESTION_INSTRUCTIONS,
  INBOX_SETTLED_INSTRUCTIONS,
  judgeBudgetMs,
  parseBriefWordsAnswer,
  parseDecisionJudgeAnswer,
  parseReplyJudgeAnswer,
  parseSameQuestionAnswer,
  REPLY_JUDGE_INSTRUCTIONS,
  replyJudgeInput,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { judgeModelOf } from "../judges/request-options.js";
import type { JudgePriority } from "../judges/scheduler.js";
import { judgeQueueWaitMs, RUN_WAITS_QUEUE_WAIT_MS, scheduleJudge } from "../judges/scheduler.js";
import type { RuleScopeAnswer, RuleScopeInput } from "../memory/rule-scope.js";
import {
  parseRuleScopeAnswer,
  RULE_SCOPE_INSTRUCTIONS,
  ruleScopeInput,
} from "../memory/rule-scope.js";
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
  /**
   * Fork (FORK.md 1.54): the scheduler class of the decision judge for a caller nobody waits on
   * (the inbox re-check asks it again as p2). Default: p0, a run waits.
   */
  priority?: JudgePriority | undefined;
}

type Failure = "off" | "timeout" | "error" | "invalid";

/** The longest the decision judge waits for a slot of the judge scheduler (FORK.md 1.52). */
export const DECISION_JUDGE_QUEUE_WAIT_MS = RUN_WAITS_QUEUE_WAIT_MS;

/** The judges' endpoint: their own when set, else the memory ledger's. Undefined = no model. */
export function decisionJudgeEndpoint(
  config: Pick<DecisionsConfig, "judgeModel" | "judgeUrl" | "judgeApiKey">,
  env: Record<string, string | undefined> = process.env,
): ModelEndpoint | undefined {
  const ledger = envModelEndpoint(ledgerConfig(env).model);
  const baseUrl = config.judgeUrl ?? ledger?.baseUrl;
  if (!baseUrl) return undefined;
  const apiKey = config.judgeApiKey ?? (config.judgeUrl ? undefined : ledger?.apiKey);
  // Fork (FORK.md 1.53): JUDGE_MODEL, when set, is every judge's model unless it names its own.
  const model = judgeModelOf(config.judgeModel, ledger?.model, env);
  if (!model) return undefined;
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

/**
 * One bounded judge reading: the parsed answer, or why there is none.
 *
 * Integration 1129: a reading is at most TWO calls inside its one time limit (judge-budget.ts).
 * A call that fails or answers something unreadable is asked once more at once; a call still
 * unanswered after `hedgeMs` gets the second call beside it (0 = never) and the first readable
 * answer wins. Only when both are spent, or the limit passes, does the caller's safe default rule.
 */
async function ask<T extends object>(input: {
  event: string;
  /** The scheduler's name and class of this judge (FORK.md 1.52). */
  name: string;
  priority: JudgePriority;
  /** The longest this judge waits for a slot, when shorter than its class's wait. */
  queueWaitMs?: number | undefined;
  enabled: boolean;
  instructions: string;
  content: string;
  timeoutMs: number;
  hedgeMs?: number | undefined;
  maxTokens: number;
  parse: (content: unknown) => T | undefined;
  /** What to log of a verdict (labels and numbers only). */
  describe: (answer: T) => Record<string, unknown>;
  options: DecisionJudgeOptions;
  config: DecisionsConfig;
}): Promise<{ answer: T | Failure; ms: number; model?: string; calls: number }> {
  const started = Date.now();
  const env = input.options.env ?? process.env;
  const endpoint = input.enabled ? decisionJudgeEndpoint(input.config, env) : undefined;
  let calls = 0;
  const done = (answer: T | Failure) => {
    const ms = Date.now() - started;
    // "off" with no endpoint is every test and every install without a model: not worth a line.
    if (answer !== "off")
      getLogger().info(input.event, {
        "judge.verdict": typeof answer === "string" ? answer : "ok",
        "judge.ms": ms,
        "judge.calls": calls,
        "judge.model": endpoint?.model,
        "judge.input_bytes": Buffer.byteLength(input.content),
        ...(typeof answer === "string" ? {} : input.describe(answer)),
      });
    return { answer, ms, calls, ...(endpoint ? { model: endpoint.model } : {}) };
  };
  if (!endpoint) return done("off");
  // Fork (FORK.md 1.52): through the process's judge scheduler. The time limit below starts when
  // the call starts; a call that gets no slot within its class's wait ends as a timeout, which is
  // every caller's safe default.
  const answer = await scheduleJudge<T | Failure>(
    {
      name: input.name,
      priority: input.priority,
      queueWaitMs:
        input.queueWaitMs === undefined
          ? undefined
          : input.priority === "p2"
            ? Math.min(input.queueWaitMs, judgeQueueWaitMs(input.priority, env))
            : input.queueWaitMs,
      signal: input.options.signal,
      env: input.options.env,
    },
    async (slot) => {
      const runStarted = Date.now();
      const deadline = AbortSignal.timeout(input.timeoutMs);
      // Ends the call that lost (the other of a hedged pair): it must not go on loading the
      // endpoint, nor hold its slot, after the reading has its answer.
      const settledAbort = new AbortController();
      const signal = AbortSignal.any([
        ...(input.options.signal ? [input.options.signal] : []),
        deadline,
        settledAbort.signal,
      ]);
      const MAX_CALLS = 2;
      const attempt = (again: boolean): Promise<T | "error" | "invalid"> =>
        chatWithBudget({
          fetchImpl: input.options.fetchImpl ?? (fetch as unknown as FetchLike),
          url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
          endpoint,
          judge: true,
          messages: [
            { role: "system", content: input.instructions },
            // One trailing newline, so a gateway does not fold the second call into the first.
            { role: "user", content: again ? `${input.content}\n` : input.content },
          ],
          maxTokens: input.maxTokens,
          timeoutMs: input.timeoutMs,
          budgetMs: Math.max(1, input.timeoutMs - (Date.now() - runStarted)),
          retries: 0,
          signal,
          retryEvent: `${input.event}_retry`,
        })
          .then((got): T | "error" | "invalid" =>
            got.ok ? (input.parse(got.content) ?? "invalid") : "error",
          )
          .catch((): "error" => "error");
      const hedgeMs = input.hedgeMs ?? 0;
      return new Promise<T | Failure>((resolve) => {
        let pending = 0;
        let settled = false;
        let hedge: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: T | Failure) => {
          if (settled) return;
          settled = true;
          clearTimeout(hedge);
          resolve(value);
          settledAbort.abort();
        };
        const launch = (release?: () => void) => {
          calls += 1;
          pending += 1;
          void attempt(calls > 1).then((value) => {
            pending -= 1;
            release?.();
            if (typeof value !== "string") return finish(value);
            if (settled) return;
            if (calls < MAX_CALLS && !signal.aborted) launch();
            else if (pending === 0) finish(value);
          });
        };
        // The deadline also ends a call that ignores its own signal.
        const cut = () => {
          if (!settledAbort.signal.aborted) finish(deadline.aborted ? "timeout" : "error");
        };
        if (signal.aborted) return cut();
        signal.addEventListener("abort", cut, { once: true });
        launch();
        if (hedgeMs > 0 && hedgeMs < input.timeoutMs)
          hedge = setTimeout(() => {
            if (settled || calls >= MAX_CALLS) return;
            // A second call beside a running one needs a second slot, and gets it only when one is
            // free with nobody waiting (1.52); without it the first call keeps the whole limit.
            const release = slot.tryHedge();
            if (release) launch(release);
          }, hedgeMs);
      });
    },
    (why) => (why === "aborted" ? "error" : "timeout"),
  );
  return done(answer);
}

export async function judgePendingDecision(
  pending: PendingDecision,
  policy: DecisionPolicy,
  options: DecisionJudgeOptions = {},
): Promise<{
  answer: DecisionJudgeAnswer | DecisionJudgeFailure;
  ms: number;
  model?: string;
  calls: number;
}> {
  const config = options.config ?? decisionsConfig(options.env);
  const judged = await ask({
    event: "decision.judge",
    name: "decision",
    priority: options.priority ?? "p0",
    // What waits is a tool call of the agent, not a person: it may wait longer for a slot than
    // the class does before the owner is asked instead.
    queueWaitMs: DECISION_JUDGE_QUEUE_WAIT_MS,
    enabled: config.policy && config.judge,
    instructions: `${DECISION_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`,
    content: decisionJudgeInput(pending, policy),
    timeoutMs: config.judgeTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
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
  // No verdict after the second call: the owner is asked (resolveDecision). Said once, with the
  // class of the failure and no content, so a judge that stops answering shows in the log.
  if (typeof judged.answer === "string" && judged.answer !== "off")
    getLogger().warn("decision.judge_fallback", {
      "decision.reason": judged.answer,
      "decision.source": pending.source,
      "decision.calls": judged.calls,
      "decision.judge_ms": judged.ms,
      "decision.fallback": "ask_owner",
      "judge.model": judged.model,
    });
  return judged;
}

export async function judgeFinalReply(
  input: ReplyJudgeInput,
  options: DecisionJudgeOptions = {},
): Promise<{ answer: ReplyJudgeAnswer | ReplyJudgeFailure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  const known = (input.openItems ?? []).map((item) => item.id);
  return ask({
    event: "reply.judge",
    name: "reply",
    priority: "p1",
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

type SameAnswer = Array<{ id: string; same: boolean; confidence: number; subject?: string }>;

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
    // Dedupe at intake decides whether a new card appears (p1); what an answer also settles is
    // recording (p2): left open costs him a tap, never a lost question.
    name: event === "inbox.dedupe_judge" ? "inbox_dedupe" : "inbox_settled",
    priority: event === "inbox.dedupe_judge" ? "p1" : "p2",
    // His answer's request waits for the settled reading: a bounded wait, then nothing is retired.
    ...(event === "inbox.dedupe_judge" ? {} : { queueWaitMs: 10_000 }),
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
  fresh: {
    question: string;
    options: readonly string[];
    askedBy?: string | undefined;
    /** Fork (FORK.md 1.58): the asker's work (its tracked item / brief title). */
    work?: string | undefined;
  },
  candidates: ReadonlyArray<{
    id: string;
    question: string;
    options: readonly string[];
    /** Fork (FORK.md 1.54): who asks it (a question about an agent itself is that agent's). */
    askedBy?: string | undefined;
    /** Fork (FORK.md 1.58): the work each asker of it carries (titles, joined). */
    work?: string | undefined;
  }>,
  options: DecisionJudgeOptions = {},
) {
  return judgeSame(
    "inbox.dedupe_judge",
    INBOX_SAME_QUESTION_INSTRUCTIONS,
    {
      new: {
        question: fresh.question.slice(0, 500),
        options: fresh.options.slice(0, 6),
        ...(fresh.askedBy ? { asked_by: fresh.askedBy.slice(0, 80) } : {}),
        ...(fresh.work ? { work: fresh.work.slice(0, 200) } : {}),
      },
      open: candidates.map((candidate) => ({
        id: candidate.id,
        question: candidate.question.slice(0, 500),
        options: candidate.options.slice(0, 6),
        ...(candidate.askedBy ? { asked_by: candidate.askedBy.slice(0, 80) } : {}),
        ...(candidate.work ? { work: candidate.work.slice(0, 200) } : {}),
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
    name: "standing_review",
    priority: "p2",
    // Asked for by a person or a tool call that waits: a bounded wait, then no proposals.
    queueWaitMs: 30_000,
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

/**
 * Fork (FORK.md 1.62, live 1130c N1): for whom a rule he just gave one agent holds (this agent,
 * named agents, every agent). A tool call or a run's assembly waits: the blocking class. Every
 * failure is the caller's safe default, this agent only (`decideRuleScope`). `RULE_SCOPE=0`
 * asks no model (and the callers keep the old Space-wide write).
 */
export async function judgeRuleScope(
  input: RuleScopeInput,
  options: DecisionJudgeOptions = {},
): Promise<{ answer: RuleScopeAnswer | Failure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  return ask({
    event: "standing.scope_judge",
    name: "rule_scope",
    priority: "p0",
    queueWaitMs: DECISION_JUDGE_QUEUE_WAIT_MS,
    enabled: config.ruleScope !== false,
    instructions: `${RULE_SCOPE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`,
    content: ruleScopeInput(input),
    timeoutMs: config.judgeTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
    maxTokens: 1_500,
    parse: parseRuleScopeAnswer,
    describe: (answer) => ({
      "standing.scope": answer.scope,
      "standing.scope_agents": answer.agents.length,
      "standing.scope_confidence": answer.confidence,
    }),
    options,
    config,
  });
}

/**
 * Fork (FORK.md 1.65): which action of an open brief card the owner's OWN words choose, if any.
 * Read by the platform (never by the agent) before his message's run starts, or when he types an
 * answer into the card in Waiting on you. He waits for the reply: the interactive class, p1. Every
 * failure is no action (`decideBriefWords`): his words stay a normal message.
 */
export async function judgeBriefWords(
  input: { message: string; cards: readonly BriefWordsCard[]; agentLast?: string | undefined },
  options: DecisionJudgeOptions = {},
): Promise<{ answer: BriefWordsAnswer | Failure; ms: number; model?: string }> {
  const config = options.config ?? decisionsConfig(options.env);
  const env = options.env ?? process.env;
  const timeoutMs = Math.min(
    config.judgeTimeoutMs,
    judgeBudgetMs("interactive", undefined, env, { min: 1_000, max: 30_000 }),
  );
  return ask({
    event: "brief.words_judge",
    name: "brief_words",
    priority: "p1",
    queueWaitMs: 10_000,
    enabled: config.judge && input.cards.length > 0 && input.message.trim().length > 0,
    instructions: `${BRIEF_WORDS_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`,
    content: briefWordsJudgeInput(input),
    timeoutMs,
    hedgeMs: Math.min(config.judgeHedgeMs, Math.floor(timeoutMs / 2)),
    maxTokens: 1_200,
    parse: parseBriefWordsAnswer,
    describe: (answer) => ({
      "brief.words_action": answer.action,
      "brief.words_confidence": answer.confidence,
      "brief.cards": input.cards.length,
    }),
    options,
    config,
  });
}
