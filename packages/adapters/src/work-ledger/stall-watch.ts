/**
 * Fork (FORK.md 1.45): the work ledger's worker pass (the stall watch). Everything about a work
 * item that has no seam of its own is settled here, one Space at a time under a lease row, like
 * the knowledge index (1.44):
 *   1. a message the intake judge could not read is put to it again;
 *   2. items are brought in line with their run (waiting on him, failed, stopped, completed
 *      without the seam) and with the agent's own mirror item;
 *   3. an agent's note parked or left open with nothing moving becomes a visible stalled item;
 *   4. an item with no progress for `WORK_STALL_MINUTES`, while nothing waits on him, is put to
 *      its owner agent once more (a platform-made run naming it, at most `WORK_STALL_NUDGES_MAX`
 *      times), then marked stalled;
 *   5. he is told once, in ONE line for all newly stalled items (no push);
 *   6. workstreams are refreshed and closed when all their items are finished and reported.
 */
import { hostname } from "node:os";
import type {
  WorkItemState,
  WorkJudgeFailure,
  WorkNoteAnswer,
  WorkNoteDecision,
} from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  decideWorkIntake,
  decideWorkNote,
  escapePromptData,
  fallbackWorkTitle,
  ROUTED_ITEM_NOTE_TAG,
  routedItemOf,
  stalledDigestLine,
  TALK_RUN_TRIGGER,
  WORK_ITEM_LIVE_STATES,
  WORK_ITEM_WATCHED_STATES,
  WORK_NUDGE_NONCE_PREFIX,
  workIntakeInput,
  workNoteInput,
  workNudgePrompt,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import type { WorkLedgerConfig } from "./config.js";
import { workLedgerConfig } from "./config.js";
import { judgeWorkIntake, judgeWorkNote } from "./judges.js";
import type { WorkLedgerDeps } from "./ledger.js";
import {
  attachWorkstream,
  messageText,
  noteDelegation,
  noteRunEnded,
  postWorkLine,
  refreshWorkstream,
  shortlistWorkstreams,
} from "./ledger.js";
import type { OwnerAttentionItem } from "./links.js";
import { ownerAttentionItems } from "./links.js";

const LIVE = [...WORK_ITEM_LIVE_STATES] as string[];
const WATCHED = [...WORK_ITEM_WATCHED_STATES] as string[];
const WORKING_RUN = ["queued", "leased", "running"];
/** A completed run's own seam gets this long before the pass judges its items instead. */
const SEAM_GRACE_MS = 3 * 60_000;
/** Items one nudge run is given at most. */
const NUDGE_BATCH = 5;
const UNJUDGED_ATTEMPTS = 3;

export interface WorkPassStats {
  spaceId: string;
  rejudged: number;
  synced: number;
  mirrored: number;
  nudged: number;
  stalled: number;
  told: number;
  ms: number;
  skipped?: "lease_held";
}

export type WorkPassDeps = WorkLedgerDeps & {
  holder?: string;
  now?: () => Date;
  signal?: AbortSignal;
  /**
   * SEAM (integration 1129 -> FORK.md 1.46, the owner inbox): called once per pass and Space with
   * everything that waits on the owner outside a question card (stalled work, parked workstreams,
   * briefs and direction changes awaiting him), as `ownerAttentionItems()` reads it. The inbox
   * ingests it here: upsert one inbox item per `key`, store its id back through
   * `work/update {action: "link", inboxItemId}` / `briefs.inboxItemId`, and retire the items whose
   * key is no longer in the list. Not set = nothing is read.
   */
  onOwnerAttention?: (spaceId: string, items: OwnerAttentionItem[]) => Promise<void>;
  /** Fork (FORK.md 1.54): tests replace the note judge (the ending judge's reading of a note). */
  noteJudge?: (input: string) => Promise<{ answer: WorkNoteAnswer | WorkJudgeFailure; ms: number }>;
};

async function claimPass(prisma: PrismaClient, spaceId: string, holder: string, leaseMs: number) {
  const rows = await prisma.$queryRawUnsafe<Array<{ spaceId: string }>>(
    `INSERT INTO "work_ledger_state" ("spaceId","leaseUntil","leaseHolder","updatedAt")
     VALUES ($1, CURRENT_TIMESTAMP + ($3::int * INTERVAL '1 millisecond'), $2, CURRENT_TIMESTAMP)
     ON CONFLICT ("spaceId") DO UPDATE SET
       "leaseUntil" = EXCLUDED."leaseUntil", "leaseHolder" = EXCLUDED."leaseHolder", "updatedAt" = CURRENT_TIMESTAMP
     WHERE "work_ledger_state"."leaseUntil" IS NULL
        OR "work_ledger_state"."leaseUntil" < CURRENT_TIMESTAMP
        OR "work_ledger_state"."leaseHolder" = EXCLUDED."leaseHolder"
     RETURNING "spaceId"`,
    spaceId,
    holder,
    leaseMs,
  );
  return rows.length > 0;
}

async function releasePass(prisma: PrismaClient, spaceId: string, holder: string) {
  await prisma.$executeRawUnsafe(
    `UPDATE "work_ledger_state" SET "leaseUntil" = NULL, "leaseHolder" = NULL,
       "lastPassAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
     WHERE "spaceId" = $1 AND ("leaseHolder" = $2 OR "leaseHolder" IS NULL)`,
    spaceId,
    holder,
  );
}

/** 1. Messages kept without the judge's word are put to it again; chat is forgotten. */
async function rejudge(deps: WorkPassDeps, config: WorkLedgerConfig, spaceId: string) {
  const { prisma } = deps;
  const rows = await prisma.workItem.findMany({
    where: { spaceId, judgeBasis: "unjudged", judgeAttempts: { lt: UNJUDGED_ATTEMPTS } },
    orderBy: { createdAt: "asc" },
    take: 10,
  });
  let count = 0;
  for (const row of rows) {
    const text = await messageText(prisma, row.sourceMessageId).catch(() => "");
    if (!text) {
      await prisma.workItem.update({
        where: { id: row.id },
        data: { judgeAttempts: UNJUDGED_ATTEMPTS, judgeBasis: "unsure" },
      });
      continue;
    }
    const candidates = config.workstreams
      ? await shortlistWorkstreams(deps, {
          spaceId,
          userId: row.userId,
          text,
          botId: row.ownerBotId,
        }).catch(() => [])
      : [];
    const judged = await (deps.intakeJudge ?? ((input: string) => judgeWorkIntake(input, config)))(
      workIntakeInput({ message: text, workstreams: candidates }),
    ).catch(() => ({ answer: "error" as const, ms: 0 }));
    const decision = decideWorkIntake({
      judged: judged.answer,
      minConfidence: config.intakeMinConfidence,
    });
    if (typeof judged.answer === "string") {
      const attempts = row.judgeAttempts + 1;
      await prisma.workItem.update({
        where: { id: row.id },
        // Out of attempts: it stays, as work nobody could rule out.
        data: {
          judgeAttempts: attempts,
          ...(attempts >= UNJUDGED_ATTEMPTS ? { judgeBasis: "unsure" } : {}),
        },
      });
      continue;
    }
    count += 1;
    if (!decision.track) {
      // It never was work (thanks, a question, an answer): the row and its mirror go.
      if (row.scratchpadItemId)
        await prisma.scratchpadItem
          .updateMany({
            where: { id: row.scratchpadItemId, status: "open" },
            data: { status: "done" },
          })
          .catch(() => undefined);
      await prisma.workItem.delete({ where: { id: row.id } }).catch(() => undefined);
      getLogger().info("work.unjudged_settled", { "work.item_id": row.id, "work.tracked": false });
      continue;
    }
    const title = judged.answer.title || row.title;
    await prisma.workItem.update({
      where: { id: row.id },
      data: { title, judgeBasis: decision.basis, judgeAttempts: row.judgeAttempts + 1 },
    });
    if (config.workstreams && !row.workstreamId)
      await attachWorkstream(
        deps,
        {
          id: row.id,
          spaceId,
          userId: row.userId,
          ownerBotId: row.ownerBotId,
          threadId: row.threadId,
          title,
        },
        judged.answer,
        candidates,
      ).catch(() => undefined);
    getLogger().info("work.unjudged_settled", { "work.item_id": row.id, "work.tracked": true });
  }
  return count;
}

/** 2. Items follow their run and the agent's mirror item. */
async function syncWithRuns(deps: WorkPassDeps, spaceId: string, now: Date) {
  const { prisma } = deps;
  const items = await prisma.workItem.findMany({
    where: { spaceId, state: { in: LIVE }, runId: { not: null } },
    orderBy: { lastProgressAt: "asc" },
    take: 200,
  });
  const runIds = [...new Set(items.flatMap((item) => (item.runId ? [item.runId] : [])))];
  const runs = runIds.length
    ? await prisma.run.findMany({
        where: { id: { in: runIds } },
        select: {
          id: true,
          spaceId: true,
          botId: true,
          threadId: true,
          trigger: true,
          status: true,
          error: true,
          sourceMessageId: true,
          delegatedFromRunId: true,
          completedAt: true,
          updatedAt: true,
        },
      })
    : [];
  const byId = new Map(runs.map((run) => [run.id, run]));
  let synced = 0;
  const judgedRuns = new Set<string>();
  for (const item of items) {
    const run = item.runId ? byId.get(item.runId) : undefined;
    if (!run) continue;
    // The item's own run (not a task it was merely added to) decides its waiting state.
    const own = item.kind !== "addition" || run.sourceMessageId === item.sourceMessageId;
    if (run.status === "waiting_input" || run.status === "waiting_takeover") {
      if (own && item.state !== "waiting_on_owner" && item.state !== "stalled") {
        await prisma.workItem.updateMany({
          where: { id: item.id, state: { in: LIVE } },
          data: { state: "waiting_on_owner", stateReason: "the agent asked him something" },
        });
        synced += 1;
      }
      continue;
    }
    if (WORKING_RUN.includes(run.status)) {
      if (own && (item.state === "waiting_on_owner" || item.state === "open")) {
        await prisma.workItem.updateMany({
          where: { id: item.id, state: { in: ["waiting_on_owner", "open"] } },
          data: { state: "working", stateReason: null, lastProgressAt: now },
        });
        synced += 1;
      }
      continue;
    }
    if (item.state === "stalled") continue;
    const endedAt = run.completedAt ?? run.updatedAt;
    if (now.getTime() - endedAt.getTime() < SEAM_GRACE_MS) continue;
    if (run.status === "completed") {
      // The seam did not move it (the run ended outside a turn, or the process stopped): once.
      if (item.state !== "working" || judgedRuns.has(run.id)) continue;
      judgedRuns.add(run.id);
      const moved = await noteRunEnded({ ...deps, patientJudges: true }, run, {
        status: "completed",
      }).catch(() => []);
      synced += moved.length;
      continue;
    }
    if (run.status === "failed" || run.status === "cancelled") {
      if (item.kind === "addition" && !own) {
        // The task it was added to is gone; the item itself is still to do, by a nudge.
        if (item.state !== "open") {
          await prisma.workItem.updateMany({
            where: { id: item.id, state: { in: LIVE } },
            data: { state: "open", stateReason: "the task it was added to ended first" },
          });
          synced += 1;
        }
        continue;
      }
      if (judgedRuns.has(run.id)) continue;
      judgedRuns.add(run.id);
      // A run that took its place in the chat (an override's replacement) carries it on.
      const moved = await noteRunEnded(deps, run, {
        status: run.status,
        statusReason:
          run.status === "failed"
            ? `the run failed${run.error ? `: ${run.error.replace(/\s+/g, " ").slice(0, 160)}` : ""}`
            : "the run was stopped before it finished",
      }).catch(() => []);
      synced += moved.length;
    }
  }
  // The agent ticked or reopened its own mirror of an item kept from its note.
  const mirrors = await prisma.workItem.findMany({
    where: {
      spaceId,
      sourceKind: "scratchpad",
      state: { in: LIVE },
      scratchpadItemId: { not: null },
    },
    select: { id: true, scratchpadItemId: true, workstreamId: true },
    take: 100,
  });
  if (mirrors.length) {
    const notes = await prisma.scratchpadItem.findMany({
      where: {
        id: { in: mirrors.flatMap((row) => (row.scratchpadItemId ? [row.scratchpadItemId] : [])) },
      },
      select: { id: true, status: true },
    });
    const status = new Map(notes.map((note) => [note.id, note.status]));
    for (const mirror of mirrors) {
      const state = mirror.scratchpadItemId ? status.get(mirror.scratchpadItemId) : undefined;
      if (state !== "done" && state !== undefined) continue;
      await prisma.workItem.updateMany({
        where: { id: mirror.id, state: { in: LIVE } },
        data: {
          state: "done_untold",
          stateReason:
            state === "done" ? "the agent closed its note" : "the agent removed its note",
          closedAt: now,
          lastProgressAt: now,
        },
      });
      await refreshWorkstream(prisma, mirror.workstreamId).catch(() => undefined);
      synced += 1;
    }
  }
  // Parts others hold: this agent's helpers and its requests to other agents, running now or
  // ended in the last minutes (an ended part is progress on the item it worked for).
  const recently = new Date(now.getTime() - 15 * 60_000);
  const parts = await prisma.run.findMany({
    where: {
      spaceId,
      OR: [
        ...(runIds.length
          ? [{ trigger: BACKGROUND_HELPER_TRIGGER, delegatedFromRunId: { in: runIds } }]
          : []),
        { trigger: "bot_message" },
      ],
      AND: [
        {
          OR: [{ status: { in: [...ACTIVE_RUN_STATUSES] } }, { completedAt: { gte: recently } }],
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      spaceId: true,
      botId: true,
      threadId: true,
      trigger: true,
      status: true,
      sourceMessageId: true,
      delegatedFromRunId: true,
      task: { select: { prompt: true } },
    },
    take: 60,
  });
  for (const part of parts)
    await noteDelegation(deps, part, {
      state: (ACTIVE_RUN_STATUSES as readonly string[]).includes(part.status)
        ? "working"
        : part.status === "completed"
          ? "done"
          : part.status === "failed"
            ? "failed"
            : "stopped",
      title: fallbackWorkTitle(part.task?.prompt ?? "", 80),
    }).catch(() => undefined);
  return synced;
}

/**
 * 3. An agent's note that is parked, or open with nothing moving, becomes a visible item.
 *
 * Fork (FORK.md 1.54): never stalled at birth. The note is read once by the ending judge (p2,
 * `judgeWorkNote`) first: done = `done_untold` (nothing for him); waiting on him for a thing the
 * judge can name = `waiting_on_owner` with that need (the inbox shows the need); anything else =
 * open work (a parked note waits on someone else: `waiting_on_agent`) with the note's own last
 * change as its last progress. The stall watch (4.) then marks it stalled only after a full
 * `WORK_STALL_MINUTES` of being watched. No reading (timeout, error) = kept out of the inbox and
 * read again by a later pass (at most `NOTE_JUDGE_ATTEMPTS` times).
 */
async function mirrorParkedNotes(
  deps: WorkPassDeps,
  config: WorkLedgerConfig,
  spaceId: string,
  now: Date,
  budget: { left: number },
) {
  const { prisma } = deps;
  const before = new Date(now.getTime() - config.stallMs);
  const notes = await prisma.scratchpadItem.findMany({
    where: {
      spaceId,
      threadId: { not: null },
      status: { in: ["open", "parked"] },
      updatedAt: { lt: before },
    },
    orderBy: { updatedAt: "asc" },
    take: 60,
    select: {
      id: true,
      botId: true,
      userId: true,
      threadId: true,
      title: true,
      notes: true,
      status: true,
      updatedAt: true,
    },
  });
  if (notes.length === 0) return 0;
  const known = new Set(
    (
      await prisma.workItem.findMany({
        where: { scratchpadItemId: { in: notes.map((note) => note.id) } },
        select: { scratchpadItemId: true },
      })
    ).map((row) => row.scratchpadItemId),
  );
  let mirrored = 0;
  for (const note of notes) {
    if (known.has(note.id) || !note.threadId) continue;
    // An addition's note belongs to its message's item (linked at intake).
    const routed = note.notes.includes(ROUTED_ITEM_NOTE_TAG) ? routedItemOf(note.notes) : undefined;
    if (routed) {
      const item = await prisma.workItem.findUnique({
        where: { sourceMessageId: routed.messageId },
        select: { id: true, scratchpadItemId: true },
      });
      if (item) {
        if (!item.scratchpadItemId)
          await prisma.workItem
            .update({ where: { id: item.id }, data: { scratchpadItemId: note.id } })
            .catch(() => undefined);
        continue;
      }
    }
    const busy = await prisma.run.count({
      where: {
        botId: note.botId,
        threadId: note.threadId,
        status: { in: WORKING_RUN },
        trigger: { not: TALK_RUN_TRIGGER },
      },
    });
    if (busy > 0) continue;
    // The judge's calls per pass are bounded; the rest of the notes wait for the next pass.
    if (budget.left <= 0) break;
    budget.left -= 1;
    const read = await readNote(deps, config, note, now);
    const told = await prisma.openWorkState.findUnique({
      where: { threadId_botId: { threadId: note.threadId, botId: note.botId } },
      select: { stalledAt: true },
    });
    const closed = read.decision.state === "done_untold" || read.decision.state === "dropped";
    await prisma.workItem
      .create({
        data: {
          spaceId,
          userId: note.userId,
          threadId: note.threadId,
          sourceKind: "scratchpad",
          scratchpadItemId: note.id,
          ownerBotId: note.botId,
          title: note.title.replace(/\s+/g, " ").slice(0, 140),
          state: read.state,
          stateReason: read.decision.reason,
          judgeBasis: read.basis,
          judgeAttempts: read.attempts,
          // Its last progress is the note's own last change, not this pass.
          lastProgressAt: note.updatedAt,
          lastProgressNote: read.decision.progress ?? null,
          ...(closed ? { closedAt: now } : {}),
          // The open-work rule's own stalled notice (1.33) already told him about this chat.
          stallToldAt: note.status === "open" && told?.stalledAt ? now : null,
          // No platform reminder run for an old note: it is shown, not pushed on the agent.
          nudges: config.nudgesMax,
        },
      })
      .then(() => {
        mirrored += 1;
      })
      .catch(() => undefined);
  }
  return mirrored;
}

/** Readings of one note before it is kept as unread work for good. */
const NOTE_JUDGE_ATTEMPTS = 3;
/** The judge basis of an item made from a note the ending judge read / could not read. */
export const NOTE_JUDGE_BASIS = "note";
export const NOTE_UNJUDGED_BASIS = "note_unjudged";

/** The ending judge's reading of one note, as the item's state and basis. */
async function readNote(
  deps: WorkPassDeps,
  config: WorkLedgerConfig,
  note: { title: string; notes: string; status: string; updatedAt: Date; userId?: string },
  now: Date,
  attemptsBefore = 0,
  /** A request waits for this reading: bound its wait for a judge slot (default: the pass's). */
  queueWaitMs?: number,
): Promise<{
  decision: WorkNoteDecision;
  state: WorkItemState;
  basis: string;
  attempts: number;
}> {
  const enabled = config.judge && config.noteJudge !== false;
  // Notes call him by his name: the judge is told it (no name = it reads "him" only).
  const ownerName =
    enabled && note.userId
      ? ((
          await deps.prisma.user
            .findUnique({ where: { id: note.userId }, select: { name: true } })
            .catch(() => null)
        )?.name ?? undefined)
      : undefined;
  const judged = enabled
    ? await (
        deps.noteJudge ??
        ((input: string) =>
          judgeWorkNote(input, config, queueWaitMs === undefined ? {} : { queueWaitMs }))
      )(
        workNoteInput({
          title: note.title,
          notes: note.notes,
          status: note.status,
          idleMinutes: (now.getTime() - note.updatedAt.getTime()) / 60_000,
          ownerName,
        }),
      ).catch(() => ({ answer: "error" as const, ms: 0 }))
    : { answer: "off" as const, ms: 0 };
  const decision = decideWorkNote({
    judged: judged.answer,
    status: note.status,
    notes: note.notes,
    doneMinConfidence: config.doneMinConfidence,
  });
  // No reading: the safe default. Nothing for him; open work the stall watch looks at (a parked
  // note is the agent's own "I wait": someone else holds it). Read again later unless off.
  const fallback: WorkItemState = note.status === "parked" ? "waiting_on_agent" : "open";
  const failed = typeof judged.answer === "string";
  const attempts = attemptsBefore + (failed && judged.answer !== "off" ? 1 : 0);
  return {
    decision,
    state: decision.state ?? fallback,
    basis: !failed
      ? NOTE_JUDGE_BASIS
      : judged.answer === "off" || attempts >= NOTE_JUDGE_ATTEMPTS
        ? "route"
        : NOTE_UNJUDGED_BASIS,
    attempts,
  };
}

export interface NoteReading {
  /** The item's new state; undefined = no reading (it stays as it is). */
  state: WorkItemState | undefined;
  ownerNeed?: string | undefined;
}

/**
 * Fork (FORK.md 1.54): read the note of ONE work item kept from an agent's note (the inbox
 * re-check's way to settle a card made before 1.54 from a note nobody read). `apply` moves the
 * item (the trigger of 1.54 then retires its card); otherwise nothing is written.
 */
export async function readNoteOfWorkItem(
  deps: Pick<WorkPassDeps, "prisma"> & Partial<WorkPassDeps>,
  workItemId: string,
  apply: boolean,
): Promise<NoteReading | undefined> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled) return undefined;
  const { prisma } = deps;
  const item = await prisma.workItem.findUnique({
    where: { id: workItemId },
    select: {
      id: true,
      scratchpadItemId: true,
      workstreamId: true,
      lastProgressAt: true,
      judgeAttempts: true,
    },
  });
  if (!item?.scratchpadItemId) return undefined;
  const note = await prisma.scratchpadItem.findUnique({
    where: { id: item.scratchpadItemId },
    select: { title: true, notes: true, status: true, updatedAt: true, userId: true },
  });
  if (!note) return undefined;
  const now = deps.now?.() ?? new Date();
  // A person's request (inbox/recheck) waits for this: a bounded wait for a judge slot.
  const read = await readNote({ ...deps, config } as WorkPassDeps, config, note, now, 0, 30_000);
  if (read.basis !== NOTE_JUDGE_BASIS) return { state: undefined };
  if (apply) {
    const closed = read.state === "done_untold" || read.state === "dropped";
    const moved = await prisma.workItem.updateMany({
      where: { id: item.id, state: { in: LIVE } },
      data: {
        state: read.state,
        stateReason: read.decision.reason,
        judgeBasis: read.basis,
        lastProgressAt: note.updatedAt,
        ...(read.decision.progress ? { lastProgressNote: read.decision.progress } : {}),
        stalledAt: null,
        ...(closed ? { closedAt: now } : {}),
      },
    });
    if (moved.count > 0) await refreshWorkstream(prisma, item.workstreamId).catch(() => undefined);
  }
  return { state: read.state, ownerNeed: read.decision.ownerNeed };
}

/**
 * Fork (FORK.md 1.54): the agent changed a note that is already work (or its first reading
 * failed): read it again and move the item. The inbox follows the item's state by itself (the
 * database trigger of 1.54 retires a linked item when the work no longer needs him).
 */
async function rereadChangedNotes(
  deps: WorkPassDeps,
  config: WorkLedgerConfig,
  spaceId: string,
  now: Date,
  budget: { left: number },
) {
  const { prisma } = deps;
  const items = await prisma.workItem.findMany({
    where: {
      spaceId,
      sourceKind: "scratchpad",
      state: { in: LIVE },
      scratchpadItemId: { not: null },
    },
    select: {
      id: true,
      scratchpadItemId: true,
      workstreamId: true,
      lastProgressAt: true,
      judgeBasis: true,
      judgeAttempts: true,
      state: true,
      threadId: true,
      ownerBotId: true,
    },
    orderBy: { lastProgressAt: "asc" },
    take: 100,
  });
  if (!items.length) return 0;
  const notes = new Map(
    (
      await prisma.scratchpadItem.findMany({
        where: {
          id: { in: items.flatMap((row) => (row.scratchpadItemId ? [row.scratchpadItemId] : [])) },
        },
        select: { id: true, title: true, notes: true, status: true, updatedAt: true, userId: true },
      })
    ).map((note) => [note.id, note]),
  );
  let moved = 0;
  for (const item of items) {
    if (budget.left <= 0) break;
    const note = item.scratchpadItemId ? notes.get(item.scratchpadItemId) : undefined;
    if (!note || (note.status !== "open" && note.status !== "parked")) continue;
    const changed = note.updatedAt.getTime() > item.lastProgressAt.getTime() + 1_000;
    const retry =
      item.judgeBasis === NOTE_UNJUDGED_BASIS && item.judgeAttempts < NOTE_JUDGE_ATTEMPTS;
    if (!changed && !retry) continue;
    // A run working in that chat moves the item itself (its ending is judged).
    if (
      item.threadId &&
      (await prisma.run.count({
        where: {
          botId: item.ownerBotId,
          threadId: item.threadId,
          status: { in: WORKING_RUN },
          trigger: { not: TALK_RUN_TRIGGER },
        },
      })) > 0
    )
      continue;
    budget.left -= 1;
    const read = await readNote(deps, config, note, now, retry ? item.judgeAttempts : 0);
    if (read.basis === NOTE_UNJUDGED_BASIS && !changed) {
      await prisma.workItem
        .update({ where: { id: item.id }, data: { judgeAttempts: read.attempts } })
        .catch(() => undefined);
      continue;
    }
    const closed = read.state === "done_untold" || read.state === "dropped";
    const done = await prisma.workItem.updateMany({
      where: { id: item.id, state: { in: LIVE } },
      data: {
        state: read.state,
        stateReason: read.decision.reason,
        judgeBasis: read.basis,
        judgeAttempts: read.attempts,
        lastProgressAt: new Date(Math.max(note.updatedAt.getTime(), item.lastProgressAt.getTime())),
        ...(read.decision.progress ? { lastProgressNote: read.decision.progress } : {}),
        stalledAt: null,
        ...(closed ? { closedAt: now } : {}),
      },
    });
    if (done.count > 0) {
      moved += 1;
      await refreshWorkstream(prisma, item.workstreamId).catch(() => undefined);
    }
  }
  return moved;
}

/** 4. No progress, nothing waits on him: one more push to the owner agent, then stalled. */
async function nudgeOrStall(
  deps: WorkPassDeps,
  config: WorkLedgerConfig,
  spaceId: string,
  now: Date,
) {
  const { prisma } = deps;
  const before = new Date(now.getTime() - config.stallMs);
  const items = await prisma.workItem.findMany({
    where: {
      spaceId,
      state: { in: WATCHED },
      lastProgressAt: { lt: before },
      // Fork (FORK.md 1.54): never stalled at birth. An item made from an agent's old note carries
      // the note's own last change as its last progress, and is still watched for one whole stall
      // period before it can be marked stalled.
      OR: [{ sourceKind: { not: "scratchpad" } }, { createdAt: { lt: before } }],
      judgeBasis: { not: "unjudged" },
    },
    orderBy: { lastProgressAt: "asc" },
    take: 100,
  });
  // A note the agent parked and has not touched since it was read is the agent's own "waiting on
  // someone else": not a stall (its next change is read again, 1.54).
  const parkedNotes = new Set(
    (
      await prisma.scratchpadItem.findMany({
        where: {
          id: {
            in: items.flatMap((item) =>
              item.sourceKind === "scratchpad" && item.scratchpadItemId
                ? [item.scratchpadItemId]
                : [],
            ),
          },
          status: "parked",
        },
        select: { id: true },
      })
    ).map((note) => note.id),
  );
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.scratchpadItemId && parkedNotes.has(item.scratchpadItemId)) items.splice(index, 1);
  }
  let nudged = 0;
  let stalled = 0;
  const groups = new Map<string, typeof items>();
  for (const item of items) {
    if (!item.threadId) continue;
    const key = `${item.threadId}:${item.ownerBotId}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const group of groups.values()) {
    const first = group[0];
    if (!first?.threadId) continue;
    const { threadId, ownerBotId: botId } = first;
    // Work of this agent that is moving in this chat (or anywhere for these items) is progress
    // to wait for, not a stall: its end is judged for these items.
    const moving = await prisma.run.count({
      where: {
        botId,
        status: { in: WORKING_RUN },
        trigger: { not: TALK_RUN_TRIGGER },
        OR: [
          { threadId },
          { id: { in: group.flatMap((item) => (item.runId ? [item.runId] : [])) } },
        ],
      },
    });
    if (moving > 0) continue;
    const parts = group.filter((item) =>
      (Array.isArray(item.delegations) ? item.delegations : []).some(
        (entry) => (entry as { state?: string } | null)?.state === "working",
      ),
    );
    const partRuns = parts.flatMap((item) =>
      (item.delegations as Array<{ runId?: string; state?: string }>)
        .filter((entry) => entry.state === "working" && entry.runId)
        .map((entry) => entry.runId as string),
    );
    const liveParts = partRuns.length
      ? await prisma.run.count({ where: { id: { in: partRuns }, status: { in: WORKING_RUN } } })
      : 0;
    if (liveParts > 0) continue;
    const [bot, thread] = await Promise.all([
      prisma.bot.findUnique({ where: { id: botId }, select: { id: true, archivedAt: true } }),
      prisma.thread.findUnique({ where: { id: threadId }, select: { id: true } }),
    ]);
    const reachable = Boolean(bot && !bot.archivedAt && thread);
    const toNudge = reachable ? group.filter((item) => item.nudges < config.nudgesMax) : [];
    const toStall = group.filter((item) => !toNudge.includes(item));
    if (toNudge.length > 0) {
      const batch = toNudge.slice(0, NUDGE_BATCH);
      const runId = await startNudge(deps, {
        spaceId,
        botId,
        threadId,
        userId: first.userId,
        items: batch,
        now,
      }).catch((error) => {
        getLogger().warn("work.nudge_failed", { "thread.id": threadId, error: String(error) });
        return null;
      });
      if (runId) {
        nudged += batch.length;
        getLogger().info("work.nudged", {
          "run.id": runId,
          "thread.id": threadId,
          "bot.id": botId,
          "work.items": batch.length,
        });
      }
    }
    for (const item of toStall) {
      const minutes = Math.round((now.getTime() - item.lastProgressAt.getTime()) / 60_000);
      const changed = await prisma.workItem.updateMany({
        where: { id: item.id, state: { in: WATCHED } },
        data: {
          state: "stalled",
          stalledAt: now,
          stateReason: reachable
            ? `no progress for ${minutes} minutes${item.nudges > 0 ? `, also after ${item.nudges} reminder${item.nudges === 1 ? "" : "s"} to the agent` : ""}`
            : "its agent or chat is gone",
        },
      });
      if (changed.count > 0) {
        stalled += 1;
        getLogger().warn("work.stalled", {
          "work.item_id": item.id,
          "bot.id": botId,
          "work.nudges": item.nudges,
          "work.minutes": minutes,
        });
        await refreshWorkstream(prisma, item.workstreamId).catch(() => undefined);
      }
    }
  }
  return { nudged, stalled };
}

/** A platform-made run in the item's chat that names the items. One per item and nudge count. */
async function startNudge(
  deps: WorkPassDeps,
  input: {
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    items: ReadonlyArray<{
      id: string;
      title: string;
      nudges: number;
      sourceMessageId: string | null;
      runId: string | null;
      createdAt: Date;
    }>;
    now: Date;
  },
): Promise<string | null> {
  const { prisma } = deps;
  const first = input.items[0];
  if (!first) return null;
  const clientNonce = `${WORK_NUDGE_NONCE_PREFIX}${first.id}:${first.nudges + 1}`;
  const briefs: Array<{ title: string; request: string; since: string }> = [];
  for (const item of input.items)
    briefs.push({
      title: item.title,
      request: await messageText(prisma, item.sourceMessageId).catch(() => ""),
      since: item.createdAt.toISOString().slice(0, 16).replace("T", " "),
    });
  const source = first.sourceMessageId
    ? await prisma.message.findUnique({
        where: { id: first.sourceMessageId },
        select: { id: true },
      })
    : null;
  const created = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    if (
      await tx.run.findFirst({
        where: { spaceId: input.spaceId, clientNonce },
        select: { id: true },
      })
    )
      return null;
    const beside = await tx.run.count({
      where: {
        botId: input.botId,
        threadId: input.threadId,
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    });
    const task = await tx.task.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        threadId: input.threadId,
        userId: input.userId,
        prompt: workNudgePrompt({ items: briefs, escape: escapePromptData }),
        status: "queued",
      },
    });
    const run = await tx.run.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        threadId: input.threadId,
        taskId: task.id,
        userId: input.userId,
        status: "queued",
        trigger: "follow_up",
        clientNonce,
        // His own message authorizes the work (run-origin.ts); a run waiting on a card keeps
        // waiting beside this one (1.42).
        ...(source
          ? { sourceMessageId: source.id }
          : first.runId
            ? { delegatedFromRunId: first.runId }
            : {}),
        chatTask: beside > 0,
      },
      select: { id: true },
    });
    await tx.workItem.updateMany({
      where: { id: { in: input.items.map((item) => item.id) } },
      data: {
        nudges: { increment: 1 },
        lastNudgeAt: input.now,
        lastProgressAt: input.now,
        lastProgressNote: "the platform reminded the agent",
        runId: run.id,
        state: "working",
        stateReason: null,
      },
    });
    return run.id;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (created && deps.jobs) await wakeRun(deps.jobs, created);
  return created;
}

/** 5. One line for everything newly stalled, per person, in the chat he used last among them. */
async function tellStalled(
  deps: WorkPassDeps,
  config: WorkLedgerConfig,
  spaceId: string,
  now: Date,
) {
  const { prisma } = deps;
  const rows = await prisma.workItem.findMany({
    where: { spaceId, state: "stalled", stallToldAt: null },
    orderBy: { stalledAt: "desc" },
    take: 100,
    select: { id: true, userId: true, threadId: true, ownerBotId: true, title: true },
  });
  if (rows.length === 0) return 0;
  let told = 0;
  for (const userId of new Set(rows.map((row) => row.userId))) {
    const mine = rows.filter((row) => row.userId === userId);
    let messageId: string | null = null;
    if (config.digest) {
      const threads = [...new Set(mine.flatMap((row) => (row.threadId ? [row.threadId] : [])))];
      const last = threads.length
        ? await prisma.message.findFirst({
            where: { threadId: { in: threads }, role: "user" },
            orderBy: { createdAt: "desc" },
            select: { threadId: true },
          })
        : null;
      const place = mine.find((row) => row.threadId === (last?.threadId ?? threads[0]));
      if (place?.threadId)
        messageId = await postWorkLine(deps, {
          spaceId,
          threadId: place.threadId,
          botId: place.ownerBotId,
          text: stalledDigestLine(mine.map((row) => row.title)),
          unread: true,
        });
    }
    await prisma.workItem.updateMany({
      where: { id: { in: mine.map((row) => row.id) }, stallToldAt: null },
      data: { stallToldAt: now },
    });
    if (messageId)
      await prisma.workLedgerState
        .update({ where: { spaceId }, data: { lastDigestAt: now, lastDigestMessageId: messageId } })
        .catch(() => undefined);
    told += mine.length;
    getLogger().info("work.stalled_digest", {
      "space.id": spaceId,
      "work.items": mine.length,
      "work.line": Boolean(messageId),
    });
  }
  return told;
}

/** One pass for one Space. Skipped when another worker holds the lease. */
export async function runWorkLedgerPass(
  deps: WorkPassDeps,
  spaceId: string,
): Promise<WorkPassStats> {
  const config = deps.config ?? workLedgerConfig();
  const started = Date.now();
  const now = deps.now?.() ?? new Date();
  const holder = deps.holder ?? `${hostname()}:${process.pid}`;
  const stats: WorkPassStats = {
    spaceId,
    rejudged: 0,
    synced: 0,
    mirrored: 0,
    nudged: 0,
    stalled: 0,
    told: 0,
    ms: 0,
  };
  const leaseMs = Math.max(5 * 60_000, config.stallWatchIntervalMs * 5);
  if (!(await claimPass(deps.prisma, spaceId, holder, leaseMs)))
    return { ...stats, skipped: "lease_held", ms: Date.now() - started };
  try {
    const scoped = { ...deps, config };
    stats.rejudged = await rejudge(scoped, config, spaceId);
    stats.synced = await syncWithRuns(scoped, spaceId, now);
    // Fork (FORK.md 1.54): the note readings of one pass share one small budget of judge calls.
    const notesBudget = { left: config.noteJudgeBatch ?? 3 };
    stats.synced += await rereadChangedNotes(scoped, config, spaceId, now, notesBudget);
    stats.mirrored = await mirrorParkedNotes(scoped, config, spaceId, now, notesBudget);
    const moved = await nudgeOrStall(scoped, config, spaceId, now);
    stats.nudged = moved.nudged;
    stats.stalled = moved.stalled;
    stats.told = await tellStalled(scoped, config, spaceId, now);
    // SEAM (integration 1129 -> FORK.md 1.46): the owner inbox's ingest, see WorkPassDeps.
    if (deps.onOwnerAttention)
      await deps
        .onOwnerAttention(spaceId, await ownerAttentionItems(deps.prisma, { spaceId }))
        .catch((error: unknown) =>
          getLogger().warn("work.owner_attention_failed", {
            "space.id": spaceId,
            error: String(error),
          }),
        );
  } finally {
    await releasePass(deps.prisma, spaceId, holder).catch(() => undefined);
  }
  stats.ms = Date.now() - started;
  if (
    stats.rejudged + stats.synced + stats.mirrored + stats.nudged + stats.stalled + stats.told >
    0
  )
    getLogger().info("work.pass", {
      "space.id": spaceId,
      "work.rejudged": stats.rejudged,
      "work.synced": stats.synced,
      "work.mirrored": stats.mirrored,
      "work.nudged": stats.nudged,
      "work.stalled": stats.stalled,
      "work.told": stats.told,
      "work.ms": stats.ms,
    });
  return stats;
}

/** Every Space that has live work or an agent's note to look at. */
export async function runWorkLedgerPasses(deps: WorkPassDeps): Promise<WorkPassStats[]> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled || !config.stallWatch) return [];
  return runAsSystem("work ledger stall watch", async () => {
    const spaces = await deps.prisma.$queryRawUnsafe<Array<{ spaceId: string }>>(
      `SELECT DISTINCT "spaceId" FROM "work_items" WHERE "state" IN ('open','working','waiting_on_owner','waiting_on_agent','stalled')
       UNION SELECT DISTINCT "spaceId" FROM "scratchpad_items" WHERE "status" IN ('open','parked') AND "threadId" IS NOT NULL`,
    );
    const out: WorkPassStats[] = [];
    for (const { spaceId } of spaces) {
      if (deps.signal?.aborted) break;
      out.push(
        await runWorkLedgerPass(deps, spaceId).catch((error) => {
          getLogger().warn("work.pass_failed", { "space.id": spaceId, error: String(error) });
          return {
            spaceId,
            rejudged: 0,
            synced: 0,
            mirrored: 0,
            nudged: 0,
            stalled: 0,
            told: 0,
            ms: 0,
          };
        }),
      );
    }
    return out;
  });
}

/** The worker's loop (the knowledge indexer's shape): one pass, then the next after the interval. */
export function startWorkLedgerWatch(deps: WorkPassDeps): () => Promise<void> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled || !config.stallWatch) return async () => undefined;
  const stopper = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, stopper.signal]) : stopper.signal;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<unknown> = Promise.resolve();
  const tick = () => {
    current = runWorkLedgerPasses({ ...deps, config, signal })
      .catch((error) => getLogger().warn("work.pass_failed", { error: String(error) }))
      .finally(() => {
        if (!signal.aborted) {
          timer = setTimeout(tick, config.stallWatchIntervalMs);
          timer.unref?.();
        }
      });
  };
  timer = setTimeout(tick, 15_000);
  timer.unref?.();
  return async () => {
    stopper.abort();
    if (timer) clearTimeout(timer);
    await current;
  };
}
