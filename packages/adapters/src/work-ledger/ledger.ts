/**
 * Fork (FORK.md 1.45): the work ledger's writes. Two seams call in:
 *   - after a person's message is committed (and routed, when the chat was busy):
 *     {@link recordWorkFromMessage} keeps one `work_items` row when the message is work;
 *   - after a run ended: {@link noteRunEnded} moves the items that run carried, on the ending
 *     judge's word about each item, and {@link noteDelegateEnded} notes a helper's or another
 *     agent's part.
 * The worker pass (stall-watch.ts) does everything that has no seam: failed and stopped runs,
 * items nobody moved, parked notes, the digest. Nothing here throws into a send or a run.
 */
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type {
  WorkDelegation,
  WorkEndingAnswer,
  WorkEndingDecision,
  WorkIntakeAnswer,
  WorkItemKind,
  WorkItemState,
  WorkJudgeFailure,
} from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  decideWorkEnding,
  decideWorkIntake,
  decideWorkstream,
  fallbackWorkTitle,
  parkedNotice,
  queueBriefText,
  ROUTED_ITEM_NOTE_TAG,
  routedItemNotes,
  TALK_RUN_TRIGGER,
  taskTitle,
  WORK_ITEM_LIVE_STATES,
  workEndingInput,
  workIntakeInput,
  workstreamIsDone,
  workstreamToPark,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  contentEncryptionOf,
  createThreadMessageInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { stampBriefCards } from "../briefs/briefs.js";
import { judgeQueueWaitMs } from "../judges/scheduler.js";
import { ledgerConfig } from "../memory-ledger/config.js";
import type { Embedder } from "../memory-ledger/embeddings.js";
import { createEmbedder } from "../memory-ledger/embeddings.js";
import type { WorkLedgerConfig } from "./config.js";
import { workLedgerConfig } from "./config.js";
import { judgeWorkEnding, judgeWorkIntake, WORK_FIRST_QUEUE_WAIT_MS } from "./judges.js";
import {
  briefWaitReasonOf,
  linkWorkItemToBrief,
  mergedRequestIds,
  QUEUE_REMOVED_REASON,
  RUN_STOPPED_BY_OWNER_REASON,
} from "./links.js";

export interface WorkLedgerDeps {
  prisma: PrismaClient;
  events?: { notify(threadId: string, seq: number): Promise<void> } | undefined;
  jobs?: Pick<JobPublisher, "enqueue"> | undefined;
  config?: WorkLedgerConfig | undefined;
  /** Test seams: the judges' answers and the embedding service. */
  intakeJudge?:
    | ((input: string) => Promise<{ answer: WorkIntakeAnswer | WorkJudgeFailure; ms: number }>)
    | undefined;
  endingJudge?:
    | ((input: string) => Promise<{ answer: WorkEndingAnswer | WorkJudgeFailure; ms: number }>)
    | undefined;
  embedder?: Embedder | null | undefined;
  /**
   * Fork (FORK.md 1.52): set by the worker's pass. Nothing waits for its judges, so they may wait
   * the recording class's minutes for a slot of the judge scheduler.
   */
  patientJudges?: boolean | undefined;
}

const LIVE = [...WORK_ITEM_LIVE_STATES] as string[];
/** The reason an item carries when its agent marked it done with `work_update`. */
export const AGENT_DONE_REASON = "marked done by the agent";
const vectorLiteral = (vector: readonly number[]) => `[${vector.join(",")}]`;

export function textOfBlocks(blocks: readonly MessageBlock[]): string {
  return blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

/** A message's text, or "" when it is gone. */
export async function messageText(
  prisma: PrismaClient | Prisma.TransactionClient,
  messageId: string | null | undefined,
): Promise<string> {
  if (!messageId) return "";
  const row = await prisma.message.findUnique({
    where: { id: messageId },
    select: { id: true, blocks: true },
  });
  return row ? textOfBlocks(storedMessageBlocks(row)) : "";
}

async function recentTurns(prisma: PrismaClient, threadId: string, beforeMessageId: string) {
  const rows = await prisma.message.findMany({
    where: { threadId, role: { in: ["user", "bot"] }, id: { not: beforeMessageId } },
    orderBy: { seq: "desc" },
    take: 6,
    select: { id: true, role: true, blocks: true },
  });
  return rows
    .reverse()
    .map((row) => ({
      role: row.role === "user" ? ("person" as const) : ("agent" as const),
      text: textOfBlocks(storedMessageBlocks(row)),
    }))
    .filter((turn) => turn.text);
}

function embedderOf(deps: WorkLedgerDeps): Embedder | undefined {
  if (deps.embedder === null) return undefined;
  return deps.embedder ?? createEmbedder(ledgerConfig().embeddings);
}

/** One meta line in a chat. Marks the chat unread when asked; never a push. */
export async function postWorkLine(
  deps: Pick<WorkLedgerDeps, "prisma" | "events">,
  input: { spaceId: string; threadId: string; botId: string; text: string; unread: boolean },
): Promise<string | null> {
  const blocks: MessageBlock[] = [{ kind: "meta", text: input.text }];
  try {
    const posted = await deps.prisma.$transaction(async (tx) => {
      const thread =
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
      if (!Array.isArray(thread) || thread.length === 0) return null;
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "system",
        blocks,
        botId: input.botId,
        markUnread: input.unread,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "system", blocks },
      });
      return { id: message.id, seq: event.seq };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    if (!posted) return null;
    await deps.events?.notify(input.threadId, posted.seq).catch(() => undefined);
    return posted.id;
  } catch (error) {
    getLogger().warn("work.line_failed", { "thread.id": input.threadId, error: String(error) });
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Workstreams
// ---------------------------------------------------------------------------------------------

export interface WorkstreamCandidate {
  key: string;
  id: string;
  title: string;
  state: string;
}

/**
 * The open workstreams the judge chooses among: the nearest by meaning of their titles (pgvector,
 * when the embedding service answers), then the most recently moved, eight at most.
 *
 * Fork (FORK.md 1.58, live 1129g D25): only the asking agent's own workstreams and those no agent
 * owns (his own, shared streams) are candidates: another agent's workstream is never offered, so
 * its next step and progress note are never written by this agent's work.
 */
export async function shortlistWorkstreams(
  deps: WorkLedgerDeps,
  input: { spaceId: string; userId: string; text: string; botId: string },
): Promise<WorkstreamCandidate[]> {
  const open = await deps.prisma.workstream.findMany({
    where: {
      spaceId: input.spaceId,
      userId: input.userId,
      state: { in: ["now", "next", "parked"] },
      OR: [{ ownerBotId: input.botId }, { ownerBotId: null }],
    },
    orderBy: [{ lastProgressAt: "desc" }, { id: "asc" }],
    take: 60,
    select: { id: true, title: true, state: true },
  });
  if (open.length === 0) return [];
  let ordered = open;
  if (open.length > 8) {
    const vector = await embedderOf(deps)
      ?.embed(input.text)
      .catch(() => undefined);
    if (vector) {
      const near = await deps.prisma
        .$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT "id" FROM "workstreams"
            WHERE "spaceId" = $1 AND "userId" = $2 AND "state" IN ('now','next','parked')
              AND "embedding" IS NOT NULL AND ("ownerBotId" = $4 OR "ownerBotId" IS NULL)
            ORDER BY "embedding" <=> $3::vector LIMIT 6`,
          input.spaceId,
          input.userId,
          vectorLiteral(vector),
          input.botId,
        )
        .catch(() => []);
      const rank = new Map(near.map((row, index) => [row.id, index]));
      ordered = [
        ...open
          .filter((row) => rank.has(row.id))
          .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)),
        ...open.filter((row) => !rank.has(row.id)),
      ];
    }
  }
  return ordered.slice(0, 8).map((row, index) => ({ key: `W${index + 1}`, ...row }));
}

async function embedWorkstream(deps: WorkLedgerDeps, id: string, title: string): Promise<void> {
  const vector = await embedderOf(deps)
    ?.embed(title)
    .catch(() => undefined);
  if (!vector) return;
  await deps.prisma
    .$executeRawUnsafe(
      `UPDATE "workstreams" SET "embedding" = $2::vector, "embeddingHash" = $3 WHERE "id" = $1`,
      id,
      vectorLiteral(vector),
      title,
    )
    .catch(() => undefined);
}

/**
 * Put an item into the workstream the judge named, or open a new one (the safe default). A parked
 * or queued workstream that gets new work is `now` again. Over the soft cap nothing is blocked: the
 * stalest workstream that is not about to finish is parked and he is told in one line.
 */
/**
 * Live fix 1129d (D7): a task the intake judge could not place with confidence (or could not read)
 * goes into the agent's general workstream instead of a topic of its own; it is not counted
 * against the cap and is never parked. Parking lines: at most one per agent per window.
 */
export const GENERAL_WORKSTREAM_TITLE = "Smaller tasks";
export const PARK_NOTICE_WINDOW_MS = 10 * 60_000;
const lastParkNotice = new Map<string, number>();
/** Test seam. */
export function resetParkNotices(): void {
  lastParkNotice.clear();
}

async function generalWorkstream(
  deps: WorkLedgerDeps,
  item: { spaceId: string; userId: string; ownerBotId: string; title: string },
): Promise<{ id: string; created: boolean }> {
  const found = await deps.prisma.workstream.findFirst({
    where: {
      spaceId: item.spaceId,
      userId: item.userId,
      ownerBotId: item.ownerBotId,
      title: GENERAL_WORKSTREAM_TITLE,
      state: { notIn: ["dropped"] },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (found) {
    await deps.prisma.workstream.update({
      where: { id: found.id },
      data: { state: "now", stateReason: null, closedAt: null, lastProgressAt: new Date() },
    });
    return { id: found.id, created: false };
  }
  const stream = await deps.prisma.workstream.create({
    data: {
      spaceId: item.spaceId,
      userId: item.userId,
      title: GENERAL_WORKSTREAM_TITLE,
      state: "now",
      ownerBotId: item.ownerBotId,
      nextStep: item.title,
    },
    select: { id: true },
  });
  return { id: stream.id, created: true };
}

export async function attachWorkstream(
  deps: WorkLedgerDeps,
  item: {
    id: string;
    spaceId: string;
    userId: string;
    ownerBotId: string;
    threadId: string | null;
    title: string;
  },
  judged: WorkIntakeAnswer | WorkJudgeFailure,
  candidates: readonly WorkstreamCandidate[],
  options: { tell?: boolean } = {},
): Promise<{ workstreamId: string; created: boolean; parkedId?: string }> {
  const config = deps.config ?? workLedgerConfig();
  const choice = decideWorkstream({
    judged,
    keys: new Map(candidates.map((candidate) => [candidate.key, candidate.id])),
    minConfidence: config.attachMinConfidence,
  });
  const now = new Date();
  let workstreamId: string;
  let created = false;
  let title = item.title;
  // Fork (FORK.md 1.58, live 1129g D25): a chosen stream of ANOTHER agent is never written (a
  // stale shortlist or a caller's own list): the item opens a topic of its own instead.
  let foreign = false;
  if ("workstreamId" in choice) {
    const chosen = await deps.prisma.workstream.findUnique({
      where: { id: choice.workstreamId },
      select: { ownerBotId: true },
    });
    foreign = Boolean(chosen?.ownerBotId && chosen.ownerBotId !== item.ownerBotId);
    if (foreign)
      getLogger().info("work.workstream_foreign_refused", {
        "workstream.id": choice.workstreamId,
        "work.item_id": item.id,
      });
  }
  const unsure =
    !("workstreamId" in choice) &&
    (typeof judged === "string" || judged.workstreamConfidence < config.attachMinConfidence);
  if (unsure) {
    const general = await generalWorkstream(deps, item);
    workstreamId = general.id;
    created = general.created;
    title = GENERAL_WORKSTREAM_TITLE;
  } else if ("workstreamId" in choice && !foreign) {
    workstreamId = choice.workstreamId;
    const stream = await deps.prisma.workstream.update({
      where: { id: workstreamId },
      data: { state: "now", stateReason: null, closedAt: null, lastProgressAt: now },
      select: { title: true },
    });
    title = stream.title;
  } else {
    title = ("title" in choice && choice.title) || item.title;
    const stream = await deps.prisma.workstream.create({
      data: {
        spaceId: item.spaceId,
        userId: item.userId,
        title,
        state: "now",
        ownerBotId: item.ownerBotId,
        nextStep: item.title,
      },
      select: { id: true },
    });
    workstreamId = stream.id;
    created = true;
    void embedWorkstream(deps, workstreamId, title);
  }
  await deps.prisma.workItem.update({ where: { id: item.id }, data: { workstreamId } });
  let parkedId: string | undefined;
  if (config.nowCap > 0) {
    const streams = await deps.prisma.workstream.findMany({
      where: {
        spaceId: item.spaceId,
        userId: item.userId,
        // Fork (FORK.md 1.57, live D18): the cap counts per agent, so a new agent's topics never
        // park another agent's (the stalest of the SAME agent goes first).
        ownerBotId: item.ownerBotId,
        state: "now",
        title: { not: GENERAL_WORKSTREAM_TITLE },
      },
      select: { id: true, title: true, lastProgressAt: true, ownerBotId: true },
    });
    if (streams.length > config.nowCap) {
      const items = await deps.prisma.workItem.findMany({
        where: { workstreamId: { in: streams.map((stream) => stream.id) } },
        select: { workstreamId: true, state: true },
      });
      const park = workstreamToPark({
        cap: config.nowCap,
        newId: workstreamId,
        now: streams.map((stream) => {
          const own = items.filter((row) => row.workstreamId === stream.id);
          return {
            ...stream,
            openItems: own.filter((row) => LIVE.includes(row.state)).length,
            doneItems: own.filter((row) => row.state.startsWith("done")).length,
          };
        }),
      });
      if (park) {
        const parked = await deps.prisma.workstream.updateMany({
          where: { id: park.id, state: "now" },
          data: { state: "parked", stateReason: `parked when "${title}" started (over the cap)` },
        });
        if (parked.count > 0) {
          parkedId = park.id;
          // D7: told only in the chat of the agent whose topic it is, once per window.
          const owner = streams.find((stream) => stream.id === park.id)?.ownerBotId;
          const last = lastParkNotice.get(item.ownerBotId) ?? 0;
          const tell =
            options.tell !== false &&
            Boolean(item.threadId) &&
            owner === item.ownerBotId &&
            now.getTime() - last >= PARK_NOTICE_WINDOW_MS;
          getLogger().info("work.workstream_parked", {
            "workstream.id": park.id,
            "workstream.for": workstreamId,
            "workstream.cap": config.nowCap,
            "workstream.told": tell,
          });
          if (tell) lastParkNotice.set(item.ownerBotId, now.getTime());
          if (tell && item.threadId)
            await postWorkLine(deps, {
              spaceId: item.spaceId,
              threadId: item.threadId,
              botId: item.ownerBotId,
              text: parkedNotice({ started: title, parked: park.title, cap: config.nowCap }),
              unread: false,
            });
        }
      }
    }
  }
  return { workstreamId, created, ...(parkedId ? { parkedId } : {}) };
}

/** After an item moved: its workstream's progress, what it waits on, and its own end. */
export async function refreshWorkstream(
  prisma: PrismaClient,
  workstreamId: string | null | undefined,
  note?: string | undefined,
): Promise<void> {
  if (!workstreamId) return;
  const items = await prisma.workItem.findMany({
    where: { workstreamId },
    orderBy: { lastProgressAt: "desc" },
    select: { state: true, title: true, lastProgressAt: true },
  });
  if (items.length === 0) return;
  const states = items.map((item) => item.state);
  const done = workstreamIsDone(states);
  const next = items.find((item) => LIVE.includes(item.state));
  const waitingOn = states.includes("waiting_on_owner")
    ? "owner"
    : states.includes("waiting_on_agent")
      ? "agent"
      : "nothing";
  const stream = await prisma.workstream.findUnique({
    where: { id: workstreamId },
    select: { state: true },
  });
  if (!stream) return;
  await prisma.workstream.update({
    where: { id: workstreamId },
    data: {
      waitingOn,
      nextStep: next?.title ?? null,
      lastProgressAt: items[0]?.lastProgressAt ?? new Date(),
      ...(note ? { lastProgressNote: note } : {}),
      ...(done && stream.state !== "dropped"
        ? {
            state: "done",
            stateReason: "every item is finished and reported",
            closedAt: new Date(),
          }
        : stream.state === "done"
          ? { state: "now", stateReason: null, closedAt: null }
          : {}),
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------------------------

export interface WorkMessage {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  messageId: string;
  text: string;
  /** Runs the send itself started for the message. */
  runIds?: readonly string[] | undefined;
  /** How the router read it, when the chat had work in flight (1.42). */
  route?:
    | {
        intent: string;
        action?: string | undefined;
        basis: string;
        addsRequirement: boolean;
        targetRunId: string | null;
        startedRunIds: readonly string[];
        stoppedRunId?: string | undefined;
      }
    | undefined;
  /** Backfill: no chat line, no open-work item, the item's time is the message's. */
  backfill?: { at: Date } | undefined;
  /** Decide (the judge is asked) and write nothing. */
  dryRun?: boolean | undefined;
}

export type WorkIntakeOutcome =
  | { tracked: false; basis: string }
  | {
      tracked: true;
      basis: string;
      itemId: string;
      created: boolean;
      carried?: boolean;
      title?: string;
    };

/** Routes the person settled by a tap or a listed option: never work of their own. */
const CERTAIN_ANSWER_BASES = new Set(["reply_to_question", "question_option"]);

/**
 * Keep a work item for a message of his that is work. Idempotent per message. The intake judge
 * decides (task, question or chat; the title; the workstream); when it does not answer, the item
 * is kept as `unjudged` and the worker pass asks again.
 */
export async function recordWorkFromMessage(
  deps: WorkLedgerDeps,
  message: WorkMessage,
): Promise<WorkIntakeOutcome> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled) return { tracked: false, basis: "disabled" };
  const text = message.text.trim();
  if (!text) return { tracked: false, basis: "no_text" };
  const { route } = message;
  if (route && route.intent === "answer" && CERTAIN_ANSWER_BASES.has(route.basis))
    return { tracked: false, basis: "certain_answer" };
  const { prisma } = deps;
  const existing = await prisma.workItem.findUnique({
    where: { sourceMessageId: message.messageId },
    select: { id: true },
  });
  if (existing) return { tracked: true, basis: "existing", itemId: existing.id, created: false };
  await contentEncryptionOf(prisma)?.ring.all(message.spaceId);

  const candidates = config.workstreams
    ? await shortlistWorkstreams(deps, { ...message, text }).catch(() => [])
    : [];
  const judged = await (
    deps.intakeJudge ??
    ((input: string) =>
      // The item is not written yet: a short wait for a judge slot (FORK.md 1.52), then it is
      // kept as `unjudged` and the worker's pass asks again.
      judgeWorkIntake(input, config, {
        queueWaitMs: Math.min(WORK_FIRST_QUEUE_WAIT_MS, judgeQueueWaitMs("p2")),
      }))
  )(
    workIntakeInput({
      message: text,
      routedAs: route
        ? `${route.intent}${route.action ? `/${route.action}` : ""}${route.addsRequirement ? " (adds a requirement)" : ""}`
        : undefined,
      recentTurns: await recentTurns(prisma, message.threadId, message.messageId).catch(() => []),
      workstreams: candidates,
    }),
  ).catch(() => ({ answer: "error" as const, ms: 0 }));
  const decision = decideWorkIntake({
    judged: judged.answer,
    routeAddsRequirement: route?.intent === "addition" && route.addsRequirement,
    minConfidence: config.intakeMinConfidence,
  });
  const log = {
    "message.id": message.messageId,
    "thread.id": message.threadId,
    "bot.id": message.botId,
    "work.basis": decision.basis,
    "work.kind": decision.kind,
    "work.confidence": decision.confidence,
    "work.route": route ? `${route.intent}:${route.basis}` : undefined,
    "work.judge_ms": judged.ms,
  };
  if (!decision.track) {
    getLogger().info("work.intake", { ...log, "work.tracked": false });
    return { tracked: false, basis: decision.basis };
  }
  const answer = typeof judged.answer === "string" ? undefined : judged.answer;
  let title = (decision.basis !== "unjudged" && answer?.title) || fallbackWorkTitle(text);
  const now = message.backfill?.at ?? new Date();
  if (message.dryRun)
    return { tracked: true, basis: decision.basis, itemId: "", created: false, title };

  // A replacement of work in flight (override) is the same piece of work, redone: the items the
  // stopped or steered task carried move to the run that goes on with the message.
  if (route?.intent === "override") {
    const from = route.stoppedRunId ?? route.targetRunId;
    const to = route.startedRunIds[0] ?? route.targetRunId;
    const carried = from
      ? await prisma.workItem.findMany({
          where: { spaceId: message.spaceId, runId: from, state: { in: LIVE } },
          select: { id: true, workstreamId: true },
        })
      : [];
    if (carried.length > 0) {
      await prisma.workItem.updateMany({
        where: { id: { in: carried.map((row) => row.id) } },
        data: {
          runId: to,
          state: "working",
          stateReason: null,
          lastProgressAt: now,
          lastProgressNote:
            route.action === "replace"
              ? "restarted with his new instruction"
              : "he changed a detail; the task goes on with it",
        },
      });
      getLogger().info("work.intake", { ...log, "work.tracked": true, "work.carried": true });
      const first = carried[0];
      return {
        tracked: true,
        basis: "carried",
        itemId: first ? first.id : "",
        created: false,
        carried: true,
      };
    }
  }

  const attached = Boolean(route && route.intent !== "new_task" && route.intent !== "override");
  const kind: WorkItemKind =
    route?.intent === "override" ? "replace" : attached ? "addition" : "new_task";
  const runId = attached
    ? (route?.targetRunId ?? null)
    : (route?.startedRunIds[0] ?? message.runIds?.[0] ?? null);
  const state: WorkItemState = message.backfill ? "open" : attached ? "open" : "working";
  // Fork (FORK.md 1.54, live D6): he removed the message from the queue while its intake was
  // read: kept, as dropped by him (nothing to remind anyone of, nothing to tell him).
  const withdrawn = await removedFromQueue(prisma, message.messageId);
  // Fork (FORK.md 1.56, live 1129e D13): he edited the waiting task while its intake was read:
  // the item says his new words (the edit's own update found no item to change yet). An
  // addition's edit rewrites its message itself, so its text is already the new one.
  const edited =
    !withdrawn && !attached && runId
      ? await editedRequest(prisma, { runId, sourceMessageId: message.messageId }).catch(
          () => undefined,
        )
      : undefined;
  if (edited) title = taskTitle(edited).slice(0, 140);
  let itemId: string;
  try {
    const item = await prisma.workItem.create({
      data: {
        ...(withdrawn
          ? { stateReason: QUEUE_REMOVED_REASON, closedAt: now, stallToldAt: now }
          : {}),
        spaceId: message.spaceId,
        userId: message.userId,
        threadId: message.threadId,
        sourceMessageId: message.messageId,
        sourceKind: message.backfill ? "backfill" : "message",
        ownerBotId: message.botId,
        title,
        state: withdrawn ? "dropped" : state,
        kind,
        judgeBasis: decision.basis,
        runId,
        lastProgressAt: now,
        lastProgressNote: attached ? "added to a task in flight" : null,
        createdAt: now,
      },
      select: { id: true },
    });
    itemId = item.id;
  } catch (error) {
    // Two routes of one message (a replayed send): the first one's row stands.
    const row = await prisma.workItem.findUnique({
      where: { sourceMessageId: message.messageId },
      select: { id: true },
    });
    if (!row) throw error;
    return { tracked: true, basis: "existing", itemId: row.id, created: false };
  }
  getLogger().info("work.intake", { ...log, "work.tracked": true, "work.item_id": itemId });
  // Fork (FORK.md 1.56, N9): a question its run put to him before this item was written (the
  // intake judge is late) is linked now, so the item's own paths (1.54 trigger, D12) find it.
  if (runId && !attached && !withdrawn && !message.backfill)
    await linkEarlierCards(prisma, { spaceId: message.spaceId, itemId, runId }).catch((error) =>
      getLogger().warn("work.card_link_failed", { "work.item_id": itemId, error: String(error) }),
    );
  // Fork (integration 1129): a brief (1.49) written for this message before the judge answered is
  // linked now; while it waits for him the item reads "waiting on owner: brief".
  if (!message.backfill) {
    const linked = await linkWorkItemToBrief(prisma, {
      id: itemId,
      spaceId: message.spaceId,
      sourceMessageId: message.messageId,
      runId,
    }).catch(() => undefined);
    if (linked)
      await stampBriefCards({ prisma, events: deps.events }, linked.briefId).catch(() => undefined);
  }

  // An addition is kept as the agent's open item for this chat too (1.33, 1.43), whatever decided
  // the route: the run that ends without doing it is continued for it.
  if (attached && !message.backfill && config.fallbackOpenItem)
    await mirrorOpenItem(prisma, { ...message, itemId, title }).catch((error) =>
      getLogger().warn("work.open_item_failed", { "message.id": message.messageId, error }),
    );
  if (config.workstreams && decision.basis !== "unjudged")
    await attachWorkstream(
      deps,
      {
        id: itemId,
        spaceId: message.spaceId,
        userId: message.userId,
        ownerBotId: message.botId,
        threadId: message.threadId,
        title,
      },
      judged.answer,
      candidates,
      { tell: !message.backfill },
    ).catch((error) =>
      getLogger().warn("work.workstream_failed", { "work.item_id": itemId, error }),
    );
  // The run may have ended while the judge read the message (a quick task): its ending is put
  // to the ending judge now instead of waiting for the worker pass.
  if (runId && !message.backfill)
    await settleIfRunEnded(deps, runId).catch((error) =>
      getLogger().warn("work.late_ending_failed", { "work.item_id": itemId, error }),
    );
  return { tracked: true, basis: decision.basis, itemId, created: true };
}

async function settleIfRunEnded(deps: WorkLedgerDeps, runId: string): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: {
      id: true,
      spaceId: true,
      botId: true,
      threadId: true,
      trigger: true,
      status: true,
      sourceMessageId: true,
      delegatedFromRunId: true,
    },
  });
  if (!run || !["completed", "failed", "cancelled"].includes(run.status)) return;
  // A completed run that was continued hands its items to the continuation at its own end; here
  // only a run with nothing after it is settled (the pass handles the rest).
  if (run.status !== "completed") return;
  const after = await deps.prisma.run.count({
    where: {
      threadId: run.threadId,
      botId: run.botId,
      id: { not: run.id },
      status: { in: [...ACTIVE_RUN_STATUSES] },
    },
  });
  if (after > 0) return;
  await noteRunEnded(deps, run, { status: "completed" });
}

/** The open-work item of an addition: the router's own when it made one, else a new one. */
async function mirrorOpenItem(
  prisma: PrismaClient,
  input: WorkMessage & { itemId: string; title: string },
): Promise<void> {
  const tag = `${ROUTED_ITEM_NOTE_TAG}${input.messageId} `;
  const found = await prisma.scratchpadItem.findFirst({
    where: { spaceId: input.spaceId, botId: input.botId, notes: { contains: tag } },
    select: { id: true },
  });
  const steering = found
    ? null
    : await prisma.steeringMessage.findFirst({
        where: { messageId: input.messageId, botId: input.botId },
        select: { id: true },
      });
  const row =
    found ??
    (await prisma.scratchpadItem.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        userId: input.userId,
        threadId: input.threadId,
        title: `He added: ${fallbackWorkTitle(input.text, 160)}`,
        notes: routedItemNotes({
          messageId: input.messageId,
          steeringId: steering?.id ?? "none",
        }),
        status: "open",
      },
      select: { id: true },
    }));
  await prisma.workItem
    .update({ where: { id: input.itemId }, data: { scratchpadItemId: row.id } })
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Endings
// ---------------------------------------------------------------------------------------------

export interface EndedWorkRun {
  id: string;
  spaceId: string;
  botId: string;
  threadId: string;
  trigger: string;
  sourceMessageId?: string | null;
  delegatedFromRunId?: string | null;
}

interface RunEvidence {
  steps: string[];
  filesWritten: string[];
  reply: string;
  replyMessageId: string | null;
  artifactIds: string[];
}

async function runEvidence(
  prisma: PrismaClient,
  run: Pick<EndedWorkRun, "id" | "threadId">,
  replyText?: string,
): Promise<RunEvidence> {
  const [called, written] = await Promise.all([
    prisma.event.findMany({
      where: { runId: run.id, type: "agent.tool.called" },
      orderBy: { seq: "desc" },
      take: 60,
      select: { payload: true },
    }),
    prisma.message.findMany({
      where: { threadId: run.threadId, runId: run.id, role: "bot" },
      orderBy: { seq: "desc" },
      take: 12,
      select: { id: true, blocks: true },
    }),
  ]);
  const steps: string[] = [];
  const filesWritten: string[] = [];
  for (const event of called.reverse()) {
    const payload = event.payload as { name?: unknown; wrote?: unknown } | null;
    if (typeof payload?.name === "string") steps.push(payload.name);
    if (Array.isArray(payload?.wrote))
      for (const file of payload.wrote) if (typeof file === "string") filesWritten.push(file);
  }
  const artifactIds: string[] = [];
  let reply = replyText?.trim() ?? "";
  let replyMessageId: string | null = null;
  for (const row of written) {
    const blocks = storedMessageBlocks(row);
    for (const block of blocks)
      if (
        (block.kind === "file" || block.kind === "image") &&
        !artifactIds.includes(block.artifactId)
      )
        artifactIds.push(block.artifactId);
    const text = textOfBlocks(blocks);
    if (text && !replyMessageId) {
      replyMessageId = row.id;
      if (!reply) reply = text;
    }
  }
  return { steps, filesWritten, reply, replyMessageId, artifactIds };
}

/** One answer per run and item, shared by the open item's close and the work item's move. */
const endingVerdicts = new Map<
  string,
  Promise<{ answer: WorkEndingAnswer | WorkJudgeFailure; ms: number }>
>();

export function forgetWorkEndingVerdicts(): void {
  endingVerdicts.clear();
}

/**
 * The ending judge's word on one item for one ended run. `key` names the item across its two
 * records (the message id, else the item id), so the question is asked once.
 */
export async function judgeItemEnding(
  deps: WorkLedgerDeps,
  run: Pick<EndedWorkRun, "id" | "threadId">,
  item: { key: string; title: string; request?: string | undefined },
  facts: { replyText?: string | undefined; askedPerson?: boolean | undefined } = {},
): Promise<WorkEndingAnswer | WorkJudgeFailure> {
  const config = deps.config ?? workLedgerConfig();
  const cacheKey = `${run.id}:${item.key}`;
  let pending = endingVerdicts.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const evidence = await runEvidence(deps.prisma, run, facts.replyText);
      const input = workEndingInput({
        title: item.title,
        request: item.request,
        steps: evidence.steps,
        filesWritten: evidence.filesWritten,
        finalReply: evidence.reply,
        askedPerson: facts.askedPerson,
      });
      return (
        deps.endingJudge ??
        ((text: string) =>
          judgeWorkEnding(
            text,
            config,
            // At a run's end the worker's job waits for this: a short wait for a judge slot
            // (FORK.md 1.52), then the item stays as it is and the worker's pass, which sets
            // `patientJudges`, asks again and may wait the class's minutes.
            deps.patientJudges
              ? {}
              : { queueWaitMs: Math.min(WORK_FIRST_QUEUE_WAIT_MS, judgeQueueWaitMs("p2")) },
          ))
      )(input);
    })().catch(() => ({ answer: "error" as const, ms: 0 }));
    endingVerdicts.set(cacheKey, pending);
    // Fork (FORK.md 1.52): only a verdict is remembered. A judge that did not answer (no slot,
    // timeout, error) is asked again by the worker's pass (stall-watch `syncWithRuns`).
    const asked = pending;
    void asked.then((judged) => {
      if (typeof judged.answer === "string" && endingVerdicts.get(cacheKey) === asked)
        endingVerdicts.delete(cacheKey);
    });
    if (endingVerdicts.size > 400) {
      const oldest = endingVerdicts.keys().next().value;
      if (oldest) endingVerdicts.delete(oldest);
    }
  }
  return (await pending).answer;
}

export interface RunEndFacts {
  /** completed | failed | cancelled */
  status: string;
  statusReason?: string | undefined;
  replyText?: string | undefined;
  /** A continuation the open-work rule started for this run. */
  continuationRunId?: string | undefined;
  /** Helpers, queued helpers, requests to other agents and shell jobs still out for this chat. */
  othersWorking?: boolean | undefined;
  /** A card or question of this task is open for him. */
  waitingOnPerson?: boolean | undefined;
}

/**
 * Move the items a run carried, now that it ended: the ones it started for or took (their source
 * message is the run's or was attached to it), and this chat's open items no live run carries (so
 * the next run in the chat answers for them). Returns the items moved.
 */
export async function noteRunEnded(
  deps: WorkLedgerDeps,
  run: EndedWorkRun,
  facts: RunEndFacts,
): Promise<Array<{ id: string; state: string }>> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled) return [];
  // A side reply ("noted") and a helper never end a piece of work.
  if (run.trigger === TALK_RUN_TRIGGER || run.trigger === BACKGROUND_HELPER_TRIGGER) return [];
  const { prisma } = deps;
  const taken = await prisma.message.findMany({
    where: { threadId: run.threadId, runId: run.id, role: "user" },
    select: { id: true },
    take: 40,
  });
  const messageIds = [
    ...new Set([
      ...taken.map((row) => row.id),
      ...(run.sourceMessageId ? [run.sourceMessageId] : []),
    ]),
  ];
  const select = {
    id: true,
    title: true,
    state: true,
    runId: true,
    sourceMessageId: true,
    scratchpadItemId: true,
    workstreamId: true,
    kind: true,
    briefId: true,
    stateReason: true,
  } as const;
  const own = await prisma.workItem.findMany({
    where: {
      spaceId: run.spaceId,
      OR: [
        {
          state: { in: LIVE },
          OR: [
            { runId: run.id },
            ...(messageIds.length ? [{ sourceMessageId: { in: messageIds } }] : []),
          ],
        },
        // Marked done by the agent during this run (work_update): told only if the reply says so.
        { state: "done_untold", runId: run.id, stateReason: AGENT_DONE_REASON },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: 8,
    select,
  });
  // Orphans: open items of this agent in this chat whose run is gone. Only a completed run can
  // have done them.
  const others =
    facts.status === "completed" && own.length < 8
      ? await prisma.workItem.findMany({
          where: {
            spaceId: run.spaceId,
            threadId: run.threadId,
            ownerBotId: run.botId,
            state: { in: ["open", "stalled"] },
            id: { notIn: own.map((item) => item.id) },
          },
          orderBy: { createdAt: "desc" },
          take: 8 - own.length,
          select,
        })
      : [];
  const carriers = others.flatMap((item) => (item.runId ? [item.runId] : []));
  const alive = carriers.length
    ? new Set(
        (
          await prisma.run.findMany({
            where: { id: { in: carriers }, status: { in: [...ACTIVE_RUN_STATUSES] } },
            select: { id: true },
          })
        ).map((row) => row.id),
      )
    : new Set<string>();
  const orphans = others.filter((item) => !item.runId || !alive.has(item.runId));
  const moved: Array<{ id: string; state: string }> = [];
  const evidence =
    own.length + orphans.length > 0 ? await runEvidence(prisma, run, facts.replyText) : undefined;
  for (const item of [...own, ...orphans]) {
    const orphan = !own.includes(item);
    const judged =
      facts.status === "completed"
        ? await judgeItemEnding(
            deps,
            run,
            {
              key: item.sourceMessageId ?? item.id,
              title: item.title,
              request: await requestText(prisma, item).catch(() => ""),
            },
            { replyText: facts.replyText, askedPerson: facts.waitingOnPerson },
          )
        : ("off" as const);
    const ending = decideWorkEnding({
      status: facts.status,
      statusReason: facts.statusReason,
      judged,
      hasReply: Boolean(evidence?.reply),
      carriedOn: Boolean(facts.continuationRunId),
      othersWorking: facts.othersWorking === true,
      waitingOnPerson: facts.waitingOnPerson === true,
      doneMinConfidence: config.doneMinConfidence,
    });
    // Fork (integration 1129): an item left to do whose brief (1.49) waits for him waits on him,
    // and says so; it is not "open" for the stall watch to remind an agent about.
    const briefWait =
      ending.state === "open" || ending.state === "waiting_on_owner"
        ? await briefWaitReasonOf(prisma, item)
        : undefined;
    let decision: WorkEndingDecision = briefWait
      ? { ...ending, state: "waiting_on_owner" as const, reason: briefWait }
      : ending;
    // Fork (FORK.md 1.54, live D6): a run cancelled because he removed its message from the
    // queue ended by his own act: the item is dropped (no stall, no chat line, no inbox item),
    // also when its intake was written after the removal.
    const withdrawn =
      facts.status === "cancelled" && (await removedFromQueue(prisma, item.sourceMessageId));
    if (withdrawn) decision = { state: "dropped", reason: QUEUE_REMOVED_REASON, result: false };
    // Fork (FORK.md 1.56, live 1129e D15): he stopped the run (his Stop marked the item in the
    // same transaction). His act, like a queue removal: dropped, quietly; done only when the
    // ending judge reads the run's reply as done.
    const stopped =
      !withdrawn &&
      facts.status === "cancelled" &&
      item.stateReason === RUN_STOPPED_BY_OWNER_REASON;
    if (stopped) {
      const read = evidence?.reply
        ? await judgeItemEnding(
            deps,
            run,
            {
              key: item.sourceMessageId ?? item.id,
              title: item.title,
              request: await requestText(prisma, item).catch(() => ""),
            },
            { replyText: facts.replyText },
          )
        : ("off" as const);
      const asDone = decideWorkEnding({
        status: "completed",
        judged: read,
        hasReply: Boolean(evidence?.reply),
        carriedOn: false,
        othersWorking: false,
        waitingOnPerson: false,
        doneMinConfidence: config.doneMinConfidence,
      });
      decision =
        asDone.state === "done_told" || asDone.state === "done_untold"
          ? asDone
          : { state: "dropped", reason: RUN_STOPPED_BY_OWNER_REASON, result: false };
    }
    // The agent's own "done" is only ever upgraded to told, never reopened by the judge.
    if (item.state === "done_untold" && decision.state !== "done_told") continue;
    // An orphan the run did not touch stays exactly as it was (stalled stays stalled).
    if (orphan && !["done_told", "done_untold", "dropped"].includes(decision.state)) continue;
    const closed = ["done_told", "done_untold", "dropped"].includes(decision.state);
    const now = new Date();
    const didSomething =
      closed ||
      decision.state === "working" ||
      (typeof judged !== "string" && judged.handled !== "not_done");
    // Integration 1129: files attached to the reply after it was read here (the auto-attach is
    // not waited for) belong to the result too.
    const resultFiles =
      decision.result && evidence
        ? [
            ...new Set([
              ...evidence.artifactIds,
              ...(evidence.replyMessageId
                ? await prisma.artifact
                    .findMany({
                      where: { messageId: evidence.replyMessageId, runId: run.id },
                      select: { id: true },
                    })
                    .then((rows) => rows.map((row) => row.id))
                    .catch(() => [] as string[])
                : []),
            ]),
          ]
        : [];
    const changed = await prisma.workItem.updateMany({
      where: { id: item.id, state: { in: [...LIVE, "done_untold"] } },
      data: {
        state: decision.state,
        stateReason: decision.reason ?? null,
        runId: facts.continuationRunId ?? item.runId ?? run.id,
        ...(decision.progress ? { lastProgressNote: decision.progress } : {}),
        // Progress is something done: an ending that did nothing does not restart the clock.
        ...(didSomething ? { lastProgressAt: now } : {}),
        ...(decision.result && evidence
          ? { resultMessageId: evidence.replyMessageId, resultArtifactIds: resultFiles }
          : {}),
        ...(decision.state === "stalled" ? { stalledAt: now } : { stalledAt: null }),
        ...(closed ? { closedAt: now } : {}),
        // His own act: nothing to tell him.
        ...(withdrawn || stopped ? { stallToldAt: now } : {}),
      },
    });
    if (changed.count === 0) continue;
    if (resultFiles.length)
      await prisma.artifact
        .updateMany({
          where: { id: { in: resultFiles }, workItemId: null },
          data: { workItemId: item.id },
        })
        .catch(() => undefined);
    moved.push({ id: item.id, state: decision.state });
    getLogger().info("work.item_moved", {
      "work.item_id": item.id,
      "run.id": run.id,
      "work.from": item.state,
      "work.state": decision.state,
      "work.verdict": typeof judged === "string" ? judged : judged.handled,
      "work.run_status": facts.status,
    });
    // The agent's mirror of a finished item is finished too, so it starts no continuation.
    if (closed && item.scratchpadItemId)
      await prisma.scratchpadItem
        .updateMany({
          where: { id: item.scratchpadItemId, status: { in: ["open", "parked"] } },
          data: { status: "done" },
        })
        .catch(() => undefined);
    await refreshWorkstream(prisma, item.workstreamId, decision.progress).catch(() => undefined);
  }
  return moved;
}

/**
 * What an item asks for, as the ending judge reads it: his message, or every request he merged
 * into the queued task that carries the item (FORK.md 1.48), numbered in the order of the queue.
 */
async function requestText(
  prisma: PrismaClient,
  item: { runId: string | null; sourceMessageId: string | null },
): Promise<string> {
  const merged = await mergedRequestIds(prisma, item).catch(() => []);
  if (!merged.length) {
    // Fork (FORK.md 1.54, live D5): a waiting task he edited asks for his NEW words (the task's
    // brief), not the message he first sent.
    const edited = await editedRequest(prisma, item).catch(() => undefined);
    return edited ?? messageText(prisma, item.sourceMessageId);
  }
  const texts = await Promise.all(merged.map((id) => messageText(prisma, id).catch(() => "")));
  return texts
    .filter(Boolean)
    .map((text, index) => `${index + 1}. ${text}`)
    .join("\n");
}

/** The brief of the run's task when he edited the waiting task's words (else undefined). */
async function editedRequest(
  prisma: PrismaClient,
  item: { runId: string | null; sourceMessageId: string | null },
): Promise<string | undefined> {
  if (!item.runId || !item.sourceMessageId) return undefined;
  const message = await prisma.message.findUnique({
    where: { id: item.sourceMessageId },
    select: { queueState: true },
  });
  if (message?.queueState !== "edited") return undefined;
  const run = await prisma.run.findUnique({
    where: { id: item.runId },
    select: { task: { select: { prompt: true } } },
  });
  const brief = run?.task?.prompt ? queueBriefText(run.task.prompt).trim() : "";
  return brief || undefined;
}

/** Open inbox items a run asked before its work item existed: linked to the item (N9). */
async function linkEarlierCards(
  prisma: PrismaClient,
  input: { spaceId: string; itemId: string; runId: string },
): Promise<number> {
  const linked = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE "owner_inbox_items" SET "workItemId" = ${input.itemId}, "updatedAt" = now()
     WHERE "spaceId" = ${input.spaceId} AND "state" = 'open' AND "workItemId" IS NULL
       AND "kind" NOT IN ('brief', 'direction')
       AND "askers" @> jsonb_build_array(jsonb_build_object('runId', ${input.runId}::text))
    RETURNING "id"`;
  const first = linked[0];
  if (first)
    await prisma.workItem.updateMany({
      where: { id: input.itemId, inboxItemId: null },
      data: { inboxItemId: first.id },
    });
  return linked.length;
}

/** Fork (FORK.md 1.54): he removed this message from the chat queue (1.48). */
async function removedFromQueue(
  prisma: PrismaClient | Prisma.TransactionClient,
  messageId: string | null | undefined,
): Promise<boolean> {
  if (!messageId) return false;
  const row = await prisma.message
    .findUnique({ where: { id: messageId }, select: { queueState: true } })
    .catch(() => null);
  return row?.queueState === "removed";
}

/** The run of the asking agent that a delegated run (a helper, a request) works for. */
async function askingRunId(prisma: PrismaClient, run: EndedWorkRun): Promise<string | null> {
  if (run.delegatedFromRunId) return run.delegatedFromRunId;
  if (!run.sourceMessageId) return null;
  const source = await prisma.message.findUnique({
    where: { id: run.sourceMessageId },
    select: { id: true, blocks: true },
  });
  if (!source) return null;
  for (const block of storedMessageBlocks(source)) {
    if (block.kind !== "bot_message_received" || !block.returnToMessageId) continue;
    const echo = await prisma.message.findUnique({
      where: { id: block.returnToMessageId },
      select: { runId: true },
    });
    if (echo?.runId) return echo.runId;
  }
  return null;
}

/**
 * Note a part somebody else holds or held: a background helper, or a request to another agent.
 * `state` is working while it runs, then done, failed or stopped. The item's clock moves when a
 * part ends (that is progress the owner agent will be handed).
 */
export async function noteDelegation(
  deps: WorkLedgerDeps,
  run: EndedWorkRun,
  input: { state: "working" | "done" | "failed" | "stopped"; title?: string | undefined },
): Promise<string[]> {
  const config = deps.config ?? workLedgerConfig();
  if (!config.enabled) return [];
  const { prisma } = deps;
  const asking = await askingRunId(prisma, run);
  if (!asking) return [];
  // The item the asking run carries; a continuation's or a result run's item is its origin's.
  const chain = [asking];
  const origin = await prisma.run.findUnique({
    where: { id: asking },
    select: { delegatedFromRunId: true },
  });
  if (origin?.delegatedFromRunId) chain.push(origin.delegatedFromRunId);
  const items = await prisma.workItem.findMany({
    where: { spaceId: run.spaceId, runId: { in: chain }, state: { in: LIVE } },
    select: { id: true, delegations: true, state: true, workstreamId: true },
    take: 8,
  });
  const at = new Date();
  const touched: string[] = [];
  for (const item of items) {
    const list = (Array.isArray(item.delegations)
      ? item.delegations
      : []) as unknown as WorkDelegation[];
    const entry: WorkDelegation = {
      botId: run.botId,
      runId: run.id,
      kind: run.trigger === BACKGROUND_HELPER_TRIGGER ? "helper" : "agent",
      title: input.title ?? list.find((row) => row.runId === run.id)?.title ?? "",
      state: input.state,
      at: at.toISOString(),
    };
    const known = list.find((row) => row.runId === run.id);
    if (known?.state === input.state) continue;
    const next = [...list.filter((row) => row.runId !== run.id), entry].slice(-20);
    const ended = input.state !== "working";
    await prisma.workItem.update({
      where: { id: item.id },
      data: {
        delegations: next as unknown as Prisma.InputJsonValue,
        ...(ended
          ? {
              lastProgressAt: at,
              lastProgressNote: `a ${entry.kind === "helper" ? "helper" : "request to another agent"} ${input.state === "done" ? "finished" : input.state}`,
            }
          : item.state === "open"
            ? { state: "working" }
            : {}),
      },
    });
    touched.push(item.id);
  }
  return touched;
}
