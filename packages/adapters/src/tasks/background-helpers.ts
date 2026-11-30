import type { MessageBlock } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isApprovalAskBlock,
  isBackgroundRunTrigger,
  isConversationalRun,
  STOPPED_HELPER_CARD,
  STOPPED_HELPER_RESULT,
  TALK_RUN_TRIGGER,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  loadRunSourceAttachmentMessages,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { withoutDeclinedModels } from "../models/model-ai-recipient.js";
import { resolveModelChoice } from "../models/model-choice.js";
import {
  PINNED_PROVIDER_NOT_CONNECTED,
  validateBotModelChange,
} from "../models/model-selection.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { delegationOriginId } from "../runs/lifecycle/run-origin.js";
import { fleetPrepareDeps } from "../runs/turn/run-model.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import {
  helperResultText,
  MAX_PARALLEL_SUBAGENTS,
} from "../runtime/pi/tools/pi-runtime-subagent.js";
import { warmTaskVector } from "../skill-autoload/autoload.js";
import {
  backgroundHelperLimitNote,
  HELPER_MODEL_DECLINED,
  helperBudgetNote,
  helperPrompt,
  helperQueueFullNote,
  queuedNote,
  resultPrompt,
  SUBAGENT_DELEGATION_UNAVAILABLE,
  SUBAGENT_ORIGIN_GONE,
  startedNote,
} from "./background-helpers.prompt.js";
import type { ContinuityConfig } from "./continuity-config.js";
import { continuityConfig } from "./continuity-config.js";
import { queueHelperInTransaction, startQueuedHelpers } from "./helper-queue.js";

const RESULT_LIMIT = 12_000;

// Stop only settles a card, so it brings no job queue.
type HelperDeps = Pick<ExecutorDeps, "prisma"> & {
  events: Pick<ExecutorDeps["events"], "notify">;
  jobs?: ExecutorDeps["jobs"];
};
type HelperBlock = Extract<MessageBlock, { kind: "subagent" }>;

/**
 * Fork (1.33, A1). Every run of the agent itself may delegate: the run that receives a helper's
 * result is the one that starts the next wave, and a request from another agent, a routine or a
 * webhook is the agent's own work too. Depth stays one: a helper never delegates. A talk run and
 * the creation intro have no tools, and a background run writes nothing into the chat. What stops
 * a runaway chain is the start budget of the chat (helperStartBudget), not the trigger.
 * `HELPER_DELEGATION_ANY_RUN=0` restores upstream: a person's conversational run only.
 */
export function backgroundHelpersAllowed(
  turn: { trigger: string },
  config: Pick<ContinuityConfig, "delegateFromAnyRun"> = continuityConfig(),
): boolean {
  if (!config.delegateFromAnyRun)
    return turn.trigger !== HELPER_RESULT_TRIGGER && isConversationalRun(turn.trigger);
  return (
    turn.trigger !== BACKGROUND_HELPER_TRIGGER &&
    turn.trigger !== TALK_RUN_TRIGGER &&
    turn.trigger !== "created" &&
    !isBackgroundRunTrigger(turn.trigger)
  );
}

/** Whether a chat that started `started` helpers inside the window may start one more. */
export function helperStartBudget(
  started: number,
  config: Pick<ContinuityConfig, "helperStartsPerThread">,
): boolean {
  return started < config.helperStartsPerThread;
}

/** A catalog provider id, including the stored Azure alias. Display labels are not ids. */
function isCatalogProviderId(provider: string): boolean {
  const canonical = canonicalPiProviderId(provider);
  return listPiCatalog().some((entry) => entry.provider === canonical);
}

/**
 * Resolve a caller-supplied pair before a helper exists. The model id is the query, and a
 * `provider/id` string matches the catalog. The provider filter is only a catalog id: a display
 * label would match no connection and then be returned unchanged.
 */
async function resolveHelperModelPin(
  ctx: RunContext,
  modelProvider: string,
  modelId: string,
): Promise<{ provider: string; model: string } | { error: string }> {
  const prepared = await fleetPrepareDeps(ctx.deps, {
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
  });
  const deps = { prisma: prepared.prisma, ...prepared.modelChange };
  const scope = { userId: ctx.run.userId, spaceId: ctx.run.spaceId };
  const chosen = await resolveModelChoice(deps, scope, {
    model: modelId,
    ...(isCatalogProviderId(modelProvider) ? { provider: modelProvider } : {}),
  });
  if (!chosen.ok) return { error: chosen.error };
  const validated = await validateBotModelChange(deps, {
    ...scope,
    provider: chosen.provider,
    model: chosen.model,
  });
  if (!validated.ok) return { error: validated.error };
  if (!validated.provider || !validated.model) return { error: PINNED_PROVIDER_NOT_CONNECTED };
  const choice = { provider: validated.provider, modelId: validated.model };
  if (!(await withoutDeclinedModels(ctx.deps, scope, [choice])).length)
    return { error: HELPER_MODEL_DECLINED };
  return { provider: validated.provider, model: validated.model };
}

export async function startBackgroundHelper(
  ctx: RunContext,
  input: {
    name: string;
    task: string;
    instructions: string;
    modelProvider: string;
    modelId: string;
    executionId: string;
    effectKey: string;
  },
) {
  const { deps, run, runId, bot, thread } = ctx;
  const config = continuityConfig();
  if (!backgroundHelpersAllowed(run, config)) {
    return {
      error: SUBAGENT_DELEGATION_UNAVAILABLE,
    };
  }
  if (Boolean(input.modelProvider) !== Boolean(input.modelId)) {
    return { error: "model_provider and model_id must both be set" };
  }
  // An inherited parent pin is already stored and is not checked again.
  let modelProvider = input.modelProvider || (run.modelPinned ? run.modelProvider : "");
  let modelId = input.modelId || (run.modelPinned ? run.modelId : "");
  if (input.modelProvider && input.modelId) {
    const resolved = await resolveHelperModelPin(ctx, input.modelProvider, input.modelId);
    if ("error" in resolved) return resolved;
    modelProvider = resolved.provider;
    modelId = resolved.model;
  }
  // The conversation that authorizes this helper: the same one for every wave of a job.
  const originRunId = await delegationOriginId(deps.prisma, {
    id: runId,
    botId: bot.id,
    spaceId: run.spaceId,
    userId: run.userId,
    trigger: run.trigger,
    delegatedFromRunId: run.delegatedFromRunId ?? null,
    sourceMessageId: run.sourceMessageId ?? null,
  });
  if (!originRunId) return { error: SUBAGENT_ORIGIN_GONE };
  const clientNonce = `background-helper:${input.effectKey}`;
  const started = { ok: true as const, name: input.name, note: startedNote(input.name) };
  const card: HelperBlock = {
    kind: "subagent",
    agentId: input.executionId,
    name: input.name,
    task: input.task,
    status: "running",
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Every start goes through this chat, so its lock makes the replay check and the cap exact
    // even when one turn starts several helpers at once.
    if (thread.groupId)
      await tx.$queryRaw`SELECT id FROM chat_groups WHERE id = ${thread.groupId} FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
    // The cap belongs to the bot, including starts in different conversations.
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${bot.id} FOR UPDATE`;
    if (
      await tx.run.findFirst({ where: { spaceId: run.spaceId, clientNonce }, select: { id: true } })
    )
      return null;
    // A replayed call whose helper is still queued (fork 1.33): nothing is queued twice.
    if (config.queueHelpers) {
      const queuedBefore = await tx.queuedHelper.findFirst({
        where: { spaceId: run.spaceId, clientNonce },
        select: { status: true },
      });
      if (queuedBefore)
        return queuedBefore.status === "queued" ? ("replayed_queued" as const) : null;
    }
    // The budget of this chat: every helper it started inside the window, whatever run asked,
    // and those still waiting for a slot.
    const windowStart = new Date(Date.now() - config.helperStartsWindowMs);
    const started =
      (await tx.run.count({
        where: {
          botId: bot.id,
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessage: { threadId: thread.id },
          createdAt: { gte: windowStart },
        },
      })) +
      (config.queueHelpers
        ? await tx.queuedHelper.count({
            where: {
              botId: bot.id,
              threadId: thread.id,
              status: "queued",
              createdAt: { gte: windowStart },
            },
          })
        : 0);
    if (!helperStartBudget(started, config)) return "budget" as const;
    const running = await tx.run.count({
      where: {
        botId: bot.id,
        trigger: BACKGROUND_HELPER_TRIGGER,
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    });
    if (running >= MAX_PARALLEL_SUBAGENTS) {
      if (!config.queueHelpers) return "full" as const;
      // Fork (1.33, A2): accepted and queued; the platform starts it when a slot frees.
      await assertRunCanWriteHistory(tx, runId, { lease: runLeaseFor(deps, runId) });
      const sources = await tx.message.findMany({
        where: {
          threadId: thread.id,
          role: "user",
          OR: [
            { id: run.sourceMessageId ?? "" },
            { steeringMessages: { some: { runId, claimedAt: { not: null } } } },
          ],
        },
        select: { id: true },
        orderBy: { seq: "asc" },
      });
      return queueHelperInTransaction(
        tx,
        {
          spaceId: run.spaceId,
          botId: bot.id,
          threadId: thread.id,
          userId: run.userId,
          originRunId,
          clientNonce,
          card,
          prompt: helperPrompt(input),
          modelProvider: modelProvider ?? "",
          modelId: modelId ?? "",
          sourceMessageIds: sources.map((source) => source.id),
        },
        config,
      );
    }
    // Only this turn's live worker may start one, but the card is not part of the turn: a turn
    // ending settles its own helper cards as stopped, while this helper keeps working.
    await assertRunCanWriteHistory(tx, runId, { lease: runLeaseFor(deps, runId) });
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: "bot",
      blocks: [card],
      botId: bot.id,
      markUnread: false,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: thread.id,
      botId: bot.id,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks: [card] },
    });
    // The helper's own thread: no chat list shows it, nothing sent to the bot waits behind the
    // helper, and it goes when the bot is deleted.
    const helperThread = await tx.thread.create({
      data: { spaceId: run.spaceId, userId: run.userId, helperBotId: bot.id },
      select: { id: true },
    });
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: bot.id,
        threadId: helperThread.id,
        userId: run.userId,
        prompt: helperPrompt(input),
        status: "queued",
      },
    });
    const helperRun = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: bot.id,
        threadId: helperThread.id,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: BACKGROUND_HELPER_TRIGGER,
        sourceMessageId: message.id,
        delegatedFromRunId: originRunId,
        clientNonce,
        ...(modelProvider && modelId ? { modelProvider, modelId, modelPinned: true } : {}),
      },
      select: { id: true },
    });
    // The originating user's files remain available even when the parent never booted
    // its computer. Keep the input on the helper's own history for restart and approval resume.
    const sources = await loadRunSourceAttachmentMessages(tx, {
      threadId: thread.id,
      runId,
      sourceMessageId: run.sourceMessageId,
    });
    const attachments = sources.flatMap((source) =>
      storedMessageBlocks(source).filter(
        (block) => block.kind === "file" || block.kind === "image",
      ),
    );
    if (attachments.length) {
      const input = await createThreadMessageInTransaction(tx, {
        threadId: helperThread.id,
        role: "user",
        authorUserId: run.userId,
        botId: bot.id,
        runId: helperRun.id,
        blocks: attachments,
        markUnread: false,
      });
      await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: helperThread.id,
        botId: bot.id,
        runId: helperRun.id,
        type: "thread.message.created",
        payload: { messageId: input.id, role: "user", blocks: attachments },
      });
    }
    return { eventSeq: event.seq, helperRunId: helperRun.id };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (committed === "budget") {
    getLogger().warn("helper.budget_refused", {
      "run.id": runId,
      "run.trigger": run.trigger,
      "bot.id": bot.id,
      "thread.id": thread.id,
      "helper.budget": config.helperStartsPerThread,
    });
    return {
      error: helperBudgetNote(
        config.helperStartsPerThread,
        Math.round(config.helperStartsWindowMs / 60_000),
      ),
    };
  }
  if (committed === "full") {
    return {
      error: backgroundHelperLimitNote(MAX_PARALLEL_SUBAGENTS),
    };
  }
  if (committed === "queue_full") {
    return { error: helperQueueFullNote(MAX_PARALLEL_SUBAGENTS, config.helperQueueMax) };
  }
  const queued = {
    ok: true as const,
    name: input.name,
    queued: true as const,
    note: queuedNote(input.name, MAX_PARALLEL_SUBAGENTS),
  };
  if (committed === "replayed_queued") return queued;
  if (committed && "queued" in committed) {
    getLogger().info("helper.queued", {
      "run.id": runId,
      "run.trigger": run.trigger,
      "bot.id": bot.id,
      "thread.id": thread.id,
    });
    await deps.events.notify(thread.id, committed.eventSeq);
    return queued;
  }
  if (!committed) return started;
  // Fork (live test 1128d): the brief's embedding starts now, ahead of the helper's assembly, so
  // helpers started together share one request that has had a head start (single-flight per text).
  warmTaskVector({ trigger: BACKGROUND_HELPER_TRIGGER, task: helperPrompt(input) });
  await deps.events.notify(thread.id, committed.eventSeq);
  await wakeRun(deps.jobs, committed.helperRunId);
  return started;
}

/**
 * Settle a finished helper's card and bring its result back to the chat that started it as a
 * new turn. Each helper returns once; a helper the user stopped only settles its card.
 */
export async function returnHelperOutcome(
  deps: HelperDeps,
  run: {
    id: string;
    spaceId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
  },
  outcome: { status: "completed" | "failed" | "stopped"; text: string },
) {
  // The card's chat, read first so the lock below can come before any other row.
  const source = run.sourceMessageId
    ? await deps.prisma.message.findUnique({
        where: { id: run.sourceMessageId },
        select: { threadId: true },
      })
    : null;
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Same lock order as clearing chat (and the cloud-agent wake): thread first.
    if (source) await tx.$queryRaw`SELECT id FROM threads WHERE id = ${source.threadId} FOR UPDATE`;
    const claimed = await tx.run.updateMany({
      where: {
        id: run.id,
        trigger: BACKGROUND_HELPER_TRIGGER,
        status: { in: ["completed", "failed", "cancelled"] },
        botOutcomeReturnedAt: null,
      },
      data: { botOutcomeReturnedAt: new Date() },
    });
    if (claimed.count !== 1 || !source || !run.sourceMessageId) return null;
    const card = await tx.message.findFirst({
      where: { id: run.sourceMessageId, threadId: source.threadId },
      select: {
        id: true,
        threadId: true,
        blocks: true,
        thread: {
          select: {
            group: {
              select: {
                archivedAt: true,
                members: { where: { botId: run.botId }, select: { botId: true } },
              },
            },
          },
        },
      },
    });
    const blocks = card ? storedMessageBlocks(card) : [];
    const helper = blocks.find((block): block is HelperBlock => block.kind === "subagent");
    // The chat was cleared since: nothing is left to settle or answer.
    if (!card || !helper) return null;
    if (outcome.status !== "completed") {
      const requests = await tx.message.findMany({
        where: { threadId: card.threadId, runId: run.id, role: "bot" },
        select: { id: true, blocks: true },
      });
      for (const request of requests) {
        const denied = changeMessageBlocks(request, (block) =>
          block.kind === "ask" && isApprovalAskBlock(block) && block.status !== "answered"
            ? { ...block, status: "answered" as const, answer: "deny" }
            : block,
        );
        if (!denied) continue;
        await tx.message.update({
          where: { id: request.id },
          data: { blocks: denied.stored },
        });
        await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: card.threadId,
          botId: run.botId,
          type: "thread.message.updated",
          runId: run.id,
          allowCancelledRun: true,
          payload: { messageId: request.id, role: "bot", blocks: denied.blocks },
        });
      }
    }
    const result =
      outcome.status === "stopped"
        ? STOPPED_HELPER_RESULT
        : helperResultText(outcome.text.trim() || "done.", undefined, RESULT_LIMIT);
    const settled: HelperBlock = {
      ...helper,
      status: outcome.status === "completed" ? "completed" : "failed",
      progress: undefined,
      result,
      // Fork (L3): the card itself says it was stopped, not only its result text.
      ...(outcome.status === "stopped" ? STOPPED_HELPER_CARD : {}),
    };
    const next = changeMessageBlocks(card, (block) => (block === helper ? settled : block));
    if (!next) return null;
    const nextBlocks = next.blocks;
    await tx.message.update({ where: { id: card.id }, data: { blocks: next.stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: card.threadId,
      botId: run.botId,
      type: "thread.message.updated",
      payload: { messageId: card.id, role: "bot", blocks: nextBlocks },
    });
    if (
      outcome.status === "stopped" ||
      (card.thread?.group && (card.thread.group.archivedAt || !card.thread.group.members.length))
    )
      return { threadId: card.threadId, eventSeq: event.seq };
    // Like the cloud-agent wake: only for a person still in the space and a bot still active
    // there. In a shared space that bot may be another member's; the turn runs as this person.
    const [member, bot] = await Promise.all([
      tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
        select: { id: true },
      }),
      tx.bot.findFirst({
        where: { id: run.botId, spaceId: run.spaceId, archivedAt: null },
        select: { id: true },
      }),
    ]);
    if (!member || !bot) return { threadId: card.threadId, eventSeq: event.seq };
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: card.threadId,
        userId: run.userId,
        prompt: resultPrompt(helper.name, outcome.status, result, {
          delegates: continuityConfig().delegateFromAnyRun,
        }),
        status: "queued",
      },
    });
    const wake = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: card.threadId,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: HELPER_RESULT_TRIGGER,
        delegatedFromRunId: run.id,
        clientNonce: `helper-result:${run.id}`,
      },
      select: { id: true },
    });
    const replies = await tx.message.findMany({
      where: { runId: run.id, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    const attachments = replies.flatMap((reply) =>
      storedMessageBlocks(reply).filter((block) => block.kind === "file" || block.kind === "image"),
    );
    let eventSeq = event.seq;
    if (attachments.length) {
      const attached = await createThreadMessageInTransaction(tx, {
        threadId: card.threadId,
        botId: run.botId,
        role: "bot",
        runId: wake.id,
        blocks: attachments,
      });
      eventSeq = (
        await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: card.threadId,
          botId: run.botId,
          runId: wake.id,
          type: "thread.message.created",
          payload: { messageId: attached.id, role: "bot", blocks: attachments },
        })
      ).seq;
    }
    return { threadId: card.threadId, eventSeq, wakeRunId: wake.id };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  // Fork (1.33, A2): this helper's slot is free, whatever became of its card. Start the next
  // queued helper of the agent now; a failure here is caught up by the reconciler's tick.
  if (continuityConfig().queueHelpers)
    await startQueuedHelpers(deps, run.botId).catch((error) =>
      getLogger().error("queued helper start", error),
    );
  if (!committed) return;
  await deps.events.notify(committed.threadId, committed.eventSeq);
  if (committed.wakeRunId && deps.jobs) await wakeRun(deps.jobs, committed.wakeRunId);
}
