/**
 * Fork (FORK.md 1.45): reading and changing the work ledger, shared by the owner's procedures
 * (`work/*`, `workstreams/*`), the agents' two tools (`work_list`, `work_update`) and the backfill.
 */
import type { WorkDelegation, WorkItemState, WorkstreamState } from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  decideWorkEnding,
  TALK_RUN_TRIGGER,
  WORK_ITEM_LIVE_STATES,
  WORK_ITEM_STATES,
  WORKSTREAM_STATES,
  WORKSTREAM_WAITING,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { workLedgerConfig } from "./config.js";
import type { WorkLedgerDeps } from "./ledger.js";
import {
  AGENT_DONE_REASON,
  judgeItemEnding,
  recordWorkFromMessage,
  refreshWorkstream,
  textOfBlocks,
} from "./ledger.js";

const LIVE = [...WORK_ITEM_LIVE_STATES] as string[];

export interface WorkItemView {
  id: string;
  title: string;
  state: WorkItemState;
  stateReason: string | null;
  kind: string;
  ownerBotId: string;
  threadId: string | null;
  sourceMessageId: string | null;
  sourceKind: string;
  runId: string | null;
  delegations: WorkDelegation[];
  lastProgressAt: string;
  lastProgressNote: string | null;
  resultMessageId: string | null;
  resultArtifactIds: string[];
  workstreamId: string | null;
  nudges: number;
  stalledAt: string | null;
  closedAt: string | null;
  createdAt: string;
  decisionId: string | null;
  inboxItemId: string | null;
  briefId: string | null;
}

type ItemRow = Awaited<ReturnType<PrismaClient["workItem"]["findMany"]>>[number];

export function workItemView(row: ItemRow): WorkItemView {
  return {
    id: row.id,
    title: row.title,
    state: ((WORK_ITEM_STATES as readonly string[]).includes(row.state)
      ? row.state
      : "open") as WorkItemState,
    stateReason: row.stateReason,
    kind: row.kind,
    ownerBotId: row.ownerBotId,
    threadId: row.threadId,
    sourceMessageId: row.sourceMessageId,
    sourceKind: row.sourceKind,
    runId: row.runId,
    delegations: (Array.isArray(row.delegations)
      ? row.delegations
      : []) as unknown as WorkDelegation[],
    lastProgressAt: row.lastProgressAt.toISOString(),
    lastProgressNote: row.lastProgressNote,
    resultMessageId: row.resultMessageId,
    resultArtifactIds: row.resultArtifactIds,
    workstreamId: row.workstreamId,
    nudges: row.nudges,
    stalledAt: row.stalledAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    decisionId: row.decisionId,
    inboxItemId: row.inboxItemId,
    briefId: row.briefId,
  };
}

export interface WorkstreamView {
  id: string;
  title: string;
  state: WorkstreamState;
  stateReason: string | null;
  ownerBotId: string | null;
  nextStep: string | null;
  waitingOn: string;
  lastProgressAt: string;
  lastProgressNote: string | null;
  closedAt: string | null;
  createdAt: string;
  openItems: number;
  doneItems: number;
  briefId: string | null;
}

export interface WorkListInput {
  spaceId: string;
  /** The person whose work it is; omitted = everyone's in the Space (agents' tools). */
  userId?: string | undefined;
  states?: readonly string[] | undefined;
  /** Only work that is still to do (the live states). */
  open?: boolean | undefined;
  botId?: string | undefined;
  threadId?: string | undefined;
  workstreamId?: string | undefined;
  limit?: number | undefined;
}

export async function listWork(
  prisma: PrismaClient,
  input: WorkListInput,
): Promise<WorkItemView[]> {
  const states = input.states?.length ? [...input.states] : input.open ? LIVE : undefined;
  const rows = await prisma.workItem.findMany({
    where: {
      spaceId: input.spaceId,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(states ? { state: { in: states } } : {}),
      ...(input.botId ? { ownerBotId: input.botId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.workstreamId ? { workstreamId: input.workstreamId } : {}),
      // A message the judge has not read yet is not shown as work until it has (or gave up).
      judgeBasis: { not: "unjudged" },
    },
    orderBy: [{ lastProgressAt: "desc" }, { id: "asc" }],
    take: Math.min(500, Math.max(1, input.limit ?? 200)),
  });
  return rows.map(workItemView);
}

export async function getWork(
  prisma: PrismaClient,
  input: { spaceId: string; id: string; userId?: string | undefined },
): Promise<(WorkItemView & { request: string }) | null> {
  const row = await prisma.workItem.findFirst({
    where: {
      id: input.id,
      spaceId: input.spaceId,
      ...(input.userId ? { userId: input.userId } : {}),
    },
  });
  if (!row) return null;
  const source = row.sourceMessageId
    ? await prisma.message.findUnique({
        where: { id: row.sourceMessageId },
        select: { id: true, blocks: true },
      })
    : null;
  return {
    ...workItemView(row),
    request: source ? textOfBlocks(storedMessageBlocks(source)).slice(0, 4_000) : "",
  };
}

export async function listWorkstreams(
  prisma: PrismaClient,
  input: { spaceId: string; userId?: string | undefined; states?: readonly string[] | undefined },
): Promise<WorkstreamView[]> {
  const rows = await prisma.workstream.findMany({
    where: {
      spaceId: input.spaceId,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.states?.length ? { state: { in: [...input.states] } } : {}),
    },
    orderBy: [{ lastProgressAt: "desc" }, { id: "asc" }],
    take: 300,
  });
  const counts = rows.length
    ? await prisma.workItem.groupBy({
        by: ["workstreamId", "state"],
        where: { workstreamId: { in: rows.map((row) => row.id) } },
        _count: { _all: true },
      })
    : [];
  return rows.map((row) => {
    const own = counts.filter((count) => count.workstreamId === row.id);
    const sum = (pick: (state: string) => boolean) =>
      own
        .filter((count) => pick(count.state))
        .reduce((total, count) => total + count._count._all, 0);
    return {
      id: row.id,
      title: row.title,
      state: ((WORKSTREAM_STATES as readonly string[]).includes(row.state)
        ? row.state
        : "now") as WorkstreamState,
      stateReason: row.stateReason,
      ownerBotId: row.ownerBotId,
      nextStep: row.nextStep,
      waitingOn: row.waitingOn,
      lastProgressAt: row.lastProgressAt.toISOString(),
      lastProgressNote: row.lastProgressNote,
      closedAt: row.closedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      openItems: sum((state) => LIVE.includes(state)),
      doneItems: sum((state) => state.startsWith("done")),
      briefId: row.briefId,
    };
  });
}

/** Counts for a badge, and the stalled items the owner's inbox (worker D) picks up. */
export async function workSummary(
  prisma: PrismaClient,
  input: { spaceId: string; userId?: string | undefined },
) {
  const where = {
    spaceId: input.spaceId,
    ...(input.userId ? { userId: input.userId } : {}),
    judgeBasis: { not: "unjudged" },
  };
  const [counts, stalled, streams] = await Promise.all([
    prisma.workItem.groupBy({ by: ["state"], where, _count: { _all: true } }),
    prisma.workItem.findMany({
      where: { ...where, state: "stalled" },
      orderBy: { stalledAt: "desc" },
      take: 50,
      select: {
        id: true,
        title: true,
        stateReason: true,
        stalledAt: true,
        ownerBotId: true,
        threadId: true,
        inboxItemId: true,
        workstreamId: true,
      },
    }),
    prisma.workstream.count({
      where: {
        spaceId: input.spaceId,
        ...(input.userId ? { userId: input.userId } : {}),
        state: "now",
      },
    }),
  ]);
  const of = (state: string) => counts.find((count) => count.state === state)?._count._all ?? 0;
  return {
    open: of("open"),
    working: of("working"),
    waitingOnOwner: of("waiting_on_owner"),
    waitingOnAgent: of("waiting_on_agent"),
    stalledCount: of("stalled"),
    doneUntold: of("done_untold"),
    doneTold: of("done_told"),
    dropped: of("dropped"),
    workstreamsNow: streams,
    stalled: stalled.map((row) => ({ ...row, stalledAt: row.stalledAt?.toISOString() ?? null })),
  };
}

export type WorkChange =
  /** Not wanted any more. */
  | { action: "drop"; reason?: string | undefined }
  /** Kept, but nobody works on it and nobody is reminded. */
  | { action: "park"; reason?: string | undefined }
  /** Live again; the caller sends it to its agent. */
  | { action: "reopen" }
  /** Another agent owns it now; the caller sends it to that agent. */
  | { action: "reassign"; botId: string; threadId?: string | undefined; runId?: string | undefined }
  /** He confirms it is finished and he knows. */
  | { action: "done" }
  /** An agent's own report: where it stands. */
  | {
      action: "progress";
      state?: "working" | "waiting_on_owner" | "waiting_on_agent" | "done" | "dropped" | undefined;
      note?: string | undefined;
      reason?: string | undefined;
      runId?: string | undefined;
    }
  | {
      action: "link";
      workstreamId?: string | null;
      decisionId?: string | null;
      inboxItemId?: string | null;
      briefId?: string | null;
    }
  | { action: "retitle"; title: string };

const cut = (text: string | undefined, max: number) =>
  text?.replace(/\s+/g, " ").trim().slice(0, max) || undefined;

/** Apply one change to an item. Returns the item, or null when it is not there. */
export async function updateWork(
  prisma: PrismaClient,
  input: { spaceId: string; id: string; userId?: string | undefined; by: "owner" | "agent" },
  change: WorkChange,
): Promise<WorkItemView | null> {
  const row = await prisma.workItem.findFirst({
    where: {
      id: input.id,
      spaceId: input.spaceId,
      ...(input.userId ? { userId: input.userId } : {}),
    },
  });
  if (!row) return null;
  const now = new Date();
  let data: Prisma.WorkItemUpdateInput;
  switch (change.action) {
    case "drop":
      data = {
        state: "dropped",
        stateReason:
          cut(change.reason, 300) ??
          (input.by === "owner" ? "dropped by him" : "dropped by the agent"),
        closedAt: now,
        // Dropped by an agent is something he must be able to see: it shows as stalled-told.
        stallToldAt: now,
      };
      break;
    case "park":
      data = {
        state: "stalled",
        stateReason: cut(change.reason, 300) ?? "parked by him",
        stalledAt: now,
        // His own decision: nothing to tell him, and the stall watch leaves it alone.
        stallToldAt: now,
      };
      break;
    case "reopen":
      data = {
        state: "open",
        stateReason: "reopened by him",
        closedAt: null,
        stalledAt: null,
        stallToldAt: null,
        nudges: 0,
        lastProgressAt: now,
      };
      break;
    case "reassign":
      data = {
        ownerBotId: change.botId,
        ...(change.threadId ? { threadId: change.threadId } : {}),
        runId: change.runId ?? null,
        state: change.runId ? "working" : "open",
        stateReason: "reassigned by him",
        closedAt: null,
        stalledAt: null,
        stallToldAt: null,
        nudges: 0,
        lastProgressAt: now,
        lastProgressNote: "sent to another agent",
        scratchpadItemId: null,
      };
      break;
    case "done":
      data = {
        state: "done_told",
        stateReason: "confirmed by him",
        closedAt: row.closedAt ?? now,
        lastProgressAt: now,
      };
      break;
    case "progress": {
      const note = cut(change.note, 300);
      // An agent's "done" is its own word, not a report he read: it ends as done, not yet told,
      // and the run's final reply (the ending judge) is what makes it told.
      const state =
        change.state === "done"
          ? "done_untold"
          : change.state === "dropped"
            ? "dropped"
            : change.state;
      if (change.state === "dropped" && !cut(change.reason, 300))
        throw new WorkChangeError("A reason is needed to drop an item.");
      data = {
        ...(state ? { state } : {}),
        ...(state
          ? {
              stateReason:
                change.state === "done" ? AGENT_DONE_REASON : (cut(change.reason, 300) ?? null),
            }
          : {}),
        ...(note ? { lastProgressNote: note } : {}),
        lastProgressAt: now,
        ...(change.runId ? { runId: change.runId } : {}),
        ...(state === "done_untold" || state === "dropped" ? { closedAt: now } : {}),
        ...(state === "dropped" ? { stallToldAt: null } : {}),
        ...(state && LIVE.includes(state) ? { closedAt: null, stalledAt: null } : {}),
      };
      break;
    }
    case "link":
      data = {
        ...(change.workstreamId !== undefined ? { workstreamId: change.workstreamId } : {}),
        ...(change.decisionId !== undefined ? { decisionId: change.decisionId } : {}),
        ...(change.inboxItemId !== undefined ? { inboxItemId: change.inboxItemId } : {}),
        ...(change.briefId !== undefined ? { briefId: change.briefId } : {}),
      };
      break;
    case "retitle":
      data = { title: cut(change.title, 140) ?? row.title };
      break;
  }
  const updated = await prisma.workItem.update({ where: { id: row.id }, data });
  // The agent's mirror note follows an item that ended, so it starts no continuation.
  if (row.scratchpadItemId && ["dropped", "done_told", "done_untold"].includes(updated.state))
    await prisma.scratchpadItem
      .updateMany({
        where: { id: row.scratchpadItemId, status: { in: ["open", "parked"] } },
        data: { status: "done" },
      })
      .catch(() => undefined);
  getLogger().info("work.item_changed", {
    "work.item_id": row.id,
    "work.by": input.by,
    "work.action": change.action,
    "work.from": row.state,
    "work.state": updated.state,
  });
  await refreshWorkstream(prisma, row.workstreamId).catch(() => undefined);
  if (updated.workstreamId !== row.workstreamId)
    await refreshWorkstream(prisma, updated.workstreamId).catch(() => undefined);
  return workItemView(updated);
}

export class WorkChangeError extends Error {}

export async function updateWorkstream(
  prisma: PrismaClient,
  input: { spaceId: string; id: string; userId?: string | undefined },
  change: {
    state?: string | undefined;
    title?: string | undefined;
    nextStep?: string | null | undefined;
    waitingOn?: string | undefined;
    ownerBotId?: string | undefined;
    reason?: string | undefined;
  },
): Promise<boolean> {
  if (change.state && !(WORKSTREAM_STATES as readonly string[]).includes(change.state))
    throw new WorkChangeError("Unknown workstream state.");
  if (change.waitingOn && !(WORKSTREAM_WAITING as readonly string[]).includes(change.waitingOn))
    throw new WorkChangeError("Unknown waiting-on value.");
  const closed = change.state === "done" || change.state === "dropped";
  const updated = await prisma.workstream.updateMany({
    where: {
      id: input.id,
      spaceId: input.spaceId,
      ...(input.userId ? { userId: input.userId } : {}),
    },
    data: {
      ...(change.state
        ? {
            state: change.state,
            stateReason: cut(change.reason, 300) ?? null,
            closedAt: closed ? new Date() : null,
          }
        : {}),
      ...(cut(change.title, 100) ? { title: cut(change.title, 100) } : {}),
      ...(change.nextStep !== undefined
        ? { nextStep: cut(change.nextStep ?? undefined, 300) ?? null }
        : {}),
      ...(change.waitingOn ? { waitingOn: change.waitingOn } : {}),
      ...(change.ownerBotId ? { ownerBotId: change.ownerBotId } : {}),
      ...(change.state === "now" ? { lastProgressAt: new Date() } : {}),
    },
  });
  return updated.count > 0;
}

export interface BackfillInput {
  spaceId: string;
  userId: string;
  /** His messages of the last N days. */
  days: number;
  /** false = report what would be kept, write nothing. */
  apply: boolean;
  /** Messages per call; the caller pages with `cursor`. */
  limit?: number | undefined;
  /** The message id the previous page ended at. */
  cursor?: string | undefined;
}

export interface BackfillPage {
  scanned: number;
  tasks: number;
  created: number;
  existing: number;
  notWork: number;
  unjudged: number;
  /** One line per message read as work: its title and whether a told end was found. */
  items: Array<{ messageId: string; at: string; title: string; state: string; created: boolean }>;
  nextCursor: string | null;
}

/**
 * Build work items for his past messages with the same intake judge (W6). A message whose run has
 * ended is put to the ending judge by the next worker pass (the item starts `open` on the run that
 * his message started), so work that never reached a told end shows as open, then stalled. Dry run
 * asks the judge too and writes nothing.
 */
export async function backfillWork(
  deps: WorkLedgerDeps,
  input: BackfillInput,
): Promise<BackfillPage> {
  const { prisma } = deps;
  const since = new Date(Date.now() - Math.max(1, input.days) * 86_400_000);
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const cursor = input.cursor
    ? await prisma.message.findUnique({ where: { id: input.cursor }, select: { createdAt: true } })
    : null;
  const rows = await prisma.message.findMany({
    where: {
      role: "user",
      authorUserId: input.userId,
      createdAt: { gte: cursor?.createdAt ?? since },
      ...(input.cursor ? { id: { not: input.cursor } } : {}),
      thread: { spaceId: input.spaceId, botId: { not: null }, groupId: null },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
    select: {
      id: true,
      blocks: true,
      createdAt: true,
      runId: true,
      threadId: true,
      thread: { select: { botId: true } },
    },
  });
  const page: BackfillPage = {
    scanned: rows.length,
    tasks: 0,
    created: 0,
    existing: 0,
    notWork: 0,
    unjudged: 0,
    items: [],
    nextCursor: rows.length === limit ? (rows.at(-1)?.id ?? null) : null,
  };
  for (const row of rows) {
    const botId = row.thread.botId;
    const text = textOfBlocks(storedMessageBlocks(row));
    if (!botId || !text) {
      page.notWork += 1;
      continue;
    }
    const known = await prisma.workItem.findUnique({
      where: { sourceMessageId: row.id },
      select: { id: true, title: true, state: true },
    });
    if (known) {
      page.existing += 1;
      page.tasks += 1;
      page.items.push({
        messageId: row.id,
        at: row.createdAt.toISOString(),
        title: known.title,
        state: known.state,
        created: false,
      });
      continue;
    }
    const message = {
      spaceId: input.spaceId,
      userId: input.userId,
      botId,
      threadId: row.threadId,
      messageId: row.id,
      text,
      runIds: row.runId ? [row.runId] : [],
      backfill: { at: row.createdAt },
    };
    if (!input.apply) {
      // The same decision (the same judge call), with nothing written.
      const dry = await recordWorkFromMessage(deps, { ...message, dryRun: true }).catch(
        () => undefined,
      );
      if (dry?.tracked && dry.basis === "unjudged") page.unjudged += 1;
      else if (dry?.tracked) {
        page.tasks += 1;
        page.items.push({
          messageId: row.id,
          at: row.createdAt.toISOString(),
          title: dry.title ?? "",
          state: "would_create",
          created: false,
        });
      } else page.notWork += 1;
      continue;
    }
    const outcome = await recordWorkFromMessage(deps, message).catch(() => undefined);
    if (!outcome?.tracked) {
      page.notWork += 1;
      continue;
    }
    if (outcome.created)
      await settleBackfilledItem(deps, {
        itemId: outcome.itemId,
        threadId: row.threadId,
        botId,
        text,
        at: row.createdAt,
      }).catch((error) =>
        getLogger().warn("work.backfill_settle_failed", { "work.item_id": outcome.itemId, error }),
      );
    const item = await prisma.workItem.findUnique({
      where: { id: outcome.itemId },
      select: { title: true, state: true, judgeBasis: true },
    });
    if (item?.judgeBasis === "unjudged") page.unjudged += 1;
    page.tasks += 1;
    if (outcome.created) page.created += 1;
    else page.existing += 1;
    page.items.push({
      messageId: row.id,
      at: row.createdAt.toISOString(),
      title: item?.title ?? "",
      state: item?.state ?? "open",
      created: outcome.created,
    });
  }
  return page;
}

/**
 * Where a backfilled item stands today: the ending judge reads what the agent said in the runs
 * that followed his message (that run and the next three in the chat). Done and reported = closed
 * at that time. Nothing found = `stalled`, already "told" (it shows on the Work page; a backfill
 * posts no chat line and starts no reminder runs for old work). Work still running is left to the
 * worker pass.
 */
async function settleBackfilledItem(
  deps: WorkLedgerDeps,
  input: { itemId: string; threadId: string; botId: string; text: string; at: Date },
): Promise<void> {
  const { prisma } = deps;
  const config = deps.config ?? workLedgerConfig();
  const item = await prisma.workItem.findUnique({ where: { id: input.itemId } });
  if (!item || item.judgeBasis === "unjudged") return;
  const runs = await prisma.run.findMany({
    where: {
      threadId: input.threadId,
      botId: input.botId,
      createdAt: { gte: new Date(input.at.getTime() - 5_000) },
      trigger: { notIn: [TALK_RUN_TRIGGER, BACKGROUND_HELPER_TRIGGER] },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 4,
    select: { id: true, status: true, completedAt: true },
  });
  if (runs.some((run) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status))) return;
  const first = runs[0];
  const replies = runs.length
    ? await prisma.message.findMany({
        where: { threadId: input.threadId, role: "bot", runId: { in: runs.map((run) => run.id) } },
        orderBy: { seq: "asc" },
        take: 40,
        select: { id: true, blocks: true },
      })
    : [];
  const said = replies.map((reply) => textOfBlocks(storedMessageBlocks(reply))).filter(Boolean);
  const judged =
    first && said.length
      ? await judgeItemEnding(
          deps,
          { id: first.id, threadId: input.threadId },
          { key: `backfill:${item.id}`, title: item.title, request: input.text },
          { replyText: said.join("\n---\n") },
        )
      : ("off" as const);
  const decision = decideWorkEnding({
    status: "completed",
    judged,
    hasReply: said.length > 0,
    carriedOn: false,
    othersWorking: false,
    waitingOnPerson: false,
    doneMinConfidence: config.doneMinConfidence,
  });
  const closed = ["done_told", "done_untold", "dropped"].includes(decision.state);
  const endedAt = runs.at(-1)?.completedAt ?? input.at;
  const now = new Date();
  await prisma.workItem.update({
    where: { id: item.id },
    data: closed
      ? {
          state: decision.state,
          stateReason: decision.reason ?? null,
          lastProgressAt: endedAt,
          lastProgressNote: decision.progress ?? null,
          closedAt: endedAt,
          ...(decision.result ? { resultMessageId: replies.at(-1)?.id ?? null } : {}),
        }
      : {
          // Fork (FORK.md 1.54): never stalled at birth. Old work with no reported end is open
          // with its own last progress; the stall watch marks it stalled after a whole stall
          // period of being watched (no reminder run, no chat line: it counts as told).
          state: decision.state === "waiting_on_owner" ? "waiting_on_owner" : "open",
          stateReason:
            decision.state === "waiting_on_owner"
              ? "the agent asked him something"
              : "no reported end was found (work from before the ledger)",
          lastProgressAt: endedAt,
          lastProgressNote: decision.progress ?? null,
          stalledAt: null,
          stallToldAt: now,
          nudges: config.nudgesMax,
        },
  });
  await refreshWorkstream(prisma, item.workstreamId).catch(() => undefined);
}
