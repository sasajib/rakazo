/**
 * Fork (integration 1129; FORK.md 1.45 + 1.48 + 1.49): the links between the work ledger, the chat
 * queue and briefs. The three features were built apart and left each other's ids as nullable TEXT
 * columns; this module is the one place that writes and reads across them:
 *
 *   - a queue item he removed drops its work item, and items he merged are closed as "merged
 *     into" the one that carries the merged task (without this the worker pass would call them
 *     stalled, because their waiting run was cancelled);
 *   - a brief and its work item name each other, and the item reads "waiting on owner: brief"
 *     while the brief (its approval, its directions, its budget) waits for him;
 *   - `ownerAttentionItems()` is the ONE read of what waits on him outside a question card:
 *     stalled work, parked workstreams, briefs and direction changes awaiting him. The owner inbox
 *     (FORK.md 1.46) ingests it.
 *
 * Nothing here reads what a message means: every link follows ids. It imports no sibling feature
 * module, so the ledger, the queue and the briefs can all call it.
 */
import { WORK_ITEM_LIVE_STATES, WORK_OWNER_NEED_PREFIX } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { workLedgerConfig } from "./config.js";

type Db = PrismaClient | Prisma.TransactionClient;

const LIVE = [...WORK_ITEM_LIVE_STATES] as string[];

/** Reason of a work item whose queue item he removed. */
export const QUEUE_REMOVED_REASON = "removed from the queue by him";
/**
 * Fork (FORK.md 1.56, live 1129e D15): the mark his Stop leaves on the work its runs carried, in
 * the stop's own transaction. The run-ended path reads it: his act, so the item is dropped
 * quietly (or done when the ending judge reads the run's reply as done), never stalled.
 */
export const RUN_STOPPED_BY_OWNER_REASON = "stopped by him";

/** He stopped these runs (the chat's Stop / a task's Stop): mark the live work they carried. */
export async function noteRunsStoppedByOwner(
  db: Db,
  input: { spaceId: string; runIds: readonly string[] },
): Promise<number> {
  if (!input.runIds.length) return 0;
  const runs = await db.run.findMany({
    where: { spaceId: input.spaceId, id: { in: [...input.runIds] } },
    select: { sourceMessageId: true },
  });
  const or = carriedBy(
    input.runIds,
    runs.flatMap((run) => (run.sourceMessageId ? [run.sourceMessageId] : [])),
  );
  if (!or.length) return 0;
  const changed = await db.workItem.updateMany({
    where: { spaceId: input.spaceId, state: { in: LIVE }, OR: or },
    data: { stateReason: RUN_STOPPED_BY_OWNER_REASON },
  });
  if (changed.count)
    getLogger().info("work.queue_linked", {
      "work.action": "stopped",
      "work.items": changed.count,
    });
  return changed.count;
}

/** Reason prefix of a work item whose queue item he merged into another one. */
export const WORK_MERGED_PREFIX = "merged into: ";
/** Reason prefix of a work item that waits for his answer on a brief card. */
export const BRIEF_WAIT_PREFIX = "waiting on owner: brief";

export interface LinkedWork {
  itemIds: string[];
  /** Workstreams whose counts changed: the caller refreshes them after its transaction. */
  workstreamIds: string[];
}

const NOTHING: LinkedWork = { itemIds: [], workstreamIds: [] };

function streamsOf(rows: ReadonlyArray<{ workstreamId: string | null }>): string[] {
  return [...new Set(rows.flatMap((row) => (row.workstreamId ? [row.workstreamId] : [])))];
}

async function closeMirrors(
  db: Db,
  rows: ReadonlyArray<{ scratchpadItemId: string | null }>,
): Promise<void> {
  const ids = rows.flatMap((row) => (row.scratchpadItemId ? [row.scratchpadItemId] : []));
  if (!ids.length) return;
  // The agent's mirror note of a closed item is closed too, so it starts no continuation.
  await db.scratchpadItem.updateMany({
    where: { id: { in: ids }, status: { in: ["open", "parked"] } },
    data: { status: "done" },
  });
}

const itemSelect = {
  id: true,
  title: true,
  state: true,
  runId: true,
  sourceMessageId: true,
  scratchpadItemId: true,
  workstreamId: true,
} as const;

function carriedBy(runIds: readonly string[], messageIds: readonly string[]) {
  return [
    ...(runIds.length ? [{ runId: { in: [...runIds] } }] : []),
    ...(messageIds.length ? [{ sourceMessageId: { in: [...messageIds] } }] : []),
  ];
}

// ---------------------------------------------------------------------------------------------
// Chat queue (1.48) -> work items (1.45)
// ---------------------------------------------------------------------------------------------

/**
 * He took a waiting task or an unread addition out of the queue: the work it stood for is dropped,
 * by him, so nobody is reminded of it and nothing is told. Runs in the queue change's transaction.
 */
export async function noteQueueItemsRemoved(
  db: Db,
  input: { spaceId: string; runIds?: readonly string[]; messageIds?: readonly string[] },
): Promise<LinkedWork> {
  const or = carriedBy(input.runIds ?? [], input.messageIds ?? []);
  if (!or.length) return NOTHING;
  const rows = await db.workItem.findMany({
    where: { spaceId: input.spaceId, state: { in: LIVE }, OR: or },
    select: itemSelect,
    take: 50,
  });
  if (!rows.length) return NOTHING;
  const now = new Date();
  await db.workItem.updateMany({
    where: { id: { in: rows.map((row) => row.id) }, state: { in: LIVE } },
    data: {
      state: "dropped",
      stateReason: QUEUE_REMOVED_REASON,
      closedAt: now,
      stalledAt: null,
      // His own act: there is nothing to tell him.
      stallToldAt: now,
    },
  });
  await closeMirrors(db, rows);
  getLogger().info("work.queue_linked", {
    "work.action": "removed",
    "work.items": rows.length,
  });
  return { itemIds: rows.map((row) => row.id), workstreamIds: streamsOf(rows) };
}

/**
 * He merged several waiting tasks into one. One item carries the merged task (the kept task's own,
 * else the earliest of the others, which moves to the kept run); every other item is closed as
 * merged into it. The run that does the merged task is judged against all the merged requests
 * (`mergedRequestIds`), so a request that was merged away is still answered for.
 */
export async function noteQueueItemsMerged(
  db: Db,
  input: {
    spaceId: string;
    keepRunId: string;
    /** The kept task's own source messages, before the merge. */
    keepMessageIds: readonly string[];
    mergedRunIds: readonly string[];
    mergedMessageIds: readonly string[];
  },
): Promise<LinkedWork & { keptItemId: string | null }> {
  const mine = await db.workItem.findMany({
    where: {
      spaceId: input.spaceId,
      state: { in: LIVE },
      OR: carriedBy([input.keepRunId], input.keepMessageIds),
    },
    orderBy: { createdAt: "asc" },
    select: itemSelect,
    take: 20,
  });
  const awayWhere = carriedBy(input.mergedRunIds, input.mergedMessageIds);
  const away = awayWhere.length
    ? await db.workItem.findMany({
        where: {
          spaceId: input.spaceId,
          state: { in: LIVE },
          OR: awayWhere,
          id: { notIn: mine.map((row) => row.id) },
        },
        orderBy: { createdAt: "asc" },
        select: itemSelect,
        take: 50,
      })
    : [];
  if (!away.length) return { ...NOTHING, keptItemId: mine[0]?.id ?? null };
  const kept = mine[0] ?? away[0]!;
  const closing = away.filter((row) => row.id !== kept.id);
  const now = new Date();
  await db.workItem.updateMany({
    where: { id: kept.id },
    data: {
      runId: input.keepRunId,
      lastProgressAt: now,
      lastProgressNote: `merged with ${closing.length || away.length} other request(s) in the queue`,
    },
  });
  if (closing.length) {
    await db.workItem.updateMany({
      where: { id: { in: closing.map((row) => row.id) }, state: { in: LIVE } },
      data: {
        state: "dropped",
        stateReason: `${WORK_MERGED_PREFIX}${kept.title}`.slice(0, 300),
        // Points at the task that now does this request.
        runId: input.keepRunId,
        closedAt: now,
        stalledAt: null,
        stallToldAt: now,
      },
    });
    await closeMirrors(db, closing);
  }
  getLogger().info("work.queue_linked", {
    "work.action": "merged",
    "work.items": closing.length,
    "work.kept_item_id": kept.id,
  });
  return {
    itemIds: closing.map((row) => row.id),
    workstreamIds: streamsOf([kept, ...closing]),
    keptItemId: kept.id,
  };
}

/**
 * The messages whose requests a work item answers for: its own, plus every message merged into
 * the queued task that carries it. Empty = the item's own message only.
 */
export async function mergedRequestIds(
  db: Db,
  item: { runId: string | null; sourceMessageId: string | null },
): Promise<string[]> {
  if (!item.runId || !item.sourceMessageId) return [];
  const run = await db.run.findUnique({
    where: { id: item.runId },
    select: { queueSourceMessageIds: true },
  });
  const ids = run?.queueSourceMessageIds ?? [];
  return ids.length > 1 && ids.includes(item.sourceMessageId) ? ids : [];
}

// ---------------------------------------------------------------------------------------------
// Briefs (1.49) <-> work items (1.45)
// ---------------------------------------------------------------------------------------------

export type BriefWait = "brief" | "directions" | "budget";

export function briefWaitReason(on: BriefWait): string {
  return on === "brief"
    ? BRIEF_WAIT_PREFIX
    : on === "directions"
      ? `${BRIEF_WAIT_PREFIX} (pick a direction)`
      : `${BRIEF_WAIT_PREFIX} (budget spent: continue or stop)`;
}

interface BriefWaitFacts {
  state: string;
  skipped: boolean;
  stage: string;
  directionsMessageId: string | null;
  pickedDirection: string | null;
  ownerReference: string | null;
  budgetAskedAt: Date | null;
  budgetStoppedAt: Date | null;
}

/** Which answer of his a brief waits for, if any (a tap, a typed or a spoken answer). */
export function briefAwaits(row: BriefWaitFacts): BriefWait | undefined {
  if (row.state === "superseded" || row.stage === "done") return undefined;
  if (row.state === "draft") return row.skipped ? undefined : "brief";
  if (
    row.stage === "options" &&
    row.directionsMessageId &&
    !row.pickedDirection &&
    !row.ownerReference
  )
    return "directions";
  if (row.budgetAskedAt && !row.budgetStoppedAt) return "budget";
  return undefined;
}

/** The same rule in SQL, over the `briefs` table aliased `b`. */
const BRIEF_AWAITS_SQL = `b."state" <> 'superseded' AND b."stage" <> 'done' AND (
    (b."state" = 'draft' AND NOT b."skipped")
    OR (b."state" <> 'draft' AND b."stage" = 'options' AND b."directionsMessageId" IS NOT NULL
        AND b."pickedDirection" IS NULL AND b."ownerReference" IS NULL)
    OR (b."state" <> 'draft' AND b."budgetAskedAt" IS NOT NULL AND b."budgetStoppedAt" IS NULL))`;

/**
 * Fork (FORK.md 1.57, live D19): the brief of this agent's chat that waits on the owner now (his
 * approval, his pick of a direction, or his budget answer), if any. Its card is the one place
 * he answers that step; a question of the same step from the agent is merged into it.
 */
export async function briefAwaitingOwnerIn(
  db: Db,
  input: { spaceId: string; threadId: string; botId: string },
): Promise<{ id: string; inboxItemId: string | null } | undefined> {
  try {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; inboxItemId: string | null }>>(
      `SELECT b."id", b."inboxItemId" FROM "briefs" b
       WHERE b."spaceId" = $1 AND b."threadId" = $2 AND b."botId" = $3 AND ${BRIEF_AWAITS_SQL}
       ORDER BY b."updatedAt" DESC LIMIT 1`,
      input.spaceId,
      input.threadId,
      input.botId,
    );
    return rows[0];
  } catch {
    return undefined;
  }
}

type BriefLinkRow = BriefWaitFacts & {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  title: string;
  workItemId: string | null;
  inboxItemId: string | null;
  updatedAt: Date;
};

const BRIEF_LINK_COLUMNS = `b."id", b."spaceId", b."botId", b."userId", b."threadId", b."title",
  b."workItemId", b."inboxItemId", b."updatedAt", b."state", b."skipped", b."stage",
  b."directionsMessageId", b."pickedDirection", b."ownerReference", b."budgetAskedAt",
  b."budgetStoppedAt"`;

/**
 * A brief was written: find the work item it is the brief OF (the item of the message that
 * started the work, else the one the writing run carries) and make the two name each other.
 * Returns the item's id, or null when the ledger holds none (yet: see `linkWorkItemToBrief`).
 */
export async function linkBriefToWork(
  db: Db,
  brief: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    runId: string | null;
    sourceMessageId: string | null;
    workItemId: string | null;
  },
): Promise<string | null> {
  let itemId = brief.workItemId;
  if (!itemId) {
    const where = carriedBy(
      brief.runId ? [brief.runId] : [],
      brief.sourceMessageId ? [brief.sourceMessageId] : [],
    );
    if (!where.length) return null;
    const rows = await db.workItem.findMany({
      where: {
        spaceId: brief.spaceId,
        threadId: brief.threadId,
        ownerBotId: brief.botId,
        state: { in: LIVE },
        OR: where,
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, sourceMessageId: true },
      take: 8,
    });
    // The message that asked for the work names it best; else the oldest item the run carries.
    itemId =
      (rows.find((row) => row.sourceMessageId === brief.sourceMessageId) ?? rows[0])?.id ?? null;
    if (!itemId) return null;
  }
  // Also for a revision, which starts from the earlier version's item.
  await db.$executeRawUnsafe(
    `UPDATE "briefs" SET "workItemId" = $2 WHERE "id" = $1 AND "workItemId" IS DISTINCT FROM $2`,
    brief.id,
    itemId,
  );
  // The newest version of a brief is the one the item names.
  await db.workItem.updateMany({ where: { id: itemId }, data: { briefId: brief.id } });
  getLogger().info("work.brief_linked", { "work.item_id": itemId, "brief.id": brief.id });
  return itemId;
}

/**
 * A work item was created after its brief (the intake judge answered late): link the two.
 * Returns the brief and what it waits for, so the caller can refresh its card.
 */
export async function linkWorkItemToBrief(
  db: Db,
  item: { id: string; spaceId: string; sourceMessageId: string | null; runId: string | null },
): Promise<{ briefId: string; awaits: BriefWait | undefined } | undefined> {
  if (!item.sourceMessageId && !item.runId) return undefined;
  const rows = await db.$queryRawUnsafe<BriefLinkRow[]>(
    `SELECT ${BRIEF_LINK_COLUMNS} FROM "briefs" b
     WHERE b."spaceId" = $1 AND b."workItemId" IS NULL AND b."state" <> 'superseded'
       AND (($2::text IS NOT NULL AND b."sourceMessageId" = $2)
         OR ($3::text IS NOT NULL AND b."runIds" @> to_jsonb($3::text)))
     ORDER BY b."createdAt" DESC LIMIT 1`,
    item.spaceId,
    item.sourceMessageId,
    item.runId,
  );
  const brief = rows[0];
  if (!brief) return undefined;
  await db.$executeRawUnsafe(
    `UPDATE "briefs" SET "workItemId" = $2 WHERE "id" = $1 AND "workItemId" IS NULL`,
    brief.id,
    item.id,
  );
  await db.workItem.updateMany({ where: { id: item.id }, data: { briefId: brief.id } });
  const awaits = briefAwaits(brief);
  if (awaits) await noteBriefWaiting(db, { workItemId: item.id, on: awaits });
  getLogger().info("work.brief_linked", { "work.item_id": item.id, "brief.id": brief.id });
  return { briefId: brief.id, awaits };
}

/** The brief's card went to him: its work item waits on the owner, and says for what. */
export async function noteBriefWaiting(
  db: Db,
  input: { workItemId: string | null | undefined; on: BriefWait },
): Promise<boolean> {
  if (!input.workItemId) return false;
  const changed = await db.workItem.updateMany({
    where: { id: input.workItemId, state: { in: LIVE } },
    data: { state: "waiting_on_owner", stateReason: briefWaitReason(input.on), stalledAt: null },
  });
  return changed.count > 0;
}

/**
 * He answered the brief's card (approve, skip, a pick, the budget): the item no longer waits on
 * him. The run his answer starts takes it up (`noteBriefRun`); until then it is open.
 */
export async function noteBriefAnswered(
  db: Db,
  input: { workItemId: string | null | undefined; stopped?: boolean | undefined },
): Promise<boolean> {
  if (!input.workItemId) return false;
  const now = new Date();
  const changed = await db.workItem.updateMany({
    where: {
      id: input.workItemId,
      state: "waiting_on_owner",
      stateReason: { startsWith: BRIEF_WAIT_PREFIX },
    },
    data: input.stopped
      ? {
          state: "dropped",
          stateReason: "stopped by him on the brief's budget card",
          closedAt: now,
          stallToldAt: now,
        }
      : { state: "open", stateReason: "he answered the brief", lastProgressAt: now },
  });
  return changed.count > 0;
}

/**
 * A run of the brief's own chat works under these briefs: it carries their work items from here,
 * so its ending is what moves them (the run that wrote the brief has usually ended by then).
 */
export async function noteBriefRun(
  db: Db,
  input: {
    workItemIds: ReadonlyArray<string | null | undefined>;
    run: { id: string; threadId: string; botId: string };
  },
): Promise<number> {
  const ids = [...new Set(input.workItemIds.flatMap((id) => (id ? [id] : [])))];
  if (!ids.length) return 0;
  const carried = await db.workItem.updateMany({
    where: {
      id: { in: ids },
      threadId: input.run.threadId,
      ownerBotId: input.run.botId,
      state: { in: LIVE },
      NOT: { runId: input.run.id },
    },
    data: { runId: input.run.id },
  });
  // Waiting on him was for the card he has now answered; a card still open keeps the state.
  await db.workItem.updateMany({
    where: {
      id: { in: ids },
      runId: input.run.id,
      state: "open",
      stateReason: "he answered the brief",
    },
    data: { state: "working", stateReason: null, lastProgressAt: new Date() },
  });
  return carried.count;
}

/**
 * The reason line of an item that waits on him because a brief of it does. undefined = no brief of
 * this item awaits him. Never throws (a ledger without the briefs table reads as "no brief").
 */
export async function briefWaitReasonOf(
  db: Db,
  item: { id: string; briefId?: string | null | undefined },
): Promise<string | undefined> {
  try {
    const rows = await db.$queryRawUnsafe<BriefLinkRow[]>(
      `SELECT ${BRIEF_LINK_COLUMNS} FROM "briefs" b
       WHERE (b."workItemId" = $1 OR b."id" = $2) AND ${BRIEF_AWAITS_SQL}
       ORDER BY b."updatedAt" DESC LIMIT 1`,
      item.id,
      item.briefId ?? "",
    );
    const awaits = rows[0] ? briefAwaits(rows[0]) : undefined;
    return awaits ? briefWaitReason(awaits) : undefined;
  } catch (error) {
    getLogger().warn("work.brief_wait_failed", { "work.item_id": item.id, error: String(error) });
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// What waits on him, in one read
// ---------------------------------------------------------------------------------------------

export type OwnerAttentionKind =
  | "stalled_work"
  /** Fork (FORK.md 1.54): work that waits on him for one thing the ending judge named. */
  | "owner_need"
  | "parked_workstream"
  | "brief_awaiting_owner"
  | "direction_change_awaiting_owner";

export interface OwnerAttentionItem {
  /** Stable across reads: `<kind>:<row id>`. An inbox dedupes on it. */
  key: string;
  kind: OwnerAttentionKind;
  /** The row's id in its own table (work_items, workstreams, briefs, direction_changes). */
  refId: string;
  title: string;
  /** Why it waits, in plain words. */
  reason: string;
  /** Since when (ISO). */
  since: string;
  botId: string | null;
  threadId: string | null;
  userId: string;
  workItemId: string | null;
  workstreamId: string | null;
  briefId: string | null;
  /** The owner inbox item already made for it, when one is linked. */
  inboxItemId: string | null;
  /** What he can do about it, as the features name their own actions. */
  actions: string[];
}

export interface OwnerAttentionInput {
  spaceId: string;
  /** The person whose work it is; omitted = everyone's in the Space. */
  userId?: string | undefined;
  /**
   * Also what he put aside himself (an item or workstream he parked). Off by default: his own
   * decision is nothing to bring back to him.
   */
  includeParkedByOwner?: boolean | undefined;
  /**
   * Fork (FORK.md 1.57, live D18): also the workstreams the cap parked. Off by default: parking
   * to stay under the cap is bookkeeping (the Work page shows it), not something waiting on him,
   * so it files no inbox card and no digest entry by itself.
   */
  includeCapParked?: boolean | undefined;
  limit?: number | undefined;
}

const PARKED_BY_HIM = "parked by him";

/**
 * Everything that waits on the owner outside a question card, newest first: work that stalled, a
 * workstream the platform parked, a brief that waits for his approval, his pick or his budget
 * answer, and a change of direction that waits for his choice. Read-only. The caller sets the
 * tenant context (as for every ledger read); `spaceId` is filtered here as well.
 */
export async function ownerAttentionItems(
  db: Db,
  input: OwnerAttentionInput,
): Promise<OwnerAttentionItem[]> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 100));
  const mine = input.userId ? { userId: input.userId } : {};
  const [stalled, needs, parked, briefs, changes] = await Promise.all([
    db.workItem.findMany({
      where: {
        spaceId: input.spaceId,
        ...mine,
        state: "stalled",
        judgeBasis: { not: "unjudged" },
        ...(input.includeParkedByOwner ? {} : { NOT: { stateReason: PARKED_BY_HIM } }),
      },
      orderBy: [{ stalledAt: "desc" }, { id: "asc" }],
      take: limit,
    }),
    db.workItem.findMany({
      where: {
        spaceId: input.spaceId,
        ...mine,
        state: "waiting_on_owner",
        stateReason: { startsWith: WORK_OWNER_NEED_PREFIX },
      },
      orderBy: [{ lastProgressAt: "desc" }, { id: "asc" }],
      take: limit,
    }),
    input.includeCapParked || input.includeParkedByOwner
      ? db.workstream.findMany({
          where: {
            spaceId: input.spaceId,
            ...mine,
            state: "parked",
            // Parked from the Work page carries no reason or his own; the cap's parking names itself.
            ...(input.includeParkedByOwner ? {} : { stateReason: { startsWith: "parked when " } }),
          },
          orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
          take: limit,
        })
      : Promise.resolve([]),
    db
      .$queryRawUnsafe<BriefLinkRow[]>(
        `SELECT ${BRIEF_LINK_COLUMNS} FROM "briefs" b
         WHERE b."spaceId" = $1 AND ($2::text IS NULL OR b."userId" = $2) AND ${BRIEF_AWAITS_SQL}
         ORDER BY b."updatedAt" DESC LIMIT ${limit}`,
        input.spaceId,
        input.userId ?? null,
      )
      .catch(() => [] as BriefLinkRow[]),
    db
      .$queryRawUnsafe<
        Array<{
          id: string;
          botId: string;
          userId: string;
          threadId: string;
          statement: string;
          inboxItemId: string | null;
          createdAt: Date;
        }>
      >(
        `SELECT "id", "botId", "userId", "threadId", "statement", "inboxItemId", "createdAt"
         FROM "direction_changes"
         WHERE "spaceId" = $1 AND ($2::text IS NULL OR "userId" = $2) AND "status" = 'pending'
           AND "messageId" IS NOT NULL
         ORDER BY "createdAt" DESC LIMIT ${limit}`,
        input.spaceId,
        input.userId ?? null,
      )
      .catch(() => []),
  ]);
  const items: OwnerAttentionItem[] = [
    ...stalled.map(
      (row): OwnerAttentionItem => ({
        key: `stalled_work:${row.id}`,
        kind: "stalled_work",
        refId: row.id,
        title: row.title,
        reason: row.stateReason ?? "nobody moved it",
        since: (row.stalledAt ?? row.lastProgressAt).toISOString(),
        botId: row.ownerBotId,
        threadId: row.threadId,
        userId: row.userId,
        workItemId: row.id,
        workstreamId: row.workstreamId,
        briefId: row.briefId,
        inboxItemId: row.inboxItemId,
        actions: ["reopen", "reassign", "done", "drop"],
      }),
    ),
    ...needs.map(
      (row): OwnerAttentionItem => ({
        key: `owner_need:${row.id}`,
        kind: "owner_need",
        refId: row.id,
        title: row.title,
        reason: (row.stateReason ?? "").slice(WORK_OWNER_NEED_PREFIX.length) || row.title,
        // The note's change the need was read from (not updatedAt: linking the inbox item
        // back touches the row); a need read from a later change is a new thing to answer.
        since: row.lastProgressAt.toISOString(),
        botId: row.ownerBotId,
        threadId: row.threadId,
        userId: row.userId,
        workItemId: row.id,
        workstreamId: row.workstreamId,
        briefId: row.briefId,
        inboxItemId: row.inboxItemId,
        actions: ["reopen", "done", "drop"],
      }),
    ),
    ...parked.map(
      (row): OwnerAttentionItem => ({
        key: `parked_workstream:${row.id}`,
        kind: "parked_workstream",
        refId: row.id,
        title: row.title,
        reason: row.stateReason ?? "parked",
        since: row.updatedAt.toISOString(),
        botId: row.ownerBotId,
        threadId: null,
        userId: row.userId,
        workItemId: null,
        workstreamId: row.id,
        briefId: row.briefId,
        inboxItemId: null,
        actions: ["now", "dropped"],
      }),
    ),
    ...briefs.flatMap((row): OwnerAttentionItem[] => {
      const awaits = briefAwaits(row);
      if (!awaits) return [];
      return [
        {
          key: `brief_awaiting_owner:${row.id}`,
          kind: "brief_awaiting_owner",
          refId: row.id,
          title: row.title,
          reason: briefWaitReason(awaits),
          since: new Date(row.updatedAt).toISOString(),
          botId: row.botId,
          threadId: row.threadId,
          userId: row.userId,
          workItemId: row.workItemId,
          workstreamId: null,
          briefId: row.id,
          inboxItemId: row.inboxItemId,
          actions:
            awaits === "brief"
              ? ["approve", "change", "skip"]
              : awaits === "directions"
                ? ["pick", "own_reference"]
                : ["continue", "stop"],
        },
      ];
    }),
    ...changes.map(
      (row): OwnerAttentionItem => ({
        key: `direction_change_awaiting_owner:${row.id}`,
        kind: "direction_change_awaiting_owner",
        refId: row.id,
        title: row.statement.slice(0, 240),
        reason: "a change of direction waits for his choice per affected work",
        since: new Date(row.createdAt).toISOString(),
        botId: row.botId,
        threadId: row.threadId,
        userId: row.userId,
        workItemId: null,
        workstreamId: null,
        briefId: null,
        inboxItemId: row.inboxItemId,
        actions: ["apply", "not_a_change"],
      }),
    ),
  ];
  return items.sort((a, b) => b.since.localeCompare(a.since)).slice(0, limit);
}

// --- Integration 1129 part 2 (FORK.md 1.51): decisions, inbox items and files name the work ----

/**
 * The one tracked work item a run carries (its `runId`), newest first when it carries several.
 * Undefined when the ledger is off, the run carries none, or the read fails: a link is never
 * worth a failed decision.
 */
export async function workItemIdOfRun(db: Db, runId: string): Promise<string | undefined> {
  if (!workLedgerConfig().enabled) return undefined;
  try {
    const row = await db.workItem.findFirst({
      where: { runId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      select: { id: true },
    });
    return row?.id;
  } catch {
    return undefined;
  }
}

/**
 * Files attached to a run's reply after the reply was out (the auto-attach, 1.47): each names
 * the work item the run carried, and the item lists them with its result. With several items on
 * one run, the one whose result this reply is; with none of them reported yet, the newest.
 */
export async function linkRunArtifactsToWork(
  db: Db,
  input: { runId: string; messageId: string; artifactIds: readonly string[] },
): Promise<string | undefined> {
  if (!workLedgerConfig().enabled || input.artifactIds.length === 0) return undefined;
  const items = await db.workItem.findMany({
    where: { runId: input.runId },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { id: true, resultMessageId: true, resultArtifactIds: true },
  });
  const item = items.find((row) => row.resultMessageId === input.messageId) ?? items[0];
  if (!item) return undefined;
  await db.artifact.updateMany({
    where: { id: { in: [...input.artifactIds] }, workItemId: null },
    data: { workItemId: item.id },
  });
  const ids = [...new Set([...item.resultArtifactIds, ...input.artifactIds])];
  if (ids.length !== item.resultArtifactIds.length)
    await db.workItem.update({ where: { id: item.id }, data: { resultArtifactIds: ids } });
  getLogger().info("work.files_linked", {
    "work.item": item.id,
    "run.id": input.runId,
    "work.files": input.artifactIds.length,
  });
  return item.id;
}
