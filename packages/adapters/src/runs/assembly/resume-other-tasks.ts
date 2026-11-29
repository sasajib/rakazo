import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";

/**
 * Live fix 1129d (D1): a paused turn resumes with its answer, but the chat went on meanwhile:
 * other tasks were started in it and replied. Replayed after the answer, their messages read as
 * the newest request, so the resumed run worked on another run's file and never used the answer.
 * The messages another run took up (it started from them, or wrote them) are that run's: they are
 * left out of the resumed turn, which the chat-progress line (FORK.md 1.43b) already tells what
 * else is going on here. Messages that steer this run, or no run took, stay.
 */
export async function otherTasksMessageIds(
  prisma: Pick<PrismaClient, "message" | "run">,
  run: { id: string; threadId: string },
  history: AgentRunRequest["history"],
): Promise<string[]> {
  const ids = history.flatMap((entry) => (entry.id ? [entry.id] : []));
  if (!ids.length) return [];
  const [messages, started] = await Promise.all([
    prisma.message.findMany({
      where: { id: { in: ids }, threadId: run.threadId },
      select: { id: true, runId: true },
    }),
    prisma.run.findMany({
      where: { threadId: run.threadId, sourceMessageId: { in: ids }, id: { not: run.id } },
      select: { sourceMessageId: true },
    }),
  ]);
  const others = new Set<string>();
  for (const message of messages)
    if (message.runId && message.runId !== run.id) others.add(message.id);
  for (const row of started) if (row.sourceMessageId) others.add(row.sourceMessageId);
  // The run's own messages stay even when another run also points at them.
  for (const message of messages) if (message.runId === run.id) others.delete(message.id);
  return ids.filter((id) => others.has(id));
}

/** What the resumed run is told with its answer when other tasks went on in the chat. */
export function resumeOtherTasksNote(count: number): string | undefined {
  if (count <= 0) return undefined;
  return `(While you waited for this answer, ${count} other message${count === 1 ? "" : "s"} in this chat ${count === 1 ? "was" : "were"} taken up by other tasks; they are not yours and are not shown here. Go on with YOUR task, using this answer, and tell the person what you did with it.)`;
}
