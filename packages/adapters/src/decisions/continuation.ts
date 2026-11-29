/**
 * Fork (FORK.md 1.46): start an agent again in a chat with a word from the platform: the decision
 * it took on the question a reply ended on, or the default that applied when a proposal's
 * deadline passed. Built as the open-work continuation is (run-open-work.ts): a follow-up run
 * with no message of its own, named after the conversation that authorized the work, so what it
 * delegates is that conversation's too. One per nonce, and only when nothing else is about to
 * wake the agent in this chat.
 */
import type { JobPublisher } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { automated } from "../messaging/automated-messages.prompt.js";
import { delegationOriginId } from "../runs/lifecycle/run-origin.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

export const DECIDED_NONCE_PREFIX = "decided:";
export const DEFAULTED_NONCE_PREFIX = "defaulted:";

export async function startPlatformContinuation(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  run: {
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    trigger: string;
    delegatedFromRunId?: string | null;
    sourceMessageId?: string | null;
  },
  input: { nonce: string; lines: readonly string[] },
): Promise<string | null> {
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
      await tx.run.findFirst({
        where: { spaceId: run.spaceId, clientNonce: input.nonce },
        select: { id: true },
      })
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
        prompt: automated(["No person sent this.", ...input.lines].join("\n")),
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
        clientNonce: input.nonce,
        ...(originRunId ? { delegatedFromRunId: originRunId } : {}),
      },
      select: { id: true },
    });
    return next.id;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (created) await wakeRun(deps.jobs, created);
  return created;
}
