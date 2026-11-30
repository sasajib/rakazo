/**
 * Fork (FORK.md 1.46): the run loop's seams of decision rights, the owner's inbox and the push
 * policy. Each is one call from the run code, never throws into the run, and with the feature
 * switched off (or no judge endpoint) leaves the run exactly as it was.
 *
 *   - decideAskForOwner (the ask tool, through the runtime's `decideAsk`): a question that is the
 *     agent's own call is answered by the platform as the tool's result; the turn goes on.
 *   - afterAskPosted (run-turn-pause.ts): the posted card becomes an inbox item (or joins the
 *     open item that asks the same), and says whether the phone is told now.
 *   - settleFinalReply (run-complete.ts): the finished reply is read once. A question written as
 *     prose is decided by the platform (and the agent is started again with the decision) or
 *     tracked in the inbox; an open item the reply shows to be settled is retired; and the
 *     "finished" notification goes out only for a reply that carries a result or needs him.
 */
import type { ResolvedDecision } from "@rakazo/core";
import {
  BACKGROUND_HELPER_TRIGGER,
  decidedForOwnerText,
  escapePromptData,
  inboxItemPushesNow,
  isBackgroundRunTrigger,
  PERSON_RUN_TRIGGERS,
  pushVerdict,
  redactSecrets,
  runIsFollowedForOpenWork,
  TALK_RUN_TRIGGER,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { briefContextForDecision } from "../briefs/briefs.js";
import { readAgentStanding } from "../memory/agent-standing.js";
import { isUnattendedRun } from "../memory/notice-ledger.js";
import { STANDING_ORDERS_PATH } from "../memory/standing-orders.js";
import { isStrategicInitiativeRun } from "../routines/strategic-initiative.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { notifyRun } from "../runs/lifecycle/run-notifications.js";
import { messageText } from "../work-ledger/ledger.js";
import { briefAwaitingOwnerIn, workItemIdOfRun } from "../work-ledger/links.js";
import { decisionsConfig } from "./config.js";
import { DECIDED_NONCE_PREFIX, startPlatformContinuation } from "./continuation.js";
import { decidePending } from "./decide.js";
import { ownerCardForQuestion, retireAskerPart, trackInboxCard, waitingCardsOf } from "./inbox.js";
import { judgeFinalReply } from "./judge.js";
import { createDecisionStore } from "./store.js";

/** The verdict on the question a run is about to post, kept until its card exists. */
const pendingVerdicts = new Map<string, ResolvedDecision>();
const PENDING_VERDICTS_MAX = 2_000;

/**
 * Fork (FORK.md 1.53): `UNATTENDED_ASK_DIGEST` (default on). Off = as before 1.53: a routine's
 * question counts as one a person waits on, a question whose decision judge gave no verdict is
 * pushed, and a reply of a run nobody watches that asks him pushes.
 */
const unattendedAskDigest = (): boolean => {
  const value = process.env.UNATTENDED_ASK_DIGEST?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off");
};

/**
 * Runs a person started and is waiting on: their questions reach the phone as before.
 *
 * Fork (FORK.md 1.53): a run nobody watches (a routine, a watch event, another bot, the ticket
 * board: `isUnattendedRun`) is not one, although a routine counts as started by the owner for
 * action approvals (`isOwnerStartedRun`). Before, every routine question pushed. Off with
 * `UNATTENDED_ASK_DIGEST=0`.
 */
const personStarted = (ctx: RunContext): boolean => {
  if (unattendedAskDigest() && isUnattendedRun(ctx.run.trigger)) return false;
  return (
    ctx.source.ownerStartedRun ||
    (PERSON_RUN_TRIGGERS as readonly string[]).includes(ctx.run.trigger) ||
    ctx.run.trigger === TALK_RUN_TRIGGER ||
    ctx.run.trigger === "call_end"
  );
};

const readStandingOf = (ctx: RunContext) => async () =>
  (await ctx.deps.memory.read({ scope: "user", path: STANDING_ORDERS_PATH }, ctx.context))
    .documents[0]?.content ?? "";

/** Fork (FORK.md 1.63): the asking agent's own rules (1.62), for its own decisions only. */
const readAgentStandingOf = (ctx: RunContext) => async (botId: string) =>
  botId === ctx.bot.id
    ? (await readAgentStanding(ctx.deps.memory as never, ctx.context, botId)).content
    : "";

/** Integration 1129: the brief gate's verdict and the locked brief of the work this run does. */
const workBriefOf = (ctx: RunContext) => () =>
  briefContextForDecision(
    { prisma: ctx.deps.prisma },
    {
      id: ctx.runId,
      delegatedFromRunId: ctx.run.delegatedFromRunId ?? null,
      // Fork (FORK.md 1.66, live 1130h N2): his brief cards waiting in this chat.
      threadId: ctx.thread.id,
      botId: ctx.bot.id,
      userId: ctx.run.userId,
    },
  );

const inboxDeps = (ctx: RunContext) => ({
  prisma: ctx.deps.prisma,
  events: ctx.deps.events,
  jobs: ctx.deps.jobs,
});

function logSuppressed(ctx: RunContext, reason: string, kind: string) {
  getLogger().info("push.suppressed", {
    "push.reason": reason,
    "push.kind": kind,
    "run.id": ctx.runId,
    "run.trigger": ctx.run.trigger,
    "bot.id": ctx.bot.id,
    "thread.id": ctx.thread.id,
  });
}

/**
 * The ask tool's seam. Returns the text that answers the agent in the owner's place, or undefined
 * to ask him. Never decides the opening question of a new agent or a daily check-in's own
 * question, and never anything on a live call (he is there to answer).
 */
/**
 * Fork (FORK.md 1.52): the owner's own message the run's work started from: the source request of
 * the work item the run carries (1.45). The decision judge reads it to tell a question that asks
 * again for what he already asked for; the run's task may be another agent's wording.
 */
async function ownerRequestOf(ctx: RunContext): Promise<string | undefined> {
  try {
    const { prisma } = ctx.deps;
    const workItemId = await workItemIdOfRun(prisma, ctx.runId);
    if (!workItemId) return undefined;
    const item = await prisma.workItem.findUnique({
      where: { id: workItemId },
      select: { sourceMessageId: true, sourceKind: true },
    });
    if (!item?.sourceMessageId || (item.sourceKind !== "message" && item.sourceKind !== "backfill"))
      return undefined;
    const text = await messageText(prisma, item.sourceMessageId);
    return text.trim() ? redactSecrets(text, ctx.secrets) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fork (FORK.md 1.57): his own later messages in this chat since the work's request (newest
 * last, at most four): a stop point he set ("I'll say continue") or lifted is in them. Without a
 * known request, his last messages in the chat.
 */
async function ownerMessagesOf(ctx: RunContext): Promise<string[]> {
  try {
    const { prisma } = ctx.deps;
    const workItemId = await workItemIdOfRun(prisma, ctx.runId);
    const item = workItemId
      ? await prisma.workItem.findUnique({
          where: { id: workItemId },
          select: { sourceMessageId: true },
        })
      : null;
    const source = item?.sourceMessageId
      ? await prisma.message.findUnique({
          where: { id: item.sourceMessageId },
          select: { seq: true, threadId: true },
        })
      : null;
    const rows = await prisma.message.findMany({
      where: {
        threadId: ctx.thread.id,
        role: "user",
        ...(source && source.threadId === ctx.thread.id ? { seq: { gt: source.seq } } : {}),
      },
      orderBy: { seq: "desc" },
      take: 4,
      select: { id: true },
    });
    const texts = await Promise.all(rows.reverse().map((row) => messageText(prisma, row.id)));
    return texts.map((text) => redactSecrets(text, ctx.secrets).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Fork (FORK.md 1.57, live D19): a question that asks him to approve the plan or concept of work
 * whose brief is his (decision basis `owner_brief`) while that brief's own card already waits on
 * him in this chat is the same step: it is merged into the brief card, not a second card. Any
 * other question (or no verdict) is filed as before, so nothing is dropped.
 */
async function briefStepCard(
  ctx: RunContext,
  verdict: ResolvedDecision | undefined,
  question?: string | undefined,
): Promise<{ id: string } | undefined> {
  if (verdict?.basis !== "owner_brief") {
    // Fork (FORK.md 1.58, live 1129g D23): whatever the verdict, a question that asks the step
    // an open brief or direction card of this chat already puts to him folds into that card.
    if (!question) return undefined;
    const card = await ownerCardForQuestion(
      { prisma: ctx.deps.prisma },
      {
        spaceId: ctx.run.spaceId,
        threadId: ctx.thread.id,
        botId: ctx.bot.id,
        botName: ctx.bot.name,
        question,
      },
    ).catch(() => undefined);
    if (card)
      getLogger().info("inbox.merged_into_brief", {
        "run.id": ctx.runId,
        "brief.id": card.id,
        "inbox.card": card.kind,
        "inbox.basis": "judged",
      });
    return card;
  }
  const brief = await briefAwaitingOwnerIn(ctx.deps.prisma, {
    spaceId: ctx.run.spaceId,
    threadId: ctx.thread.id,
    botId: ctx.bot.id,
  });
  if (brief)
    getLogger().info("inbox.merged_into_brief", {
      "run.id": ctx.runId,
      "brief.id": brief.id,
      "inbox.item": brief.inboxItemId ?? "",
    });
  return brief;
}

/** The ask tool's answer when its question is the brief card's own step (D19). */
export const BRIEF_STEP_ASK_TEXT =
  "This question is already in front of the owner on the brief's own card (Approve / Edit / skip the brief, or the directions to pick) or on the change-of-direction card, so it was not put to him a second time. Do not ask it again: end your turn now with one short line, and go on when he answers on the card.";

export async function decideAskForOwner(
  ctx: RunContext,
  ask: { question: string; options: string[]; detail?: string | undefined },
): Promise<{ text: string } | undefined> {
  const config = decisionsConfig();
  if (!config.policy) return undefined;
  const { run } = ctx;
  if (run.trigger === "created" || isStrategicInitiativeRun(run) || ctx.source.voiceCall)
    return undefined;
  try {
    const outcome = await decidePending(
      {
        prisma: ctx.deps.prisma,
        readStanding: readStandingOf(ctx),
        readAgentStanding: readAgentStandingOf(ctx),
        workBrief: workBriefOf(ctx),
      },
      {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: ctx.bot.id,
        threadId: ctx.thread.id,
        runId: ctx.runId,
        workItemId: await workItemIdOfRun(ctx.deps.prisma, ctx.runId),
        pending: {
          source: "ask_tool",
          question: redactSecrets(ask.question, ctx.secrets),
          options: ask.options.map((option) => redactSecrets(option, ctx.secrets)),
          detail: ask.detail ? redactSecrets(ask.detail, ctx.secrets) : undefined,
          task: redactSecrets(ctx.task.prompt ?? "", ctx.secrets),
          ownerRequest: await ownerRequestOf(ctx),
          ownerMessages: await ownerMessagesOf(ctx),
          agent: ctx.bot.name,
        },
      },
    );
    if (outcome.action === "decided") return { text: outcome.text };
    if (outcome.action === "ask" && (await briefStepCard(ctx, outcome.verdict, ask.question)))
      return { text: BRIEF_STEP_ASK_TEXT };
    if (outcome.action === "ask") {
      if (pendingVerdicts.size >= PENDING_VERDICTS_MAX) pendingVerdicts.clear();
      pendingVerdicts.set(ctx.runId, outcome.verdict);
    }
  } catch (error) {
    getLogger().error("decision.ask_seam", error);
  }
  return undefined;
}

/**
 * After a question card was posted and the run paused on it: track the card, and say whether the
 * phone is told now. A run a person started pushes as before. A run nobody is watching pushes
 * only a must-ask question whose delay is costly; the rest waits in the inbox and the digest. A
 * card that joined an open item (the same question, asked again) pushes nothing.
 */
export async function afterAskPosted(ctx: RunContext): Promise<{ push: boolean }> {
  const config = decisionsConfig();
  const verdict = pendingVerdicts.get(ctx.runId);
  pendingVerdicts.delete(ctx.runId);
  if (!config.inbox) return { push: true };
  try {
    const messages = await ctx.deps.prisma.message.findMany({
      where: { runId: ctx.runId, threadId: ctx.run.threadId, role: "bot" },
      orderBy: { seq: "desc" },
      take: 3,
      select: { id: true, blocks: true, createdAt: true },
    });
    for (const message of messages) {
      const card = waitingCardsOf(message).find((candidate) => candidate.kind === "ask");
      if (!card) continue;
      const tracked = await trackInboxCard(inboxDeps(ctx), {
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        botId: ctx.bot.id,
        threadId: ctx.run.threadId,
        runId: ctx.runId,
        messageId: message.id,
        card,
        workItemId: await workItemIdOfRun(ctx.deps.prisma, ctx.runId),
        verdict,
        askedAt: message.createdAt,
      });
      if (!config.pushPolicy) return { push: true };
      if (tracked.outcome === "merged") {
        logSuppressed(ctx, "duplicate_ask", "help");
        return { push: false };
      }
      // A person waits on this run, or the question was not read at all: tell him as before.
      if (!verdict || personStarted(ctx)) return { push: true };
      // Fork (FORK.md 1.53): a run nobody watches whose question the judge could not read in
      // time (basis judge_timeout / judge_error / judge_invalid) was pushed one by one before.
      // It is asked as the safe default (must_ask, cost of delay medium), so the inbox rule below
      // files it for the digest; only a must-ask question whose delay is costly pushes now.
      if (verdict.basis.startsWith("judge_") && !unattendedAskDigest()) return { push: true };
      if (inboxItemPushesNow(tracked.item)) return { push: true };
      await createDecisionStore(ctx.deps.prisma).addDigestEntry({
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        kind: "waiting",
        reason: "ask_digest",
        botId: ctx.bot.id,
        threadId: ctx.run.threadId,
        runId: ctx.runId,
        title: ctx.bot.name,
      });
      logSuppressed(ctx, "ask_digest", "help");
      return { push: false };
    }
  } catch (error) {
    getLogger().error("inbox.ask_seam", error);
  }
  return { push: true };
}

export interface FinalReplyOutcome {
  /** Whether the run's "finished" notification goes to the phone now. */
  push: boolean;
  reason: string;
  /** The run the platform started with its decision, if it did. */
  continuationRunId?: string | undefined;
}

const SETTLED_MIN_CONFIDENCE = 0.8;

/** Whether a model reads this run's final reply at all (known without waiting for anything). */
export function finalReplyIsRead(
  ctx: RunContext,
  text: string,
  config: ReturnType<typeof decisionsConfig> = decisionsConfig(),
): boolean {
  const { run } = ctx;
  return !(
    !config.replyJudge ||
    !text.trim() ||
    run.trigger === "created" ||
    run.trigger === BACKGROUND_HELPER_TRIGGER ||
    isBackgroundRunTrigger(run.trigger) ||
    isStrategicInitiativeRun(run)
  );
}

/** The completion seam. Called once per completed run, after its reply was saved. */
export async function settleFinalReply(
  ctx: RunContext,
  text: string,
  options: {
    /**
     * Integration 1129: the "finished" notification no longer waits for this function past
     * `REPLY_JUDGE_PUSH_WAIT_MS`. True once it went out without the verdict: the phone was told,
     * so nothing here tells it again or files the reply under "not pushed".
     */
    finishNoticeSent?: (() => boolean) | undefined;
  } = {},
): Promise<FinalReplyOutcome> {
  const config = decisionsConfig();
  const { run } = ctx;
  const untouched: FinalReplyOutcome = { push: true, reason: "policy_off" };
  if (!finalReplyIsRead(ctx, text, config)) return untouched;
  try {
    const store = createDecisionStore(ctx.deps.prisma);
    const reader = ctx.source.peerMessage?.repliesToRequest === true ? "agent" : "owner";
    const open = config.inbox
      ? (await store.openItemsOf(run.spaceId, run.threadId, ctx.bot.id)).filter(
          (item) => item.kind === "ask" || item.kind === "prose" || item.blockKind === "secret",
        )
      : [];
    const reply = redactSecrets(text, ctx.secrets);
    const request = redactSecrets(ctx.task.prompt ?? "", ctx.secrets);
    const judged = await judgeFinalReply(
      {
        reply,
        request,
        reader,
        openItems: open.map((item) => ({ id: item.id, question: item.question })),
      },
      { config },
    );
    const answer = typeof judged.answer === "string" ? undefined : judged.answer;

    // 1. Open questions this reply shows to be settled no longer wait on him.
    if (answer && config.inboxRetire && answer.confidence >= SETTLED_MIN_CONFIDENCE) {
      for (const id of answer.settled) {
        const item = open.find((candidate) => candidate.id === id);
        if (!item) continue;
        // Fork (FORK.md 1.58, live 1129g D24): this agent's reply settles its own part only;
        // another agent asking on the same item still waits on him.
        await retireAskerPart(inboxDeps(ctx), {
          item,
          botId: ctx.bot.id,
          threadId: run.threadId,
          reason: "The agent's later reply shows this is settled.",
          basis: "settled_in_reply",
        }).catch((error) => getLogger().error("inbox.settled_retire", error));
      }
    }

    // 2. A question written as prose: decided here, or tracked for him.
    let tracked: Awaited<ReturnType<typeof trackInboxCard>> | undefined;
    if (
      answer?.kind === "asks" &&
      answer.question &&
      answer.confidence >= config.replyJudgeMinConfidence &&
      reader === "owner" &&
      !ctx.source.voiceCall &&
      run.trigger !== TALK_RUN_TRIGGER
    ) {
      const messages = await ctx.deps.prisma.message.findMany({
        where: { runId: ctx.runId, threadId: run.threadId, role: "bot" },
        orderBy: { seq: "desc" },
        take: 8,
        select: { id: true, blocks: true, createdAt: true },
      });
      // A card this run left is the tracked question; its prose twin is not a second one.
      const hasCard = messages.some((message) => waitingCardsOf(message).length > 0);
      const last = messages[0];
      if (!hasCard && last) {
        const outcome =
          config.policy && config.finalReply && runIsFollowedForOpenWork(run.trigger)
            ? await decidePending(
                {
                  prisma: ctx.deps.prisma,
                  readStanding: readStandingOf(ctx),
                  readAgentStanding: readAgentStandingOf(ctx),
                  workBrief: workBriefOf(ctx),
                },
                {
                  spaceId: run.spaceId,
                  userId: run.userId,
                  botId: ctx.bot.id,
                  threadId: run.threadId,
                  runId: ctx.runId,
                  messageId: last.id,
                  workItemId: await workItemIdOfRun(ctx.deps.prisma, ctx.runId),
                  pending: {
                    source: "final_reply",
                    question: answer.question,
                    options: answer.options,
                    detail: reply.slice(-900),
                    task: request,
                    ownerRequest: await ownerRequestOf(ctx),
                    ownerMessages: await ownerMessagesOf(ctx),
                    agent: ctx.bot.name,
                  },
                },
              )
            : ({ action: "off" } as const);
        if (outcome.action === "decided") {
          const continuationRunId = await startPlatformContinuation(
            ctx.deps,
            { ...run, id: ctx.runId },
            {
              nonce: `${DECIDED_NONCE_PREFIX}${ctx.runId}`,
              lines: [
                `Your last reply in this chat ended by asking the owner: "${escapePromptData(answer.question.slice(0, 400))}"`,
                decidedForOwnerText(outcome.verdict),
                "Do the work now, in this run, with your tools. Do not ask this again.",
              ],
            },
          );
          if (continuationRunId) {
            getLogger().info("decision.continued", {
              "run.id": ctx.runId,
              "run.continuation": continuationRunId,
              "decision.id": outcome.decision.id,
              "decision.rule": outcome.verdict.rule,
              "bot.id": ctx.bot.id,
              "thread.id": run.threadId,
            });
            if (config.pushPolicy) logSuppressed(ctx, "decided_continue", "completion");
            return {
              push: !config.pushPolicy,
              reason: "decided_continue",
              continuationRunId,
            };
          }
          // The chat moved on before the decision could reach the agent: it did not happen.
          await store.markReversed(run.spaceId, outcome.decision.id, {
            note: "Not applied: the chat moved on before it could be delivered.",
          });
        }
        if (
          config.inbox &&
          outcome.action !== "decided" &&
          !(
            outcome.action === "ask" &&
            (await briefStepCard(ctx, outcome.verdict, redactSecrets(answer.question, ctx.secrets)))
          )
        ) {
          tracked = await trackInboxCard(inboxDeps(ctx), {
            spaceId: run.spaceId,
            userId: run.userId,
            botId: ctx.bot.id,
            threadId: run.threadId,
            runId: ctx.runId,
            messageId: last.id,
            workItemId: await workItemIdOfRun(ctx.deps.prisma, ctx.runId),
            card: {
              kind: "prose",
              blockKind: "prose",
              question: answer.question,
              detail: answer.blocked ? `Blocked: ${answer.blocked}` : undefined,
              options: answer.options.map((label, index) => ({ id: `option-${index + 1}`, label })),
              recommended: answer.recommended
                ? (() => {
                    const index = answer.options.findIndex(
                      (label) => label.toLowerCase() === answer.recommended.toLowerCase(),
                    );
                    return index >= 0 ? `option-${index + 1}` : undefined;
                  })()
                : undefined,
              ownerOnly: false,
            },
            verdict: outcome.action === "ask" ? outcome.verdict : undefined,
            askedAt: last.createdAt,
          });
        }
      }
    }

    // 3. The phone.
    if (!config.pushPolicy) return untouched;
    const verdict = pushVerdict({
      trigger: run.trigger,
      judged: judged.answer,
      minConfidence: config.replyJudgeMinConfidence,
    });
    // Fork (FORK.md 1.53): a run nobody watches that ends on a question for him (its decision
    // judge gave no verdict, or the question is his) goes by the inbox rule like an ask card:
    // the digest, unless it is must-ask and costly. Before, every such reply pushed.
    const unattendedAsk =
      verdict.reason === "needs_owner" &&
      tracked !== undefined &&
      answer !== undefined &&
      !answer.carriesResult &&
      !answer.closesWork &&
      !personStarted(ctx) &&
      unattendedAskDigest();
    if (verdict.push && !unattendedAsk) return { push: true, reason: verdict.reason };
    if (options.finishNoticeSent?.()) return { push: true, reason: "sent_before_verdict" };
    // A question from a run nobody watches: the inbox rule decides (must-ask and costly = now).
    if (
      (verdict.reason === "ask_tracked" || unattendedAsk) &&
      tracked &&
      tracked.outcome !== "merged"
    ) {
      if (inboxItemPushesNow(tracked.item)) {
        await notifyRun(ctx.deps as ExecutorDeps, run, {
          kind: "help",
          title: `${ctx.bot.name} needs an answer`,
          body: tracked.item.question,
          botId: ctx.bot.id,
          threadId: run.threadId,
        }).catch((error) => getLogger().error("inbox.push", error));
        return { push: false, reason: "ask_pushed" };
      }
    }
    await store
      .addDigestEntry({
        spaceId: run.spaceId,
        userId: run.userId,
        kind: tracked ? "waiting" : "finished",
        reason: verdict.reason,
        botId: ctx.bot.id,
        threadId: run.threadId,
        runId: ctx.runId,
        title: ctx.bot.name,
      })
      .catch((error) => getLogger().error("push.digest_entry", error));
    logSuppressed(ctx, verdict.reason, "completion");
    return { push: false, reason: verdict.reason };
  } catch (error) {
    getLogger().error("reply.settle_seam", error);
    return untouched;
  }
}
