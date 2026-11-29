/**
 * Fork (FORK.md 1.33, A3/A4): continue a run's open work, and tell the owner when it stalls.
 *
 * Runs after a run completed. The rule itself is core's `decideOpenWork`; this file gathers the
 * facts (the agent's open items for this chat, its last words, everything that would wake it
 * anyway), starts the continuation run, and posts the one stalled notice.
 */

import type { MessageBlock } from "@rakazo/contracts";
import type {
  OpenWorkDecision,
  OpenWorkItem,
  OpenWorkWakers,
  WorkEndingAnswer,
  WorkJudgeFailure,
} from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  continuationPrompt,
  decideOpenWork,
  declaresFurtherWork,
  displayName,
  escapePromptData,
  isNeedsPersonBlock,
  isOpenNeedsPersonBlock,
  needsContinuation,
  ONCE_ROUTINE_CRON,
  OPEN_WORK_JUDGE_INSTRUCTIONS,
  OPEN_WORK_NONCE_PREFIX,
  openWorkContinuationPrompt,
  PAUSED_FOR_PERSON_EVENT_TYPES,
  pendingWakers,
  promisedWork,
  RESULT_REPORT_TRIGGERS,
  ROUTED_ITEM_JUDGE_INSTRUCTIONS,
  ROUTED_ITEM_NOTE_TAG,
  replyClosing,
  replyIsTheWork,
  routedItemOf,
  runIsFollowedForOpenWork,
  stalledNotice,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import { settleBriefGateAtTurnEnd } from "../../briefs/briefs.js";
import { asJudgeEndpoint } from "../../judges/request-options.js";
import { judgeQueueWaitMs, scheduleJudge } from "../../judges/scheduler.js";
import { ledgerConfig } from "../../memory-ledger/config.js";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import { chatWithBudget, envModelEndpoint } from "../../memory-ledger/model.js";
import { parseModelJson } from "../../models/model-json.js";
import type { ContinuityConfig } from "../../tasks/continuity-config.js";
import { continuityConfig } from "../../tasks/continuity-config.js";
import type { WorkLedgerConfig } from "../../work-ledger/config.js";
import { workLedgerConfig } from "../../work-ledger/config.js";
import { judgeItemEnding, messageText, noteRunEnded } from "../../work-ledger/ledger.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { notifyRun } from "../lifecycle/run-notifications.js";
import { delegationOriginId } from "../lifecycle/run-origin.js";
import { routingConfig } from "../routing/routing-config.js";
import { wakeRun } from "../wakeups/wake-run.js";
import { noteAutoContinuation } from "./run-audit.js";

type Deps = Pick<ExecutorDeps, "prisma" | "jobs" | "events" | "notifications">;

/** A result that ended this long ago and was not handed back is not coming by itself. */
const HAND_BACK_WINDOW_MS = 30 * 60_000;
/** With no message of a person in the chat, a card older than this belongs to other work. */
const CARD_WINDOW_MS = 24 * 60 * 60_000;

/** The finished run, as the rule needs it. */
export interface EndedRun {
  id: string;
  spaceId: string;
  botId: string;
  threadId: string;
  userId: string;
  trigger: string;
  clientNonce?: string | null;
  delegatedFromRunId?: string | null;
  sourceMessageId?: string | null;
  routineId?: string | null;
  startedAt?: Date | null;
  createdAt: Date;
}

const TERMINAL = ["completed", "failed", "cancelled"];

/** Everything that would bring the agent back to this chat without the platform's help. */
export async function loadOpenWorkWakers(
  prisma: PrismaClient,
  run: Pick<EndedRun, "id" | "spaceId" | "botId" | "threadId">,
  /** When the task began: the person's last own message in this chat. */
  taskStart: Date | null,
  now: Date = new Date(),
): Promise<OpenWorkWakers> {
  const recently = new Date(now.getTime() - HAND_BACK_WINDOW_MS);
  const [helpers, queuedHelpers, runs, jobs, schedules, cardRows, requests] = await Promise.all([
    prisma.run.count({
      where: {
        botId: run.botId,
        trigger: BACKGROUND_HELPER_TRIGGER,
        sourceMessage: { threadId: run.threadId },
        OR: [
          { status: { in: [...ACTIVE_RUN_STATUSES] } },
          // Ended, and its result is still to be handed back (the reconciler does it).
          { status: { in: TERMINAL }, botOutcomeReturnedAt: null, completedAt: { gte: recently } },
        ],
      },
    }),
    prisma.queuedHelper.count({
      where: { botId: run.botId, threadId: run.threadId, status: "queued" },
    }),
    prisma.run.count({
      where: {
        botId: run.botId,
        threadId: run.threadId,
        id: { not: run.id },
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    }),
    prisma.shellJob.count({
      where: {
        botId: run.botId,
        threadId: run.threadId,
        OR: [{ status: "running" }, { returnedAt: null, finishedAt: { gte: recently } }],
      },
    }),
    // A one-time schedule the agent set for itself (its own follow-up) that is still due.
    prisma.routine.count({
      where: {
        botId: run.botId,
        active: true,
        nextRunAt: { not: null },
        crons: { has: ONCE_ROUTINE_CRON },
        OR: [{ threadId: run.threadId }, { threadId: null }],
      },
    }),
    // Cards of this task only: one left unanswered by older work must not hold this work up.
    prisma.message.findMany({
      where: {
        threadId: run.threadId,
        botId: run.botId,
        role: "bot",
        createdAt: { gte: taskStart ?? new Date(now.getTime() - CARD_WINDOW_MS) },
      },
      orderBy: { seq: "desc" },
      take: 60,
      select: { id: true, blocks: true },
    }),
    openRequestsOf(prisma, run, recently),
  ]);
  const cards = cardRows.filter((row) =>
    storedMessageBlocks(row).some(
      (block: MessageBlock) => isNeedsPersonBlock(block) && isOpenNeedsPersonBlock(block),
    ),
  ).length;
  return { helpers, queuedHelpers, runs, jobs, schedules, cards, requests };
}

/** Requests this agent sent to other agents whose outcome has not come back to it yet. */
async function openRequestsOf(
  prisma: PrismaClient,
  run: Pick<EndedRun, "spaceId" | "botId">,
  recently: Date,
): Promise<number> {
  const rows = await prisma.run.findMany({
    where: {
      spaceId: run.spaceId,
      trigger: "bot_message",
      botId: { not: run.botId },
      botOutcomeReturnedAt: null,
      OR: [
        { status: { in: [...ACTIVE_RUN_STATUSES] } },
        { status: { in: ["completed", "failed"] }, completedAt: { gte: recently } },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 40,
    select: { sourceMessage: { select: { id: true, blocks: true } } },
  });
  return rows.filter(
    (row) =>
      row.sourceMessage &&
      (storedMessageBlocks(row.sourceMessage) as Array<Record<string, unknown>>).some(
        (block) => block.kind === "bot_message_received" && block.fromBotId === run.botId,
      ),
  ).length;
}

const JudgeAnswer = z.object({ more_work: z.boolean() });

/**
 * Settle an unclear closing with the small model the memory ledger uses. Any failure, a missing
 * endpoint or the timeout answers "none": an unclear promise never starts a run by itself.
 */
export async function judgeOpenWorkPromise(
  reply: string,
  config: Pick<ContinuityConfig, "judge" | "judgeTimeoutMs">,
  options: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {},
): Promise<"promise" | "none"> {
  if (!config.judge) return "none";
  const model = ledgerConfig(options.env ?? process.env).model;
  // Fork (FORK.md 1.53): with the judges' model when JUDGE_MODEL is set.
  const endpoint = asJudgeEndpoint(envModelEndpoint(model), options.env ?? process.env);
  if (!endpoint) return "none";
  // Fork (FORK.md 1.52): a finished run waits for this verdict: p1 of the judge scheduler.
  return scheduleJudge<"promise" | "none">(
    { name: "open_work", priority: "p1", env: options.env },
    async () => {
      try {
        const answer = await chatWithBudget({
          fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
          url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
          endpoint,
          judge: true,
          messages: [
            { role: "system", content: OPEN_WORK_JUDGE_INSTRUCTIONS },
            {
              role: "user",
              content: JSON.stringify({
                closing_lines: replyClosing(reply),
                whole_message_chars: reply.trim().length,
              }),
            },
          ],
          maxTokens: 4_000,
          timeoutMs: config.judgeTimeoutMs,
          budgetMs: config.judgeTimeoutMs,
          retries: 0,
          retryEvent: "run.open_work_judge_retry",
        });
        if (!answer.ok || typeof answer.content !== "string") return "none";
        return parseModelJson(answer.content, JudgeAnswer)?.more_work === true ? "promise" : "none";
      } catch (error) {
        getLogger().info("run.open_work_judge_unavailable", { error: String(error) });
        return "none";
      }
    },
    () => "none",
  );
}

/** How long past its own timeout the judge may run before the run is finished without it. */
export const OPEN_WORK_JUDGE_GRACE_MS = 1_000;

/**
 * Fork (live test 1129a N3): the judge's answer, how long it took, and how it ended, with a hard
 * wall-clock bound of `timeoutMs` (`OPEN_WORK_JUDGE_TIMEOUT_MS`) + the grace above. The model call
 * has its own timeout; this bound holds whatever the call does (a client that ignores the abort,
 * a body that never ends, an injected judge), so a slow model cannot keep a finished run
 * "running". Late, failed or thrown = "none": an unclear closing is then not a promise.
 */
export async function judgeWithinBound(
  judge: (reply: string) => Promise<"promise" | "none">,
  reply: string,
  timeoutMs: number,
  now: () => number = Date.now,
): Promise<{
  verdict: "promise" | "none";
  ms: number;
  outcome: "answered" | "timeout" | "failed";
}> {
  const started = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs) + OPEN_WORK_JUDGE_GRACE_MS);
  });
  try {
    const answer = await Promise.race([
      // A rejection after the bound has passed is swallowed here too.
      judge(reply).catch(() => "failed" as const),
      late,
    ]);
    const verdict = answer === "promise" ? "promise" : "none";
    return {
      verdict,
      ms: now() - started,
      outcome: answer === "timeout" || answer === "failed" ? answer : "answered",
    };
  } finally {
    clearTimeout(timer);
  }
}

const SettledAnswer = z.object({ settled: z.boolean() });

/**
 * Fork (FORK.md 1.43): did a final reply settle a person's addition the run took but did no step
 * after? The open-work judge's model. Unknown (off, no endpoint, error, timeout) = "unknown": the
 * item then stays open, as before, so an addition is never dropped on a guess.
 */
export async function judgeRoutedItemSettled(
  addition: string,
  reply: string,
  config: Pick<ContinuityConfig, "judge" | "judgeTimeoutMs">,
  options: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {},
): Promise<"settled" | "open" | "unknown"> {
  if (!config.judge) return "unknown";
  const endpoint = asJudgeEndpoint(
    envModelEndpoint(ledgerConfig(options.env ?? process.env).model),
    options.env ?? process.env,
  );
  if (!endpoint) return "unknown";
  // Fork (FORK.md 1.52): recording (the item stays open when unknown): p2.
  return scheduleJudge<"settled" | "open" | "unknown">(
    {
      name: "routed_item_settled",
      priority: "p2",
      env: options.env,
      // The end of a run waits for it: a bounded wait, then the item stays open.
      queueWaitMs: Math.min(20_000, judgeQueueWaitMs("p2", options.env)),
    },
    async () => {
      try {
        const answer = await chatWithBudget({
          fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
          url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
          endpoint,
          judge: true,
          messages: [
            { role: "system", content: ROUTED_ITEM_JUDGE_INSTRUCTIONS },
            {
              role: "user",
              content: JSON.stringify({
                addition: addition.slice(0, 600),
                final_reply: reply.trim().slice(-2_000),
              }),
            },
          ],
          maxTokens: 2_000,
          timeoutMs: config.judgeTimeoutMs,
          budgetMs: config.judgeTimeoutMs,
          retries: 0,
          retryEvent: "run.routed_item_judge_retry",
        });
        if (!answer.ok || typeof answer.content !== "string") return "unknown";
        const parsed = parseModelJson(answer.content, SettledAnswer);
        return parsed ? (parsed.settled ? "settled" : "open") : "unknown";
      } catch (error) {
        getLogger().info("run.routed_item_judge_unavailable", { error: String(error) });
        return "unknown";
      }
    },
    () => "unknown",
  );
}

/**
 * Fork (FORK.md 1.43): close the open items routing made for additions this run took and dealt
 * with. Facts first: the run claimed the item's steering message (its `run.steering.claimed`
 * event), completed, and took at least one step after the claim, and its reply does not promise
 * more work. A run that took the message but did no step after it is put to the judge with its
 * final reply. An item the run never took is left alone (the next run that takes it decides).
 * Returns the ids closed.
 */
export async function closeAddressedRoutedItems(
  prisma: PrismaClient,
  run: Pick<EndedRun, "id" | "spaceId" | "botId" | "threadId">,
  input: {
    replyText: string;
    judge?: (addition: string, reply: string) => Promise<"settled" | "open" | "unknown">;
    /** Fork (1.45): the ending judge's word on one item (test seam). */
    evidenceJudge?: (item: {
      messageId: string;
      title: string;
    }) => Promise<WorkEndingAnswer | WorkJudgeFailure>;
    config?: ContinuityConfig;
    work?: WorkLedgerConfig;
  },
): Promise<string[]> {
  const items = await prisma.scratchpadItem.findMany({
    where: {
      spaceId: run.spaceId,
      botId: run.botId,
      threadId: run.threadId,
      status: "open",
      notes: { contains: ROUTED_ITEM_NOTE_TAG },
    },
    select: { id: true, title: true, notes: true },
  });
  if (!items.length) return [];
  const claims = await prisma.event.findMany({
    where: { runId: run.id, type: "run.steering.claimed" },
    orderBy: { seq: "asc" },
    select: { payload: true, createdAt: true },
  });
  const claimedAt = new Map<string, Date>();
  for (const claim of claims) {
    const ids = (claim.payload as { steeringIds?: unknown } | null)?.steeringIds;
    if (!Array.isArray(ids)) continue;
    for (const id of ids)
      if (typeof id === "string" && !claimedAt.has(id)) claimedAt.set(id, claim.createdAt);
  }
  const promises = declaresFurtherWork(input.replyText) === "promise";
  const config = input.config ?? continuityConfig();
  const work = input.work ?? workLedgerConfig();
  const closed: string[] = [];
  for (const item of items) {
    const routed = routedItemOf(item.notes);
    const at = routed ? claimedAt.get(routed.steeringId) : undefined;
    if (!routed) continue;
    let basis: "steps_after_claim" | "judge" | "evidence" | undefined;
    let stepsAfter = 0;
    if (work.closeJudge) {
      // Fork (FORK.md 1.45, audit H1): closed only on evidence that THIS item was handled. The
      // ending judge reads the item, the run's steps and its final reply; a step taken for other
      // work proves nothing, and no answer leaves the item open (the run is then continued for it).
      const verdict = await (
        input.evidenceJudge ??
        (async (entry) =>
          judgeItemEnding(
            { prisma, config: work },
            run,
            {
              key: entry.messageId,
              title: entry.title,
              request: await messageText(prisma, entry.messageId).catch(() => ""),
            },
            { replyText: input.replyText },
          ))
      )({ messageId: routed.messageId, title: item.title });
      const done =
        typeof verdict !== "string" &&
        (verdict.handled === "done" || verdict.handled === "cancelled") &&
        verdict.confidence >= work.doneMinConfidence;
      if (done) basis = "evidence";
      getLogger().info("run.routed_item_judged", {
        "run.id": run.id,
        "item.id": item.id,
        "routed_item.verdict": typeof verdict === "string" ? verdict : verdict.handled,
        "routed_item.claimed": Boolean(at),
      });
    } else {
      // The earlier rule (WORK_ITEM_CLOSE_JUDGE=0): the run took the message and made any step.
      if (!at) continue;
      stepsAfter = await prisma.event.count({
        where: { runId: run.id, type: "agent.tool.called", createdAt: { gte: at } },
      });
      if (stepsAfter > 0 && !promises) basis = "steps_after_claim";
      else {
        const verdict = await (
          input.judge ?? ((addition, reply) => judgeRoutedItemSettled(addition, reply, config))
        )(item.title, input.replyText);
        if (verdict === "settled") basis = "judge";
        getLogger().info("run.routed_item_judged", {
          "run.id": run.id,
          "item.id": item.id,
          "routed_item.verdict": verdict,
          "routed_item.steps_after": stepsAfter,
        });
      }
    }
    if (!basis) continue;
    const done = await prisma.scratchpadItem.updateMany({
      where: { id: item.id, status: "open" },
      data: {
        status: "done",
        notes: `${item.notes} Closed: the run that took the message completed it (${basis}).`,
      },
    });
    if (done.count === 0) continue;
    closed.push(item.id);
    getLogger().info("run.routed_item_closed", {
      "run.id": run.id,
      "bot.id": run.botId,
      "thread.id": run.threadId,
      "item.id": item.id,
      "routed_item.basis": basis,
      "routed_item.steps_after": stepsAfter,
    });
  }
  return closed;
}

/** The agent's items for this chat, and the stall this chat was last told about. */
async function loadItems(prisma: PrismaClient, run: EndedRun) {
  const since = run.startedAt ?? run.createdAt;
  const [rows, state] = await Promise.all([
    prisma.scratchpadItem.findMany({
      where: { spaceId: run.spaceId, botId: run.botId, threadId: run.threadId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, title: true, notes: true, status: true, updatedAt: true },
    }),
    prisma.openWorkState.findUnique({
      where: { threadId_botId: { threadId: run.threadId, botId: run.botId } },
    }),
  ]);
  const touched = rows.filter((row) => row.updatedAt >= since);
  // After a stall the owner was told about, the same untouched items start nothing again: only
  // the agent moving one of them (any add, change or close since) brings the list back to life.
  const stalledAt = state?.stalledAt ?? null;
  const live = !stalledAt || rows.some((row) => row.updatedAt > stalledAt);
  return {
    open: live ? rows.filter((row) => row.status === "open") : [],
    touchedInRun: touched.length,
    parkedInRun: touched.filter((row) => row.status === "parked"),
    stalledAt,
    live,
  };
}

/** When the task began (the person's last own message here) and the continuations since. */
async function taskSoFar(prisma: PrismaClient, run: EndedRun) {
  const last = await prisma.run.findFirst({
    where: { threadId: run.threadId, trigger: "user" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true },
  });
  const continuations = await prisma.run.count({
    where: {
      threadId: run.threadId,
      botId: run.botId,
      clientNonce: { startsWith: OPEN_WORK_NONCE_PREFIX },
      ...(last ? { createdAt: { gte: last.createdAt } } : {}),
    },
  });
  return { start: last?.createdAt ?? null, continuations };
}

export interface OpenWorkOutcome {
  decision: OpenWorkDecision;
  continuationRunId?: string;
  noticeMessageId?: string;
}

/**
 * Decide and act for one finished run. `replyText` and `toolCallCount` come from the turn; every
 * other fact is read here, after the run was finalized.
 */
export async function followOpenWork(
  deps: Deps,
  input: {
    run: EndedRun;
    botName: string;
    replyText: string;
    toolCallCount: number;
    /**
     * Fork (L5): what the run was asked, in the person's own words (the run's task prompt). With
     * it the older "announced work and used no tool" rule is decided here, with the rest.
     */
    request?: string;
    config?: ContinuityConfig;
    judge?: (reply: string) => Promise<"promise" | "none">;
    /** Fork (1.43): the judge of a routed addition the run took but did no step after. */
    routedItemJudge?: (addition: string, reply: string) => Promise<"settled" | "open" | "unknown">;
    /** Fork (1.45): the ending judge of a routed addition, and the ledger's settings. */
    routedItemEvidenceJudge?: Parameters<typeof closeAddressedRoutedItems>[2]["evidenceJudge"];
    work?: WorkLedgerConfig;
    decide?: typeof decideOpenWork;
  },
): Promise<OpenWorkOutcome> {
  const config = input.config ?? continuityConfig();
  const { run } = input;
  const none = (reason: string): OpenWorkOutcome => ({ decision: { action: "none", reason } });
  if (!config.continueOpenWork) return none("disabled");
  if (!runIsFollowedForOpenWork(run.trigger)) return none("trigger");
  const current = await deps.prisma.run.findUnique({
    where: { id: run.id },
    select: { status: true },
  });
  if (current?.status !== "completed") return none("not_completed");
  // Fork (1.43): an addition the run took and did is closed before the items are counted, so it
  // starts no continuation that would only say "done" again.
  if (routingConfig().routedItemClose)
    await closeAddressedRoutedItems(deps.prisma, run, {
      replyText: input.replyText,
      judge: input.routedItemJudge,
      evidenceJudge: input.routedItemEvidenceJudge,
      work: input.work,
      config,
    }).catch((error) => getLogger().error("routed item close", error));

  const task = await taskSoFar(deps.prisma, run);
  const soFar = task.continuations;
  const [items, wakers] = await Promise.all([
    loadItems(deps.prisma, run),
    loadOpenWorkWakers(deps.prisma, run, task.start),
  ]);
  const isContinuation = (run.clientNonce ?? "").startsWith(OPEN_WORK_NONCE_PREFIX);
  // The model is asked only when its answer could matter: nothing will wake the agent, and no
  // kept item already says work is open.
  let promise: "promise" | "none" = "none";
  if (pendingWakers(wakers).length === 0 && items.open.length === 0) {
    // Fork (live test 1128f R4): a reply relaying results reports finished work; only its last
    // sentence can promise more, and anything less clear goes to the judge.
    const read = declaresFurtherWork(input.replyText, {
      resultReport: RESULT_REPORT_TRIGGERS.has(run.trigger),
    });
    // Asked only to reply, and it replied: wording that might be a promise is not put to the
    // model ("I'll answer with that and nothing more"). A clear promise still counts.
    const replied =
      config.onePath && Boolean(input.replyText.trim()) && replyIsTheWork(input.request);
    if (read === "unclear" && !replied) {
      const judged = await judgeWithinBound(
        input.judge ?? ((reply) => judgeOpenWorkPromise(reply, config)),
        input.replyText,
        // Fork (FORK.md 1.52): the judge's limit starts when its call starts; the wait for a
        // slot of the judge scheduler is bounded apart and is part of this outer bound.
        config.judgeTimeoutMs + (input.judge ? 0 : judgeQueueWaitMs("p1")),
      );
      promise = judged.verdict;
      // The verdict and what it cost, never the reply (a live test times the end of a run by it).
      getLogger().info("run.open_work_judged", {
        "run.id": run.id,
        "run.trigger": run.trigger,
        "bot.id": run.botId,
        "thread.id": run.threadId,
        "open_work.verdict": judged.verdict,
        "open_work.judge_ms": judged.ms,
        "open_work.judge_outcome": judged.outcome,
        "open_work.judge_timeout_ms": config.judgeTimeoutMs,
      });
    } else promise = read === "unclear" ? "none" : read;
  }
  // Fork (L5): the older rule's fact. Read only when it could decide: nothing will wake the
  // agent, and neither an item nor a promise already says work is open.
  const announced =
    config.onePath &&
    input.request !== undefined &&
    pendingWakers(wakers).length === 0 &&
    items.open.length === 0 &&
    promise === "none" &&
    !isContinuation &&
    (await announcedWorkOnly(deps.prisma, {
      runId: run.id,
      trigger: run.trigger,
      request: input.request,
      toolCallCount: input.toolCallCount,
      replyText: input.replyText,
    }));
  const decision = (input.decide ?? decideOpenWork)({
    enabled: true,
    status: "completed",
    trigger: run.trigger,
    replyText: input.replyText,
    toolCallCount: input.toolCallCount,
    openItems: items.open,
    itemsTouchedInRun: items.touchedInRun,
    parkedInRun: items.parkedInRun,
    promise,
    announced,
    isContinuation,
    continuationsSoFar: soFar,
    maxContinuations: config.maxContinuations,
    wakers,
  });
  const promised = promise === "promise" ? promisedWork(input.replyText) : "";
  const log = {
    "run.id": run.id,
    "run.trigger": run.trigger,
    "bot.id": run.botId,
    "thread.id": run.threadId,
    "open_work.items": items.open.length,
    "open_work.promise": promise,
    "open_work.continuations": soFar,
  };

  if (decision.action === "continue") {
    const continuationRunId = await startContinuation(deps, run, {
      basis: decision.basis,
      items: items.open,
      promised,
      request: input.request ?? "",
      attempt: soFar + 1,
      maxContinuations: config.maxContinuations,
    });
    if (!continuationRunId) return none("already_continued");
    noteAutoContinuation(run.id);
    // The older rule's own line, kept for whoever counts it.
    if (decision.basis === "announced")
      getLogger().warn(ANNOUNCED_WORK_LOG, {
        "run.id": run.id,
        "run.continuation": continuationRunId,
      });
    getLogger().info("run.open_work_continued", {
      ...log,
      "open_work.basis": decision.basis,
      "run.continuation": continuationRunId,
    });
    return { decision, continuationRunId };
  }
  if (decision.action === "stalled") {
    getLogger().warn("run.open_work_stalled", {
      ...log,
      "open_work.reason": decision.reason,
      "open_work.open": decision.openCount,
    });
    if (!config.stalledNotice) return { decision };
    const noticeMessageId = await tellOwnerOnce(deps, run, {
      botName: input.botName,
      reason: decision.reason,
      items: decision.reason === "blocked" ? items.parkedInRun : items.open,
      promised,
      knownStallAt: items.live ? null : items.stalledAt,
    });
    return noticeMessageId ? { decision, noticeMessageId } : { decision };
  }
  if (decision.reason !== "no_open_work" && decision.reason !== "trigger")
    getLogger().info("run.open_work_left", { ...log, "open_work.why": decision.reason });
  return { decision };
}

/** The older rule's log line (FORK.md 1.3). */
export const ANNOUNCED_WORK_LOG = "run continued: it announced work and used no tool";

/**
 * Fork (1.3, L5): the older rule's fact: a person's run was asked for work, called no tool, did
 * not stop for the person, and its short reply does not complete the request. The events are read
 * only when the rest already says yes (a pause that was not a tool call counts as acting).
 */
export async function announcedWorkOnly(
  prisma: PrismaClient,
  input: {
    runId: string;
    trigger: string;
    request: string;
    toolCallCount: number;
    replyText: string;
    /** The prompt of a run that is already a continuation. */
    taskPrompt?: string | null;
    replyCompletes?: boolean;
  },
): Promise<boolean> {
  const facts = {
    trigger: input.trigger,
    request: input.request,
    toolCallCount: input.toolCallCount,
    replyText: input.replyText,
    taskPrompt: input.taskPrompt ?? input.request,
    status: "completed",
    replyCompletes: input.replyCompletes,
  };
  if (!needsContinuation(facts)) return false;
  const pausedForPerson =
    (await prisma.event.count({
      where: { runId: input.runId, type: { in: [...PAUSED_FOR_PERSON_EVENT_TYPES] } },
    })) > 0;
  return needsContinuation({ ...facts, pausedForPerson });
}

/**
 * Whether the older rule still decides by itself, before this one: only when one of the two is
 * switched off. Otherwise there is one decision, `decideOpenWork`.
 */
export function olderRuleDecidesAlone(config: ContinuityConfig = continuityConfig()): boolean {
  return !config.onePath || !config.continueOpenWork;
}

/** One continuation per finished run: the nonce makes a second attempt a no-op. */
async function startContinuation(
  deps: Deps,
  run: EndedRun,
  brief: {
    basis: "items" | "promise" | "announced";
    items: readonly OpenWorkItem[];
    promised: string;
    /** What the person asked, for a run that only announced its work. */
    request: string;
    attempt: number;
    maxContinuations: number;
  },
): Promise<string | null> {
  const clientNonce = `${OPEN_WORK_NONCE_PREFIX}${run.id}`;
  // The conversation that authorized the work, so helpers this continuation starts are its too.
  const originRunId = await delegationOriginId(deps.prisma, {
    id: run.id,
    botId: run.botId,
    spaceId: run.spaceId,
    userId: run.userId,
    trigger: run.trigger,
    delegatedFromRunId: run.delegatedFromRunId ?? null,
    sourceMessageId: run.sourceMessageId ?? null,
  });
  const created = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
    if (
      await tx.run.findFirst({ where: { spaceId: run.spaceId, clientNonce }, select: { id: true } })
    )
      return null;
    // A message or a result that arrived meanwhile wakes the agent by itself.
    const waking = await tx.run.count({
      where: {
        botId: run.botId,
        threadId: run.threadId,
        id: { not: run.id },
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    });
    if (waking > 0) return null;
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: run.threadId,
        userId: run.userId,
        prompt:
          brief.basis === "announced"
            ? // The older rule's brief, unchanged: the person's own request, to be done now.
              continuationPrompt(brief.request)
            : openWorkContinuationPrompt({
                ...brief,
                basis: brief.basis,
                escape: escapePromptData,
              }),
        status: "queued",
      },
    });
    const next = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: run.threadId,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: "follow_up",
        clientNonce,
        ...(originRunId ? { delegatedFromRunId: originRunId } : {}),
      },
      select: { id: true },
    });
    await tx.openWorkState.upsert({
      where: { threadId_botId: { threadId: run.threadId, botId: run.botId } },
      create: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: run.threadId,
        continuations: 1,
        lastContinuationRunId: next.id,
      },
      update: {
        continuations: { increment: 1 },
        lastContinuationRunId: next.id,
        // Work is moving again: a later stall is news.
        stalledAt: null,
        stalledReason: null,
        openCount: 0,
      },
    });
    return next.id;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (created) await wakeRun(deps.jobs, created);
  return created;
}

/**
 * The stalled notice, once: a line in the chat and the normal notification. A stall this chat
 * was already told about (same untouched items) is not told again.
 */
async function tellOwnerOnce(
  deps: Deps,
  run: EndedRun,
  input: {
    botName: string;
    reason: "limit" | "no_progress" | "blocked";
    items: ReadonlyArray<OpenWorkItem & { notes?: string }>;
    promised: string;
    knownStallAt: Date | null;
  },
): Promise<string | null> {
  if (input.knownStallAt) return null;
  const notice = stalledNotice({
    botName: displayName(input.botName, "Bot"),
    reason: input.reason,
    items: input.items,
    promised: input.promised,
  });
  const blocks: MessageBlock[] = [{ kind: "meta", text: notice.chat }];
  const posted = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
    const state = await tx.openWorkState.findUnique({
      where: { threadId_botId: { threadId: run.threadId, botId: run.botId } },
      select: { stalledAt: true, stalledRunId: true },
    });
    // Claimed once per finished run, whoever gets here first.
    if (state?.stalledRunId === run.id) return null;
    const message = await createThreadMessageInTransaction(tx, {
      threadId: run.threadId,
      role: "system",
      blocks,
      botId: run.botId,
      markUnread: true,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "system", blocks },
    });
    const stalled = {
      stalledAt: new Date(),
      stalledReason: input.reason,
      stalledRunId: run.id,
      openCount: input.items.length || 1,
      noticeMessageId: message.id,
    };
    await tx.openWorkState.upsert({
      where: { threadId_botId: { threadId: run.threadId, botId: run.botId } },
      create: { spaceId: run.spaceId, botId: run.botId, threadId: run.threadId, ...stalled },
      update: stalled,
    });
    return { messageId: message.id, eventSeq: event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!posted) return null;
  await deps.events.notify(run.threadId, posted.eventSeq);
  await notifyRun(deps as ExecutorDeps, run, {
    kind: "completion",
    title: notice.title,
    body: notice.body,
    botId: run.botId,
    threadId: run.threadId,
    messageId: posted.messageId,
  }).catch((error) => getLogger().error("stalled notification", error));
  return posted.messageId;
}

/** A completed run's "finished" notification, kept back until the open-work rule has spoken. */
export type HeldFinishNotice = () => Promise<unknown>;

/**
 * Whether a completed run's "finished" notification waits for the open-work rule: only a run
 * the platform itself started to continue open work. Such a run is one part of a longer job,
 * so the owner hears at the end of the chain, not after every part. A run a person, a result
 * or a schedule started keeps its notification as it was. Rides `OPEN_WORK_CONTINUATION`.
 */
export function holdsFinishNotice(
  run: { trigger: string; clientNonce?: string | null },
  config: Pick<ContinuityConfig, "continueOpenWork"> = continuityConfig(),
): boolean {
  return (
    config.continueOpenWork &&
    runIsFollowedForOpenWork(run.trigger) &&
    (run.clientNonce ?? "").startsWith(OPEN_WORK_NONCE_PREFIX)
  );
}

/**
 * Send or drop a held "finished" notification, given what the rule did for the run:
 *   - another continuation was started: the job goes on, nothing is sent (the reply is in the chat);
 *   - the stalled notice went out: that is the owner's notification, a second one would be noise;
 *   - anything else (work done, something else will wake the agent, the rule failed or is not
 *     known): the chain ends here as far as the platform knows, and the normal notice is sent.
 * Unknown always sends: a lost notification is worse than an extra one.
 */
export async function settleFinishNotice(
  run: { id: string; botId: string; threadId: string },
  outcome: OpenWorkOutcome | undefined,
  send: HeldFinishNotice | undefined,
): Promise<"sent" | "held" | "none"> {
  if (!send) return "none";
  const why = outcome?.continuationRunId
    ? "continued"
    : outcome?.noticeMessageId
      ? "stalled_notice"
      : undefined;
  if (why) {
    getLogger().info("run.finish_notice_held", {
      "run.id": run.id,
      "bot.id": run.botId,
      "thread.id": run.threadId,
      "open_work.why": why,
    });
    return "held";
  }
  await send();
  return "sent";
}

/** The turn's seam: called after a run completed. Never throws into the run. */
export async function continueOpenWork(
  ctx: RunContext,
  heldFinishNotice?: HeldFinishNotice,
): Promise<void> {
  const { reply } = ctx.state;
  const run = { ...ctx.run, id: ctx.runId };
  let outcome: OpenWorkOutcome | undefined;
  // Fork (integration 1129; FORK.md 1.49): work the gate wanted the owner's brief for, built in
  // this same turn. Checked first: the brief card it raises waits on him, so nothing below
  // continues the building.
  await settleBriefGateAtTurnEnd(
    { prisma: ctx.deps.prisma, events: ctx.deps.events },
    {
      id: run.id,
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      userId: run.userId,
      trigger: run.trigger,
      sourceMessageId: run.sourceMessageId ?? null,
      delegatedFromRunId: run.delegatedFromRunId ?? null,
    },
    { jobs: ctx.deps.jobs },
  ).catch((error) => getLogger().error("brief gate turn end", error));
  try {
    outcome = await followOpenWork(ctx.deps, {
      run,
      botName: ctx.bot.name,
      replyText: reply.assembled || reply.assistantTurnText || "",
      toolCallCount: reply.toolCalls.length,
      request: ctx.task.prompt ?? "",
    });
  } finally {
    // Also after a failed check: the notification is then sent, never lost.
    await settleFinishNotice(run, outcome, heldFinishNotice).catch((error) =>
      getLogger().error("held finish notification", error),
    );
    // Fork (FORK.md 1.45): the work items this run carried move on what it did about each one.
    await noteWorkOfCompletedRun(ctx, outcome).catch((error) =>
      getLogger().error("work ledger run end", error),
    );
  }
}

/** Fork (FORK.md 1.45): the completed run's seam into the work ledger. */
async function noteWorkOfCompletedRun(ctx: RunContext, outcome: OpenWorkOutcome | undefined) {
  if (!workLedgerConfig().enabled) return;
  const { reply } = ctx.state;
  const run = { ...ctx.run, id: ctx.runId };
  const current = await ctx.deps.prisma.run.findUnique({
    where: { id: run.id },
    select: { status: true },
  });
  if (current?.status !== "completed") return;
  const task = await taskSoFar(ctx.deps.prisma, run);
  const wakers = await loadOpenWorkWakers(ctx.deps.prisma, run, task.start);
  await noteRunEnded(
    { prisma: ctx.deps.prisma, events: ctx.deps.events, jobs: ctx.deps.jobs },
    run,
    {
      status: "completed",
      replyText: reply.assembled || reply.assistantTurnText || "",
      continuationRunId: outcome?.continuationRunId,
      othersWorking: wakers.helpers + wakers.queuedHelpers + wakers.requests + wakers.jobs > 0,
      waitingOnPerson: wakers.cards > 0,
    },
  );
}

/**
 * Stop means stop (fork 1.33): the chat's open items start nothing by themselves after the person
 * pressed Stop, until the agent moves one of them again, which it does when given new work.
 * Runs in the caller's transaction, with the chat locked.
 */
export async function disarmOpenWorkInTransaction(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botIds: readonly string[] },
): Promise<void> {
  const stalled = { stalledAt: new Date(), stalledReason: "stopped", stalledRunId: null };
  for (const botId of input.botIds) {
    const open = await tx.scratchpadItem.count({
      where: { spaceId: input.spaceId, botId, threadId: input.threadId, status: "open" },
    });
    if (open === 0) continue;
    await tx.openWorkState.upsert({
      where: { threadId_botId: { threadId: input.threadId, botId } },
      create: {
        spaceId: input.spaceId,
        botId,
        threadId: input.threadId,
        openCount: open,
        ...stalled,
      },
      update: { openCount: open, ...stalled },
    });
  }
}
