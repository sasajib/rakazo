import { compareChatQueueOrder } from "@rakazo/core";
import { routingConfig } from "./routing-config.js";

/**
 * Fork (FORK.md 1.42): how many tasks of one agent work at once in one chat.
 *
 * A message routed as a NEW TASK starts its own run (`runs.chatTask`) beside the agent's other work
 * in the chat. Up to `CHAT_CONCURRENT_TASKS_MAX` tasks work at once there; a task beyond that waits
 * queued, oldest first, and the admission gate (`run-lifecycle.ts` `admissionHold`) starts it when
 * one finishes. Only chat tasks are ever held here: the person's first run, talk runs, helpers and
 * every other trigger keep their own rules.
 */
export type ChatTaskGateRun = {
  id: string;
  botId: string;
  threadId: string;
  taskId: string;
  trigger: string;
  chatTask: boolean;
  createdAt: Date;
  /** Fork (FORK.md 1.48): the place the person gave it in the line; null = by creation time. */
  queueOrder?: number | null;
  /** Fork (FORK.md 1.48): sent as "add to queue": waits until no other task of the chat works. */
  queueHeld?: boolean;
};

/** Triggers that count as a task working in the chat. */
const TASK_TRIGGERS = new Set(["user", "follow_up", "messaging", "reaction", "helper_result"]);

export function countsAsChatTask(run: Pick<ChatTaskGateRun, "trigger" | "chatTask">): boolean {
  return run.chatTask || TASK_TRIGGERS.has(run.trigger);
}

/** Fork (integration 1129): the hold of a task behind one that waits on the person (serial chat). */
export const CHAT_TASK_WAITS_ON_PERSON = "earlier task waits on the person";

/**
 * Why a queued chat task may not start yet, or undefined when it may. `active` are the agent's
 * leased/running runs, `queued` its queued chat tasks (any order).
 */
export function chatTaskBlock(
  candidate: ChatTaskGateRun,
  max: number,
  active: readonly ChatTaskGateRun[],
  queued: readonly ChatTaskGateRun[],
  /**
   * Fork (integration 1129): the chat is in "one at a time, in order" mode, and these runs of it
   * wait on the person (a question, a takeover). Parallel mode passes nothing: there a task that
   * waits on him holds no slot and the next one starts beside it, as before.
   */
  serialWaitingOnPerson: readonly ChatTaskGateRun[] = [],
): string | undefined {
  if (!candidate.chatTask) return undefined;
  const asked = serialWaitingOnPerson.find(
    (run) =>
      run.id !== candidate.id &&
      run.threadId === candidate.threadId &&
      run.taskId !== candidate.taskId &&
      countsAsChatTask(run) &&
      run.createdAt.getTime() <= candidate.createdAt.getTime(),
  );
  // One at a time means in order: the task ahead is not finished while it waits for his answer.
  if (asked) return CHAT_TASK_WAITS_ON_PERSON;
  const working = active.filter(
    (run) =>
      run.id !== candidate.id &&
      run.threadId === candidate.threadId &&
      run.taskId !== candidate.taskId &&
      countsAsChatTask(run),
  );
  if (working.length >= Math.max(1, max)) return "chat tasks full";
  // Fork (FORK.md 1.48): a task the person only queued starts after the work in flight, not beside it.
  if (candidate.queueHeld && working.length > 0) return "queued behind working tasks";
  // The line's order is the person's (`queueOrder`) and then creation time. A task that waits only
  // for a free slot is not kept back by an earlier one that waits for the chat to be idle, unless
  // the chat is idle now and that one is therefore next.
  const older = queued.find(
    (run) =>
      run.id !== candidate.id &&
      run.chatTask &&
      run.threadId === candidate.threadId &&
      compareChatQueueOrder(run, candidate) < 0 &&
      (candidate.queueHeld || !run.queueHeld || working.length === 0),
  );
  return older ? "older chat task first" : undefined;
}

/** Position (1 = next) a new chat task takes in its chat's line, and how many work now. */
export function chatTaskLine(input: { max: number; workingInChat: number; queuedBefore: number }): {
  queued: boolean;
  position: number;
} {
  const queued = input.workingInChat >= Math.max(1, input.max) || input.queuedBefore > 0;
  return { queued, position: queued ? input.queuedBefore + 1 : 0 };
}

/**
 * Whether two runs of one agent in one chat are separate tasks that may write it at the same time
 * (`acquireComputerExecutionLease`'s one-writer rule). Only when at least one of them was started
 * as its own task and they serve different tasks; `CHAT_CONCURRENT_TASKS=0` keeps one writer.
 */
export function separateChatTasks(
  self: { taskId: string; chatTask: boolean } | null | undefined,
  writer: { taskId: string; chatTask: boolean },
  enabled: boolean = routingConfig().concurrentTasks,
): boolean {
  if (!enabled || !self) return false;
  return self.taskId !== writer.taskId && (self.chatTask || writer.chatTask);
}
