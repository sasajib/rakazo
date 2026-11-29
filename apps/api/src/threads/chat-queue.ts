/**
 * Fork (FORK.md 1.48): the work queue of one agent chat, for the person who owns it.
 *
 * Read model (`loadChatQueue`): one ordered list built from rows that already exist: tasks at work
 * (their source message, start time and latest progress line from the 1.43 snapshot facts), tasks
 * waiting on the person, tasks waiting to start (with their place), the additions a working task
 * has not read yet, and how many helpers each task still has waiting.
 *
 * Mutations (`removeQueueItem`, `reorderQueueItem`, `editQueueItem`, `mergeQueueItems`,
 * `runQueueItemNow`): each one transaction under the thread lock that locks the run rows it touches
 * and checks they still wait. A run a worker claimed first is reported as `already_started` and
 * nothing is changed: the claim (`claimRun`) updates the same row, so the two can only happen one
 * after the other. A task at work is stopped only by Stop.
 */
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runJobKey } from "@rakazo/adapter-kit";
import type { QueueConfig } from "@rakazo/adapters";
import {
  chatRunProgress,
  noteQueueItemsMerged,
  noteQueueItemsRemoved,
  queueConfig,
  refreshWorkstream,
  routingConfig,
  wakeRun,
  workLedgerConfig,
  writeMergedBrief,
} from "@rakazo/adapters";
import type { Actor, ChatQueue, ChatQueueItem, MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  compareChatQueueOrder,
  concatenatedMerge,
  parseQueueItemId,
  queueBriefText,
  queueEditedPrompt,
  queueItemId,
  queueMergedNotice,
  queueMergedPrompt,
  queueRemovedNotice,
  reorderedQueue,
  TALK_RUN_TRIGGER,
  taskTitle,
  WORK_ITEM_LIVE_STATES,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  clearEndedRunState,
  contentEncryptionOf,
  createThreadMessageInTransaction,
  IsolationError,
  pendingQuestionOf,
  readMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { resolveThreadTarget } from "./thread-target.js";

type Db = PrismaClient | Prisma.TransactionClient;

export interface QueueDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">;
  jobs: JobPublisher;
}

export interface QueueTarget {
  botId: string;
  threadId: string;
}

/** A queue is only kept for an agent's own chat (routing and chat tasks are per agent chat). */
export class NotAQueueChatError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "This chat has no work queue", "QUEUE_NOT_AVAILABLE");
  }
}

/** The item belongs to another person's work in a shared chat. */
export class QueueItemNotYoursError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the person who gave this work can change it", "QUEUE_ITEM_NOT_YOURS");
  }
}

/** The request names items that cannot be changed that way (a bad id, one item to merge). */
export class QueueRequestError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message, "QUEUE_BAD_REQUEST");
  }
}

/** `CHAT_QUEUE=0`: the queue is switched off on this server. */
export class QueueOffError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "The work queue is switched off on this server", "QUEUE_OFF");
  }
}

function textOf(blocks: readonly MessageBlock[]): string {
  return blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The chat a queue call is about: by agent, by thread, or by one of its items. */
export async function resolveQueueTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string | undefined; threadId?: string | undefined; itemId?: string | undefined },
): Promise<QueueTarget> {
  let botId = input.botId;
  let threadId = input.threadId;
  if (!botId && input.itemId) {
    const ref = parseQueueItemId(input.itemId);
    if (!ref) throw new QueueRequestError("Unknown queue item");
    if (ref.kind === "task") {
      const run = await prisma.run.findFirst({
        where: { id: ref.id, spaceId: actor.spaceId },
        select: { botId: true, threadId: true },
      });
      if (!run) throw new IsolationError();
      botId = run.botId;
      threadId = run.threadId;
    } else {
      const steering = await prisma.steeringMessage.findFirst({
        where: { id: ref.id, message: { thread: { spaceId: actor.spaceId } } },
        select: { botId: true, message: { select: { threadId: true } } },
      });
      if (!steering) throw new IsolationError();
      botId = steering.botId;
      threadId = steering.message.threadId;
    }
  }
  if (!botId && threadId) {
    const thread = await prisma.thread.findFirst({
      where: { id: threadId, spaceId: actor.spaceId },
      select: { botId: true },
    });
    if (!thread) throw new IsolationError();
    if (!thread.botId) throw new NotAQueueChatError();
    botId = thread.botId;
  }
  if (!botId) throw new IsolationError();
  // The same check every chat call makes: the agent is the caller's to open.
  const target = await resolveThreadTarget(prisma, actor, { botId });
  if (target.kind !== "bot") throw new NotAQueueChatError();
  if (threadId && threadId !== target.threadId) throw new NotAQueueChatError();
  return { botId: target.botId, threadId: target.threadId };
}

const runSelect = {
  id: true,
  taskId: true,
  status: true,
  trigger: true,
  userId: true,
  chatTask: true,
  queueOrder: true,
  queueHeld: true,
  queueSourceMessageIds: true,
  sourceMessageId: true,
  startedAt: true,
  createdAt: true,
  task: { select: { prompt: true } },
} as const;

type QueueRun = Prisma.RunGetPayload<{ select: typeof runSelect }>;

/** A task of the chat that has not started: the only kind the person can still rearrange. */
export function isWaitingTask(run: {
  status: string;
  startedAt: Date | null;
  chatTask: boolean;
}): boolean {
  return run.chatTask && run.status === "queued" && run.startedAt === null;
}

function sourceIds(run: Pick<QueueRun, "queueSourceMessageIds" | "sourceMessageId">): string[] {
  if (run.queueSourceMessageIds.length) return run.queueSourceMessageIds;
  return run.sourceMessageId ? [run.sourceMessageId] : [];
}

function sourceOf(trigger: string): ChatQueueItem["source"] {
  if (trigger === "bot_message") return "agent";
  if (trigger === "routine" || trigger === "webhook" || trigger === "tickets") return "routine";
  if (trigger === "user" || trigger === "messaging" || trigger === "reaction") return "person";
  return "platform";
}

/** How many tasks may work at once in this chat (1 when the person asked for one at a time). */
export function chatCapacity(serial: boolean, routing = routingConfig()): number {
  return serial ? 1 : Math.max(1, routing.concurrentTasksMax);
}

async function queueRuns(db: Db, target: QueueTarget): Promise<QueueRun[]> {
  return db.run.findMany({
    where: {
      threadId: target.threadId,
      botId: target.botId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      trigger: { notIn: [TALK_RUN_TRIGGER, BACKGROUND_HELPER_TRIGGER, "created"] },
    },
    select: runSelect,
  });
}

/** The chat's queue as the caller may see it. */
export async function loadChatQueue(
  db: Db,
  actor: Pick<Actor, "userId" | "spaceId">,
  target: QueueTarget,
  config: QueueConfig = queueConfig(),
): Promise<ChatQueue> {
  const thread = await db.thread.findUnique({
    where: { id: target.threadId },
    select: { chatTasksSerial: true },
  });
  const serial = Boolean(thread?.chatTasksSerial);
  const capacity = chatCapacity(serial);
  const empty: ChatQueue = {
    botId: target.botId,
    threadId: target.threadId,
    enabled: config.enabled,
    serial,
    capacity,
    counts: { running: 0, waiting: 0, questions: 0, additions: 0 },
    items: [],
    messageStates: {},
  };
  if (!config.enabled) return empty;
  const runs = await queueRuns(db, target);
  const flagged = await db.message.findMany({
    where: { threadId: target.threadId, queueState: { not: null } },
    orderBy: { seq: "desc" },
    take: 200,
    select: { id: true, queueState: true },
  });
  const messageStates: ChatQueue["messageStates"] = {};
  for (const row of flagged)
    if (row.queueState === "edited" || row.queueState === "removed" || row.queueState === "merged")
      messageStates[row.id] = row.queueState;
  if (!runs.length) return { ...empty, messageStates };

  const runIds = runs.map((run) => run.id);
  const [steering, helpers] = await Promise.all([
    db.steeringMessage.findMany({
      where: {
        botId: target.botId,
        runId: { in: runIds },
        claimedAt: null,
        message: { threadId: target.threadId, role: "user" },
        // A message the judge is still reading is not an addition yet (it may start a task).
        OR: [{ routeHeldUntil: null }, { routeHeldUntil: { lte: new Date() } }],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, runId: true, userId: true, messageId: true, createdAt: true },
    }),
    db.queuedHelper.groupBy({
      by: ["originRunId"],
      where: { threadId: target.threadId, botId: target.botId, status: "queued" },
      _count: { _all: true },
    }),
  ]);
  const helperCount = new Map(helpers.map((row) => [row.originRunId, row._count._all]));
  const messageIds = [
    ...new Set([...runs.flatMap(sourceIds), ...steering.map((row) => row.messageId)]),
  ];
  const messages = messageIds.length
    ? await db.message.findMany({
        where: { id: { in: messageIds }, threadId: target.threadId },
        select: { id: true, seq: true, blocks: true, queueState: true },
      })
    : [];
  const messageById = new Map(
    messages.map((row) => [
      row.id,
      {
        id: row.id,
        seq: row.seq,
        text: textOf(readMessageBlocks(row).blocks),
        state: row.queueState,
      },
    ]),
  );
  // A message that only answered a task's own question, or started it, is not an addition to it.
  const startedBy = new Set(runs.flatMap(sourceIds));
  const additions = steering.filter((row) => !startedBy.has(row.messageId));

  const waiting = runs.filter(isWaitingTask).sort(compareChatQueueOrder);
  const asking = runs.filter(
    (run) => run.status === "waiting_input" || run.status === "waiting_takeover",
  );
  const working = runs
    .filter((run) => !isWaitingTask(run) && !asking.includes(run))
    .sort(
      (a, b) =>
        (a.startedAt ?? a.createdAt).getTime() - (b.startedAt ?? b.createdAt).getTime() ||
        (a.id < b.id ? -1 : 1),
    );
  const freeNow = working.length < capacity;

  const base = (run: QueueRun): Omit<ChatQueueItem, "state" | "can"> => {
    const sources = sourceIds(run).flatMap((id) => {
      const message = messageById.get(id);
      return message ? [{ id: message.id, seq: message.seq, text: clip(message.text, 300) }] : [];
    });
    const brief = queueBriefText(run.task.prompt);
    return {
      id: queueItemId({ kind: "task", id: run.id }),
      kind: "task",
      runId: run.id,
      title: taskTitle(brief, 120),
      text: brief.slice(0, 4_000),
      source: sourceOf(run.trigger),
      sourceMessages: sources,
      edited: sourceIds(run).some((id) => messageById.get(id)?.state === "edited"),
      merged: run.queueSourceMessageIds.length > 1,
      held: run.queueHeld,
      mine: run.userId === actor.userId,
      startedAt: run.startedAt?.toISOString() ?? null,
      createdAt: run.createdAt.toISOString(),
      queuedHelpers: helperCount.get(run.id) ?? 0,
    };
  };
  const none = {
    stop: false,
    remove: false,
    edit: false,
    reorder: false,
    merge: false,
    runNow: false,
  };
  const items: ChatQueueItem[] = [];
  const additionsOf = (run: QueueRun) =>
    additions
      .filter((row) => row.runId === run.id)
      .map((row): ChatQueueItem => {
        const message = messageById.get(row.messageId);
        const text = message?.text ?? "";
        return {
          id: queueItemId({ kind: "addition", id: row.id }),
          kind: "addition",
          state: "attached",
          runId: run.id,
          parentId: queueItemId({ kind: "task", id: run.id }),
          title: taskTitle(text, 120),
          text: text.slice(0, 4_000),
          source: "person",
          sourceMessages: message
            ? [{ id: message.id, seq: message.seq, text: clip(text, 300) }]
            : [],
          edited: message?.state === "edited",
          merged: false,
          held: false,
          mine: row.userId === actor.userId,
          startedAt: null,
          createdAt: row.createdAt.toISOString(),
          queuedHelpers: 0,
          can: {
            ...none,
            remove: row.userId === actor.userId,
            // Integration 1129 part 2: its words can be changed until a task reads it.
            edit: row.userId === actor.userId,
          },
        };
      });
  for (const run of working) {
    const facts = await chatRunProgress(db, { id: run.id, threadId: target.threadId }).catch(
      () => undefined,
    );
    items.push({
      ...base(run),
      state: "running",
      ...(facts?.latest ? { progress: facts.latest } : {}),
      ...(facts ? { steps: { started: facts.steps, finished: facts.finished } } : {}),
      can: { ...none, stop: true },
    });
    items.push(...additionsOf(run));
  }
  for (const run of asking) {
    const question =
      run.status === "waiting_input"
        ? await pendingQuestionOf(db as Prisma.TransactionClient, {
            threadId: target.threadId,
            runId: run.id,
          }).catch(() => null)
        : null;
    items.push({
      ...base(run),
      state: "question",
      question: question
        ? { messageId: question.messageId, text: clip(question.text, 300), kind: question.kind }
        : { text: "", kind: run.status === "waiting_takeover" ? "takeover" : "question" },
      can: { ...none, stop: true },
    });
    items.push(...additionsOf(run));
  }
  for (const [index, run] of waiting.entries()) {
    const mine = run.userId === actor.userId;
    items.push({
      ...base(run),
      state: "waiting",
      position: index + 1,
      can: {
        stop: false,
        remove: mine,
        edit: mine,
        reorder: mine && waiting.length > 1,
        merge: mine && waiting.filter((other) => other.userId === actor.userId).length > 1,
        runNow: mine && (index > 0 || run.queueHeld || freeNow),
      },
    });
    items.push(...additionsOf(run));
  }
  return {
    ...empty,
    counts: {
      running: working.length,
      waiting: waiting.length,
      questions: asking.length,
      additions: additions.length,
    },
    items,
    messageStates,
  };
}

export type QueueMutation =
  | { ok: true; itemId?: string; started?: boolean; basis?: "given" | "model" | "concatenated" }
  | { ok: false; reason: "already_started"; itemIds: string[] };

type Committed = {
  result: QueueMutation;
  eventSeq?: number | undefined;
  cancelledRunIds?: string[];
  wakeRunIds?: string[];
  /** Fork (integration 1129): workstreams whose items the change closed (work ledger, 1.45). */
  workstreamIds?: string[];
};

/** Lock the runs and say which of them no longer wait (started, finished, stopped or gone). */
async function lockWaitingRuns(
  tx: Prisma.TransactionClient,
  target: QueueTarget,
  actor: Pick<Actor, "userId">,
  runIds: readonly string[],
): Promise<{ runs: QueueRun[]; started: string[] }> {
  const ids = [...new Set(runIds)].sort();
  // Row locks in id order: a worker's claim of one of them waits for this transaction, or has
  // already committed and is seen below.
  for (const id of ids) await tx.$queryRaw`SELECT id FROM runs WHERE id = ${id} FOR UPDATE`;
  const rows = await tx.run.findMany({
    where: { id: { in: ids }, threadId: target.threadId, botId: target.botId },
    select: runSelect,
  });
  if (rows.some((run) => run.userId !== actor.userId)) throw new QueueItemNotYoursError();
  const started = ids.filter((id) => {
    const run = rows.find((row) => row.id === id);
    return !run || !isWaitingTask(run);
  });
  return { runs: rows, started };
}

function alreadyStarted(runIds: readonly string[]): Committed {
  return {
    result: {
      ok: false,
      reason: "already_started",
      itemIds: runIds.map((id) => queueItemId({ kind: "task", id })),
    },
  };
}

async function systemLine(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string; text: string },
) {
  const blocks: MessageBlock[] = [{ kind: "meta", text: input.text }];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: input.threadId,
    role: "system",
    blocks,
    botId: input.botId,
    markUnread: false,
  });
  return appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "system", blocks },
  });
}

/** A live event with nothing to draw: clients that show the queue read it again. */
async function queueChanged(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string },
) {
  return appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    type: "thread.meta",
    payload: { queue: { changed: true } },
  });
}

async function cancelWaitingRuns(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string; runs: readonly QueueRun[] },
) {
  const ids = input.runs.map((run) => run.id);
  if (!ids.length) return undefined;
  await tx.run.updateMany({
    where: { id: { in: ids } },
    data: { status: "cancelled", completedAt: new Date(), wakeAt: null },
  });
  await clearEndedRunState(tx, ids);
  await tx.task.updateMany({
    where: { id: { in: input.runs.map((run) => run.taskId) } },
    data: { status: "cancelled" },
  });
  let seq: number | undefined;
  for (const run of input.runs) {
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "run.cancelled",
      runId: run.id,
      payload: {},
    });
    seq = event.seq;
  }
  return seq;
}

async function finish(deps: QueueDeps, actor: Actor, target: QueueTarget, done: Committed) {
  for (const id of done.cancelledRunIds ?? [])
    await deps.jobs.cancel(runJobKey(id)).catch(() => undefined);
  for (const id of done.wakeRunIds ?? []) await wakeRun(deps.jobs, id);
  for (const id of done.workstreamIds ?? [])
    await refreshWorkstream(deps.prisma, id).catch(() => undefined);
  if (done.eventSeq !== undefined) {
    await deps.events.notify(target.threadId, done.eventSeq);
    if (done.cancelledRunIds?.length || done.wakeRunIds?.length)
      await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  }
  return done.result;
}

function inThreadLock<T>(
  deps: QueueDeps,
  target: QueueTarget,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
      return work(tx);
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

function log(action: string, target: QueueTarget, result: QueueMutation, extra: object = {}) {
  getLogger().info("chat_queue.changed", {
    "queue.action": action,
    "queue.result": result.ok ? "ok" : result.reason,
    "thread.id": target.threadId,
    "bot.id": target.botId,
    ...extra,
  });
}

function taskRef(itemId: string): string {
  const ref = parseQueueItemId(itemId);
  if (!ref) throw new QueueRequestError("Unknown queue item");
  if (ref.kind !== "task")
    throw new QueueRequestError("Only a waiting task can be changed this way");
  return ref.id;
}

/** Take a waiting task, or an addition no task has read yet, out of the queue: it never runs. */
export async function removeQueueItem(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  itemId: string,
): Promise<QueueMutation> {
  const ref = parseQueueItemId(itemId);
  if (!ref) throw new QueueRequestError("Unknown queue item");
  await contentEncryptionOf(deps.prisma)?.ring.all(actor.spaceId);
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const scope = { spaceId: actor.spaceId, threadId: target.threadId, botId: target.botId };
    if (ref.kind === "addition") {
      const row = await tx.steeringMessage.findFirst({
        where: { id: ref.id, botId: target.botId, message: { threadId: target.threadId } },
        select: { id: true, userId: true, messageId: true, claimedAt: true },
      });
      if (row && row.userId !== actor.userId) throw new QueueItemNotYoursError();
      // The claim marks the row in its own statement; whoever is second sees the other's write.
      const removed = row
        ? await tx.steeringMessage.deleteMany({ where: { id: row.id, claimedAt: null } })
        : { count: 0 };
      if (!row || removed.count === 0)
        return { result: { ok: false, reason: "already_started", itemIds: [itemId] } };
      // The open-work item routing kept for it (1.42): withdrawn with it, so no run is started
      // or continued for work the person took back.
      await tx.scratchpadItem.deleteMany({
        where: {
          botId: target.botId,
          threadId: target.threadId,
          status: { in: ["open", "parked"] },
          notes: { contains: `steering=${row.id}]` },
        },
      });
      const message = await tx.message.update({
        where: { id: row.messageId },
        data: { queueState: "removed", runId: null },
        select: { id: true, blocks: true },
      });
      // Fork (integration 1129): the work item kept for the message (1.45) is dropped with it.
      const work = workLedgerConfig().enabled
        ? await noteQueueItemsRemoved(tx, { spaceId: actor.spaceId, messageIds: [row.messageId] })
        : undefined;
      const event = await systemLine(tx, {
        ...scope,
        text: queueRemovedNotice(taskTitle(textOf(readMessageBlocks(message).blocks))),
      });
      return {
        result: { ok: true },
        eventSeq: event.seq,
        ...(work ? { workstreamIds: work.workstreamIds } : {}),
      };
    }
    const { runs, started } = await lockWaitingRuns(tx, target, actor, [ref.id]);
    const run = runs[0];
    if (started.length || !run) return alreadyStarted([ref.id]);
    await cancelWaitingRuns(tx, { ...scope, runs: [run] });
    // Messages the person addressed to this waiting task go with it, and the open-work items
    // routing kept for them (1.42), so nothing is started later for work that was withdrawn.
    const attached = await tx.steeringMessage.findMany({
      where: { runId: run.id, claimedAt: null },
      select: { id: true, messageId: true },
    });
    for (const row of attached)
      await tx.scratchpadItem.deleteMany({
        where: {
          botId: target.botId,
          threadId: target.threadId,
          status: { in: ["open", "parked"] },
          notes: { contains: `steering=${row.id}]` },
        },
      });
    await tx.steeringMessage.deleteMany({ where: { runId: run.id, claimedAt: null } });
    await tx.message.updateMany({
      where: { id: { in: sourceIds(run) }, threadId: target.threadId },
      data: { queueState: "removed" },
    });
    // Fork (integration 1129): the work items of the task and of what he added to it (1.45) are
    // dropped as his own act; a cancelled run would otherwise read as stalled work.
    const work = workLedgerConfig().enabled
      ? await noteQueueItemsRemoved(tx, {
          spaceId: actor.spaceId,
          runIds: [run.id],
          messageIds: [...sourceIds(run), ...attached.map((row) => row.messageId)],
        })
      : undefined;
    const event = await systemLine(tx, {
      ...scope,
      text: queueRemovedNotice(taskTitle(queueBriefText(run.task.prompt))),
    });
    return {
      result: { ok: true },
      eventSeq: event.seq,
      cancelledRunIds: [run.id],
      ...(work ? { workstreamIds: work.workstreamIds } : {}),
    };
  });
  log("remove", target, done.result, { "queue.item_kind": ref.kind });
  return finish(deps, actor, target, done);
}

async function waitingLine(tx: Prisma.TransactionClient, target: QueueTarget) {
  const runs = await tx.run.findMany({
    where: {
      threadId: target.threadId,
      botId: target.botId,
      status: "queued",
      chatTask: true,
      startedAt: null,
    },
    select: { id: true, queueOrder: true, createdAt: true },
  });
  return runs.sort(compareChatQueueOrder).map((run) => run.id);
}

/** Write the line's order: small whole numbers, so later work (ordered by time) stays behind. */
async function writeOrder(tx: Prisma.TransactionClient, ids: readonly string[]) {
  for (const [index, id] of ids.entries())
    await tx.run.updateMany({
      where: { id, status: "queued", startedAt: null },
      data: { queueOrder: index + 1 },
    });
}

/** Put a waiting task right before another one (`before` null = at the end). */
export async function reorderQueueItem(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  input: { itemId: string; before: string | null },
): Promise<QueueMutation> {
  const runId = taskRef(input.itemId);
  const beforeId = input.before === null ? null : taskRef(input.before);
  if (beforeId === runId) return { ok: true };
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const { started } = await lockWaitingRuns(tx, target, actor, [runId]);
    if (started.length) return alreadyStarted([runId]);
    const line = await waitingLine(tx, target);
    await writeOrder(tx, reorderedQueue(line, runId, beforeId));
    const event = await queueChanged(tx, { spaceId: actor.spaceId, ...target });
    return { result: { ok: true }, eventSeq: event.seq };
  });
  log("reorder", target, done.result);
  return finish(deps, actor, target, done);
}

/** Change what a waiting task will do. The message stays in the chat, marked as edited. */
export async function editQueueItem(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  input: { itemId: string; text: string },
): Promise<QueueMutation> {
  const text = input.text.trim();
  if (!text) throw new QueueRequestError("The request cannot be empty");
  // Integration 1129 part 2: an addition no task has read yet is edited like a waiting task.
  if (parseQueueItemId(input.itemId)?.kind === "addition")
    return editUnreadAddition(deps, actor, target, { itemId: input.itemId, text });
  const runId = taskRef(input.itemId);
  await contentEncryptionOf(deps.prisma)?.ring.all(actor.spaceId);
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const { runs, started } = await lockWaitingRuns(tx, target, actor, [runId]);
    const run = runs[0];
    if (started.length || !run) return alreadyStarted([runId]);
    const ids = sourceIds(run);
    const first = ids.length === 1 ? ids[0] : undefined;
    const original = first
      ? await tx.message.findFirst({
          where: { id: first, threadId: target.threadId },
          select: { id: true, blocks: true },
        })
      : null;
    const merged = run.queueSourceMessageIds.length > 1;
    await tx.task.update({
      where: { id: run.taskId },
      data: {
        prompt: merged
          ? queueMergedPrompt(text, run.queueSourceMessageIds.length)
          : queueEditedPrompt({
              prompt: run.task.prompt,
              original: original ? textOf(readMessageBlocks(original).blocks) : undefined,
              text,
            }),
      },
    });
    if (!merged)
      await tx.message.updateMany({
        where: { id: { in: ids }, threadId: target.threadId },
        data: { queueState: "edited" },
      });
    // Fork (FORK.md 1.54, live D5): the work kept for the task says his new words, and is still
    // waiting to be worked on (the ending judge reads the edited brief, not his first message).
    if (workLedgerConfig().enabled)
      await tx.workItem.updateMany({
        where: {
          spaceId: actor.spaceId,
          state: { in: [...WORK_ITEM_LIVE_STATES] },
          OR: [{ runId: run.id }, ...(ids.length ? [{ sourceMessageId: { in: ids } }] : [])],
        },
        data: { title: taskTitle(text).slice(0, 140) },
      });
    const event = await queueChanged(tx, { spaceId: actor.spaceId, ...target });
    return { result: { ok: true }, eventSeq: event.seq };
  });
  log("edit", target, done.result);
  return finish(deps, actor, target, done);
}

/**
 * Integration 1129 part 2 (FORK.md 1.51): the words of an addition its task has not read yet are
 * changed. An addition's text IS its chat message (a run reads the message when it takes the
 * addition), so the message itself is rewritten and marked edited; the open item and the work item
 * kept for it take the new title. A run takes additions under the same thread lock, so the edit
 * either lands before the run reads it or is refused as already started.
 */
async function editUnreadAddition(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  input: { itemId: string; text: string },
): Promise<QueueMutation> {
  const ref = parseQueueItemId(input.itemId);
  if (!ref) throw new QueueRequestError("Unknown queue item");
  await contentEncryptionOf(deps.prisma)?.ring.all(actor.spaceId);
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const row = await tx.steeringMessage.findFirst({
      where: { id: ref.id, botId: target.botId, message: { threadId: target.threadId } },
      select: { id: true, userId: true, messageId: true, claimedAt: true },
    });
    if (row && row.userId !== actor.userId) throw new QueueItemNotYoursError();
    if (!row || row.claimedAt)
      return { result: { ok: false, reason: "already_started", itemIds: [input.itemId] } };
    const message = await tx.message.findFirst({
      where: { id: row.messageId, threadId: target.threadId },
      select: { id: true, blocks: true },
    });
    if (!message)
      return { result: { ok: false, reason: "already_started", itemIds: [input.itemId] } };
    const texts = readMessageBlocks(message).blocks.filter((block) => block.kind === "text");
    // One text is replaced by one text; attachments stay as they are.
    if (texts.length !== 1)
      throw new QueueRequestError(
        "This message cannot be edited here: remove it and send it again",
      );
    const changed = changeMessageBlocks(message, (block) =>
      block.kind === "text" ? { ...block, text: input.text } : block,
    );
    if (!changed) return { result: { ok: true } };
    await tx.message.update({
      where: { id: message.id },
      data: { blocks: changed.stored, queueState: "edited" },
    });
    const title = taskTitle(input.text);
    // The open item routing kept for it (1.42) and the tracked work item (1.45) say the new words.
    await tx.scratchpadItem.updateMany({
      where: {
        botId: target.botId,
        threadId: target.threadId,
        status: { in: ["open", "parked"] },
        notes: { contains: `steering=${row.id}]` },
      },
      data: { title },
    });
    if (workLedgerConfig().enabled)
      await tx.workItem.updateMany({
        where: { spaceId: actor.spaceId, sourceMessageId: message.id },
        data: { title: title.slice(0, 140) },
      });
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      type: "thread.message.updated",
      allowCancelledRun: true,
      payload: { messageId: message.id, role: "user", blocks: changed.blocks },
    });
    const event = await queueChanged(tx, { spaceId: actor.spaceId, ...target });
    return { result: { ok: true }, eventSeq: event.seq };
  });
  log("edit", target, done.result);
  return finish(deps, actor, target, done);
}

/**
 * Several waiting tasks become ONE: the brief is the person's text, or the model's merge of their
 * requests (bounded; unusable or late = the requests one after another, in order). The first of
 * them in the line is kept as the task and takes the others' messages; its replies quote them all.
 */
export async function mergeQueueItems(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  input: { itemIds: readonly string[]; text?: string | undefined },
  options: { write?: typeof writeMergedBrief; config?: QueueConfig } = {},
): Promise<QueueMutation> {
  const runIds = [...new Set(input.itemIds.map(taskRef))];
  if (runIds.length < 2) throw new QueueRequestError("Choose at least two waiting items to merge");
  const config = options.config ?? queueConfig();
  await contentEncryptionOf(deps.prisma)?.ring.all(actor.spaceId);
  const given = input.text?.trim() || undefined;
  // The model is asked before the lock (a transaction never waits on a model). What it read is
  // compared inside: requests edited meanwhile are merged plainly instead of from a stale brief.
  let written: { brief: string; texts: string[]; ms: number; basis: string } | undefined;
  if (!given) {
    const rows = await deps.prisma.run.findMany({
      where: { id: { in: runIds }, threadId: target.threadId, botId: target.botId },
      select: runSelect,
    });
    if (rows.some((run) => run.userId !== actor.userId)) throw new QueueItemNotYoursError();
    const early = runIds.filter((id) => {
      const run = rows.find((row) => row.id === id);
      return !run || !isWaitingTask(run);
    });
    if (early.length) {
      const result = alreadyStarted(early).result;
      log("merge", target, result);
      return result;
    }
    const texts = rows.sort(compareChatQueueOrder).map((run) => queueBriefText(run.task.prompt));
    const answer = await (options.write ?? writeMergedBrief)(texts, config);
    written = { brief: answer.brief ?? "", texts, ms: answer.ms, basis: answer.basis };
  }
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const { runs, started } = await lockWaitingRuns(tx, target, actor, runIds);
    if (started.length) return alreadyStarted(started);
    const ordered = [...runs].sort(compareChatQueueOrder);
    const keep = ordered[0];
    if (!keep) return alreadyStarted(runIds);
    const texts = ordered.map((run) => queueBriefText(run.task.prompt));
    const fresh =
      written?.basis === "model" && written.brief && written.texts.length === texts.length
        ? written.texts.every((text, index) => text === texts[index])
        : false;
    const basis = given ? "given" : fresh ? "model" : "concatenated";
    const brief = given ?? (fresh && written ? written.brief : concatenatedMerge(texts));
    const sources = [...new Set(ordered.flatMap(sourceIds))];
    const others = ordered.slice(1);
    await tx.task.update({
      where: { id: keep.taskId },
      data: { prompt: queueMergedPrompt(brief, ordered.length) },
    });
    await tx.run.update({
      where: { id: keep.id },
      data: {
        queueSourceMessageIds: sources,
        // Merged work the person only queued stays queued; one of them asked for now = now.
        queueHeld: ordered.every((run) => run.queueHeld),
      },
    });
    const scope = { spaceId: actor.spaceId, threadId: target.threadId, botId: target.botId };
    await cancelWaitingRuns(tx, { ...scope, runs: others });
    const otherIds = others.map((run) => run.id);
    // What pointed at the merged-away tasks now points at the one that does their work.
    await tx.steeringMessage.updateMany({
      where: { runId: { in: otherIds }, claimedAt: null },
      data: { runId: keep.id },
    });
    await tx.message.updateMany({
      where: { threadId: target.threadId, runId: { in: otherIds }, role: "user" },
      data: { runId: keep.id },
    });
    await tx.message.updateMany({
      where: { id: { in: sources }, threadId: target.threadId },
      data: { queueState: "merged" },
    });
    // Fork (integration 1129): one work item carries the merged task; the others are closed as
    // merged into it (1.45), instead of stalling on their cancelled runs.
    const work = workLedgerConfig().enabled
      ? await noteQueueItemsMerged(tx, {
          spaceId: actor.spaceId,
          keepRunId: keep.id,
          keepMessageIds: sourceIds(keep),
          mergedRunIds: otherIds,
          mergedMessageIds: others.flatMap(sourceIds),
        })
      : undefined;
    const event = await systemLine(tx, {
      ...scope,
      text: queueMergedNotice(ordered.length, taskTitle(brief)),
    });
    return {
      result: { ok: true, itemId: queueItemId({ kind: "task", id: keep.id }), basis },
      eventSeq: event.seq,
      cancelledRunIds: otherIds,
      ...(work ? { workstreamIds: work.workstreamIds } : {}),
    };
  });
  log("merge", target, done.result, {
    "queue.merge_items": runIds.length,
    "queue.merge_basis": done.result.ok ? done.result.basis : undefined,
    "queue.merge_model_basis": written?.basis,
    "queue.merge_ms": written?.ms,
  });
  return finish(deps, actor, target, done);
}

/** Start a waiting task now when the chat has a free slot; otherwise it becomes the next one. */
export async function runQueueItemNow(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  itemId: string,
): Promise<QueueMutation> {
  const runId = taskRef(itemId);
  const done = await inThreadLock(deps, target, async (tx): Promise<Committed> => {
    const { started } = await lockWaitingRuns(tx, target, actor, [runId]);
    if (started.length) return alreadyStarted([runId]);
    const thread = await tx.thread.findUnique({
      where: { id: target.threadId },
      select: { chatTasksSerial: true },
    });
    const working = await tx.run.count({
      where: {
        threadId: target.threadId,
        botId: target.botId,
        status: { in: ["leased", "running"] },
        trigger: { notIn: [TALK_RUN_TRIGGER, BACKGROUND_HELPER_TRIGGER] },
      },
    });
    // Fork (integration 1129): one at a time = in order; a task that waits on him is in front.
    const asked = thread?.chatTasksSerial
      ? await tx.run.count({
          where: {
            threadId: target.threadId,
            botId: target.botId,
            status: { in: ["waiting_input", "waiting_takeover"] },
            trigger: { notIn: [TALK_RUN_TRIGGER, BACKGROUND_HELPER_TRIGGER] },
          },
        })
      : 0;
    const line = await waitingLine(tx, target);
    await writeOrder(tx, reorderedQueue(line, runId, line.find((id) => id !== runId) ?? null));
    // No longer "after the work in flight": only the chat's capacity holds it now.
    await tx.run.updateMany({
      where: { id: runId, status: "queued", startedAt: null },
      data: { queueHeld: false, wakeAt: null },
    });
    const event = await queueChanged(tx, { spaceId: actor.spaceId, ...target });
    return {
      result: {
        ok: true,
        started: asked === 0 && working < chatCapacity(Boolean(thread?.chatTasksSerial)),
      },
      eventSeq: event.seq,
      wakeRunIds: [runId],
    };
  });
  log("run_now", target, done.result, {
    "queue.started": done.result.ok ? done.result.started : undefined,
  });
  return finish(deps, actor, target, done);
}

/** "Run my tasks one at a time, in order" for this chat. */
export async function setQueueOptions(
  deps: QueueDeps,
  actor: Actor,
  target: QueueTarget,
  input: { serial: boolean },
): Promise<void> {
  const seq = await inThreadLock(deps, target, async (tx) => {
    await tx.thread.update({
      where: { id: target.threadId },
      data: { chatTasksSerial: input.serial },
    });
    return (await queueChanged(tx, { spaceId: actor.spaceId, ...target })).seq;
  });
  getLogger().info("chat_queue.options", {
    "thread.id": target.threadId,
    "bot.id": target.botId,
    "queue.serial": input.serial,
  });
  await deps.events.notify(target.threadId, seq);
}

/**
 * "Send as queued", inside the send transaction: the message becomes a waiting task behind the
 * person's work in flight. No judge is asked (the person pressed the button), nothing is steered,
 * retired or stopped. Null when the person has no work in flight here: the send then starts it at
 * once, as any first message.
 */
export async function queueMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    actor: Pick<Actor, "userId" | "spaceId">;
    botId: string;
    threadId: string;
    message: { id: string };
    prompt: string;
    inFlight: number;
  },
): Promise<{ id: string; taskId: string; status: string; trigger: string; userId: string } | null> {
  if (input.inFlight <= 0) return null;
  const task = await tx.task.create({
    data: {
      spaceId: input.actor.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      userId: input.actor.userId,
      prompt: input.prompt,
      status: "queued",
    },
  });
  const run = await tx.run.create({
    data: {
      spaceId: input.actor.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      taskId: task.id,
      userId: input.actor.userId,
      status: "queued",
      trigger: "user",
      clientNonce: `queue:${input.message.id}`,
      sourceMessageId: input.message.id,
      chatTask: true,
      queueHeld: true,
    },
    select: { id: true, taskId: true, status: true, trigger: true, userId: true },
  });
  await tx.message.update({ where: { id: input.message.id }, data: { runId: run.id } });
  getLogger().info("chat_queue.queued", {
    "run.id": run.id,
    "thread.id": input.threadId,
    "bot.id": input.botId,
    "queue.in_flight": input.inFlight,
  });
  return run;
}
