/**
 * Fork (FORK.md 1.49): brief lock. See packages/contracts/src/briefs/briefs.ts for the design and
 * packages/core/src/runs/brief-gate.ts for the judge and its rule.
 *
 * Seams (each a no-op with BRIEF_GATE=0):
 * - briefPromptState (run-assembly-context.ts): for a run the owner started, judges his message
 *   (brief gate and, in pivot.ts, change of direction), binds the run to the brief it works under
 *   and returns what the prompt says (briefInstruction, beside the plan line).
 * - brief_write tool (run-tools-messaging.ts): writes or revises a brief (locked by the agent as a
 *   notice, or a card waiting for the owner), posts the cheap directions for his pick, records the
 *   acceptance results.
 * - briefGateForHandoff (message_bot request, run_subagent): no hand-off before the brief the
 *   gate asked for exists / is locked, none while the budget is spent or a change of direction
 *   waits; the locked brief rides with every request handed on.
 * - briefToolHold (run-tool-gate.ts): while a brief's budget is spent or a change of direction
 *   waits, the expensive and outward tools of its runs are refused with the reason.
 * - decideBrief / pickBriefDirection / decideBriefBudget (API): the card's buttons.
 *
 * Nothing waits on a card: the run that posts one ends, the owner's answer is his message, which
 * starts the next run (as plan cards do).
 */
import { randomUUID } from "node:crypto";
import type {
  Brief,
  BriefBlock,
  BriefBudget,
  BriefCardStatus,
  BriefDirection,
  BriefEdit,
  BriefQuestion,
  BriefReference,
  BriefSpent,
  DirectionChangeBlock,
  MessageBlock,
} from "@rakazo/contracts";
import type {
  GateCoverCandidate,
  GateDecision,
  JudgeOverhead,
  WorkBriefContext,
} from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  BOT_MESSAGE_MAX_LENGTH,
  briefGateJudgeInput,
  decideBriefGate,
  stripDirectionMarker,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  readMessageBlocks,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { startPlatformContinuation } from "../decisions/continuation.js";
import type { DecisionJudgeOptions } from "../decisions/judge.js";
import type { JudgeTicket } from "../judges/scheduler.js";
import { judgeQueueWaitMs, judgeTicket, RUN_WAITS_QUEUE_WAIT_MS } from "../judges/scheduler.js";
import { messageRuleState } from "../memory/message-rule.js";
import { agentOnlyNote } from "../memory/rule-scope.js";
import { workLedgerConfig } from "../work-ledger/config.js";
import {
  linkBriefToWork,
  noteBriefAnswered,
  noteBriefRun,
  noteBriefWaiting,
} from "../work-ledger/links.js";
import type { BriefConfig } from "./config.js";
import { briefConfig } from "./config.js";
import type { Judged, JudgeOptions } from "./judge.js";
import { judgeBriefGate } from "./judge.js";
import type { BriefWordsJudge, BriefWordsSettled } from "./owner-words.js";
import { BRIEF_WORDS_UNREAD_NOTE, settleBriefByOwnerWords } from "./owner-words.js";
import type { BriefRow, BriefStore, ChangeRow, GateRow } from "./store.js";
import { createBriefStore } from "./store.js";

type Events = { notify(threadId: string, seq: number): Promise<void> };
export type BriefDeps = { prisma: PrismaClient; events?: Events | undefined };

/** Runs a person's message starts (the same set plan confirmation reads). */
export const BRIEF_TRIGGERS = new Set(["user", "follow_up"]);
/** Runs that carry out someone else's request: the work was sized where it was given. */
const DELEGATED_TRIGGERS = new Set(["bot_message", "helper", "helper_result", "handoff"]);

export interface BriefRun {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  trigger: string;
  sourceMessageId: string | null;
  delegatedFromRunId?: string | null | undefined;
}

/**
 * Fork (integration 1129): a write into the work ledger (1.45) on behalf of a brief. Skipped with
 * WORK_LEDGER=0 and never fails the brief: the ledger follows the brief, not the reverse.
 */
async function workLink<T>(write: () => Promise<T>): Promise<T | undefined> {
  if (!workLedgerConfig().enabled) return undefined;
  try {
    return await write();
  } catch (error) {
    getLogger().warn("brief.work_link_failed", { error: String(error) });
    return undefined;
  }
}

/** The run works under the brief from here: it counts toward the budget and carries the item. */
async function bindRun(
  deps: BriefDeps,
  store: BriefStore,
  row: BriefRow,
  run: BriefRun,
): Promise<void> {
  await store.addRun(row.id, run.id);
  await workLink(() => noteBriefRun(deps.prisma, { workItemIds: [row.workItemId], run }));
}

const clip = (value: unknown, max: number) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/**
 * Fork (FORK.md 1.57, live 1129f N13): the acceptance results a `brief_write {results}` call
 * gives. A point is its number (1-based), a numbered text ("1.", "point 2", "#3") or the point's
 * own words; `met` true or "true"; a results list sent as JSON text is read as the list. Points
 * that name none of the brief's points are left out.
 */
export function briefResultsOf(
  raw: unknown,
  acceptance: readonly string[],
): Array<{ point: number; met: boolean; note?: string }> {
  let list: unknown = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const flat = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const max = Math.max(1, acceptance.length);
  const flats = acceptance.map(flat);
  // Fork (FORK.md 1.58, live 1129g D21): the words of a point, matched loosely: the share of the
  // point's words the given text carries (and of the text's words found in the point); the best
  // point wins when it is clear of the next one.
  const wordsOf = (text: string) => new Set(text.split(" ").filter((word) => word.length > 1));
  const fuzzy = (words: string): number | undefined => {
    const given = wordsOf(words);
    if (!given.size) return undefined;
    const scores = flats.map((text) => {
      const own = wordsOf(text);
      if (!own.size) return 0;
      const shared = [...given].filter((word) => own.has(word)).length;
      return Math.min(shared / own.size, shared / given.size) * 0.5 + (shared / own.size) * 0.5;
    });
    const ranked = scores
      .map((score, index) => ({ score, index }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    const next = ranked[1]?.score ?? 0;
    return best && best.score >= 0.5 && best.score - next >= 0.15 ? best.index + 1 : undefined;
  };
  const pointOf = (value: unknown): number | undefined => {
    if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
    if (typeof value !== "string") return undefined;
    const words = flat(value);
    if (!words) return undefined;
    // The point's own words, exactly (a point that itself starts with a number stays itself).
    const exact = flats.indexOf(words);
    if (exact >= 0) return exact + 1;
    // A leading number with any separator: "1", "1.", "1)", "1 -", "1:", "#1", "point 1", "no. 1",
    // then anything (the point's words copied from the brief, a paraphrase): the number names it.
    const numbered =
      /^\s*(?:(?:point|item|criterion|no\.?|nr\.?)\s*)?[#(]?\s*(\d{1,2})(?!\d)(?:\s*[.):\-–—]+|\s+|$)/i.exec(
        value,
      );
    if (numbered) return Number(numbered[1]);
    return fuzzy(words);
  };
  // Fork (FORK.md 1.58): a list whose entries name no point at all (live: Umar's AEO results,
  // `{met, note}` only) is read in the brief's order, when it has no more entries than points.
  const positional =
    list.length <= acceptance.length &&
    list.every(
      (item) =>
        item && typeof item === "object" && (item as Record<string, unknown>).point === undefined,
    );
  return list
    .flatMap((item, index) => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Record<string, unknown>;
      const point = positional ? index + 1 : pointOf(entry.point);
      if (point === undefined || point < 1 || point > max) return [];
      const note = clip(entry.note, 400);
      const met = entry.met === true || entry.met === "true";
      return [{ point, met, ...(note ? { note } : {}) }];
    })
    .slice(0, 8);
}

export function messageText(blocks: readonly unknown[]): string {
  return (blocks as Array<Record<string, unknown>>)
    .filter((block) => block.kind === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n")
    .trim();
}

// --- Brand kits (live fix 1129d, D9) ----------------------------------------------------------

/**
 * A brand kit is a brief whose deliverable IS the brand identity, approved by him AND produced:
 * only then does it cover later work and go to the vault. Until then it is a brief like any other.
 */
export function isBrandKit(
  row: Pick<BriefRow, "kind" | "state" | "stage" | "results" | "skipped">,
): boolean {
  return (
    row.kind === "brand" &&
    row.state === "locked_by_owner" &&
    !row.skipped &&
    row.stage === "done" &&
    row.results.some((result) => result.met)
  );
}

async function brandKitDone(
  row: BriefRow,
  results: BriefRow["results"],
  write: ((row: BriefRow) => Promise<void>) | undefined,
): Promise<void> {
  const done = { ...row, results, stage: "done" as const };
  if (!write || !isBrandKit(done)) return;
  await write(done).catch((error: unknown) => {
    getLogger().warn("brief.brand_kit_note_failed", { error: String(error) });
  });
}

// --- Budget ------------------------------------------------------------------------------------

export interface BudgetState {
  spent: BriefSpent;
  cap: BriefBudget;
  over: boolean;
}

/** The allowance in force: the brief's own (or the default), the owner's extra, the stage's cap. */
export function briefCap(
  row: Pick<BriefRow, "budget" | "budgetExtra" | "stage">,
  config: BriefConfig,
): BriefBudget {
  const runs = (row.budget.runs ?? config.defaultMaxRuns) + (row.budgetExtra.runs ?? 0);
  const minutes = (row.budget.minutes ?? config.defaultMaxMinutes) + (row.budgetExtra.minutes ?? 0);
  const costUsd =
    row.budget.costUsd === undefined
      ? undefined
      : row.budget.costUsd + (row.budgetExtra.costUsd ?? 0);
  if (row.stage === "options")
    return {
      runs: Math.min(runs, config.optionsMaxRuns + (row.budgetExtra.runs ?? 0)),
      minutes: Math.min(minutes, config.optionsMaxMinutes + (row.budgetExtra.minutes ?? 0)),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  return { runs, minutes, ...(costUsd === undefined ? {} : { costUsd }) };
}

export function budgetOver(spent: BriefSpent, cap: BriefBudget): boolean {
  return (
    (cap.runs !== undefined && spent.runs > cap.runs) ||
    (cap.minutes !== undefined && spent.minutes > cap.minutes) ||
    (cap.costUsd !== undefined && cap.costUsd > 0 && spent.costUsd > cap.costUsd)
  );
}

/**
 * Live fix 1129d (D3): from when the budget counts. Only runs that do the brief's work count: from
 * the lock, his skip or his pick of a direction on. A draft nobody locked has spent nothing yet. A
 * row from before the column (no mark, no lock, not a draft) counts every run, as before.
 */
export function budgetSince(
  row: Pick<BriefRow, "budgetFrom" | "lockedAt" | "state" | "skipped">,
  now: Date = new Date(),
): Date | null {
  const from = row.budgetFrom ?? row.lockedAt;
  if (from) return from;
  return row.state === "draft" && !row.skipped ? now : null;
}

/**
 * Live fix 1129d (D3): "continue" adds one step (the brief's own allowance, at least one run) on
 * top of what is already spent, so the run that continues always fits and the card cannot come
 * back at once: no loop.
 */
export function continuedExtra(
  row: Pick<BriefRow, "budget" | "budgetExtra" | "stage">,
  spent: BriefSpent,
  config: BriefConfig,
): BriefBudget {
  const base = briefCap({ ...row, budgetExtra: {} }, config);
  const cap = briefCap(row, config);
  const stepRuns = Math.max(1, base.runs ?? config.defaultMaxRuns);
  const stepMinutes = Math.max(5, base.minutes ?? config.defaultMaxMinutes);
  const shortRuns = Math.max(0, spent.runs - (cap.runs ?? spent.runs));
  const shortMinutes = Math.max(0, spent.minutes - (cap.minutes ?? spent.minutes));
  const shortCost =
    base.costUsd && cap.costUsd !== undefined ? Math.max(0, spent.costUsd - cap.costUsd) : 0;
  return {
    runs: (row.budgetExtra.runs ?? 0) + stepRuns + shortRuns,
    minutes: (row.budgetExtra.minutes ?? 0) + stepMinutes + Math.ceil(shortMinutes),
    ...(base.costUsd ? { costUsd: (row.budgetExtra.costUsd ?? 0) + base.costUsd + shortCost } : {}),
  };
}

export async function budgetState(
  store: BriefStore,
  row: BriefRow,
  config: BriefConfig,
): Promise<BudgetState> {
  const spent = await store.spent(row.runIds, budgetSince(row));
  const cap = briefCap(row, config);
  return { spent, cap, over: config.budgetGuard && budgetOver(spent, cap) };
}

const capText = (cap: BriefBudget) =>
  [
    cap.runs !== undefined ? `${cap.runs} runs` : "",
    cap.minutes !== undefined ? `${cap.minutes} minutes` : "",
    cap.costUsd ? `$${cap.costUsd}` : "",
  ]
    .filter(Boolean)
    .join(", ");
const spentText = (spent: BriefSpent) =>
  `${spent.runs} runs, ${Math.round(spent.minutes)} minutes${spent.costUsd ? `, about $${spent.costUsd}` : ""}`;

// --- Text of a brief ---------------------------------------------------------------------------

const numbered = (items: readonly string[]) =>
  items.map((item, i) => `${i + 1}) ${item}`).join(" ");

/** The brief as the runs of its work read it: binding, one screen. */
export function briefText(row: BriefRow, max = 1_800): string {
  const lock =
    row.state === "locked_by_owner"
      ? "locked by the owner"
      : row.state === "locked_by_agent"
        ? "locked by the agent"
        : row.skipped
          ? "not locked: the owner said skip the brief, just build"
          : "draft, not locked";
  const picked = row.pickedDirection
    ? row.directions.find((direction) => direction.id === row.pickedDirection)
    : undefined;
  const lines = [
    `Brief "${row.title}" v${row.version} (${lock}), id ${row.id}:`,
    row.goal ? `Goal: ${row.goal}` : "",
    row.audience ? `Audience: ${row.audience}` : "",
    row.mustHaves.length ? `Must have: ${numbered(row.mustHaves)}` : "",
    row.mustNot.length ? `Must not: ${numbered(row.mustNot)}` : "",
    row.references.length
      ? `References he gave or approved: ${row.references
          .map((ref) => `${ref.label}${ref.url ? ` (${ref.url})` : ""}`)
          .join("; ")}`
      : "",
    row.questions.length
      ? `Decided: ${row.questions
          .map((q) => `${q.question} -> ${q.answer ?? `${q.recommended} (default)`}`)
          .join("; ")}`
      : "",
    picked
      ? `Direction he picked: ${picked.letter} "${picked.title}": ${picked.summary}`
      : row.ownerReference
        ? `He picked none of the directions; his own reference: ${row.ownerReference}`
        : "",
    row.acceptance.length ? `Done means: ${numbered(row.acceptance)}` : "",
    row.reliesOn.length
      ? `Relies on what he approved earlier: ${row.reliesOn.map((r) => r.title).join("; ")}`
      : "",
  ].filter(Boolean);
  const text = lines.join("\n");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// --- Cards -------------------------------------------------------------------------------------

export function briefBlock(
  row: BriefRow,
  view: BriefBlock["view"],
  status: BriefCardStatus,
  spent?: BriefSpent,
): BriefBlock {
  const spoken =
    status !== "pending"
      ? undefined
      : view === "directions"
        ? `I have ${row.directions.length} directions for ${row.title}: ${row.directions
            .map((d) => `${d.letter}, ${d.title}`)
            .join("; ")}. Which one shall I build?`.slice(0, 600)
        : view === "budget"
          ? `The budget for ${row.title} is spent. Shall I continue or stop here?`
          : `Before I build ${row.title}, please check the brief: ${row.goal}${
              row.questions.length
                ? ` I would go with: ${row.questions.map((q) => q.recommended).join("; ")}.`
                : ""
            } Shall I go ahead?`.slice(0, 600);
  return {
    kind: "brief",
    briefId: row.id,
    view,
    status,
    title: row.title,
    briefKind: row.kind,
    goal: row.goal,
    audience: row.audience,
    mustHaves: row.mustHaves,
    mustNot: row.mustNot,
    references: row.references,
    acceptance: row.acceptance,
    budget: row.budget,
    questions: row.questions,
    briefState: row.state,
    stage: row.stage,
    version: row.version,
    ...(row.reliesOn.length ? { reliesOn: row.reliesOn } : {}),
    ...(view === "directions" ? { directions: row.directions } : {}),
    ...(view === "directions" && row.recommendedDirection
      ? { recommendedDirection: row.recommendedDirection }
      : {}),
    ...(row.pickedDirection ? { pickedDirection: row.pickedDirection } : {}),
    ...(spent ? { spent } : {}),
    ...(row.results.length ? { results: row.results } : {}),
    ...(spoken ? { spoken } : {}),
    ...(row.workItemId ? { workItemId: row.workItemId } : {}),
    ...(row.draftBuiltAt ? { builtBeforeLock: true } : {}),
  };
}

async function postCard(
  deps: BriefDeps,
  target: { spaceId: string; threadId: string; botId: string },
  block: MessageBlock,
  clientNonce: string,
  run?: { id: string; lease?: unknown } | undefined,
): Promise<string> {
  const { message, event } = await deps.prisma.$transaction(async (tx) => {
    const message = await createThreadMessageInTransaction(tx, {
      threadId: target.threadId,
      role: "bot",
      botId: target.botId,
      blocks: [block],
      clientNonce,
      ...(run ? { runId: run.id, ...(run.lease ? { lease: run.lease as never } : {}) } : {}),
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      type: "thread.message.created",
      ...(run ? { runId: run.id, ...(run.lease ? { lease: run.lease as never } : {}) } : {}),
      payload: { messageId: message.id, role: "bot", blocks: [block] },
    });
    return { message, event };
  });
  await deps.events?.notify(target.threadId, event.seq).catch(() => undefined);
  return message.id;
}

// --- Direction cards follow their briefs (FORK.md 1.58, live 1129g D22) ---------------------

/** The chat card of a direction change. */
export function directionChangeBlock(row: ChangeRow): DirectionChangeBlock {
  const open = row.items.length;
  return {
    kind: "direction_change",
    changeId: row.id,
    statement: row.statement,
    ...(row.previous ? { previous: row.previous } : {}),
    key: row.key,
    items: row.items.map((item) => ({
      id: item.id,
      type: item.type,
      title: item.title,
      ...(item.agent ? { agent: item.agent } : {}),
      recommended: item.recommended,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.action ? { action: item.action } : {}),
    })),
    status: row.status,
    ...(row.status === "pending"
      ? {
          spoken:
            `I recorded the new direction: ${row.statement}. It affects ${open} piece${open === 1 ? "" : "s"} of open work; I would adapt ${open === 1 ? "it" : "them"}. Shall I?`.slice(
              0,
              600,
            ),
        }
      : {}),
  };
}

export const isChangeCard = (id: string) => (block: MessageBlock) =>
  block.kind === "direction_change" && block.changeId === id;

/**
 * Fork (FORK.md 1.58, live 1129g D22): a brief is replaced (a new version, a newer draft, or
 * dropped). In ONE transaction with that update, every pending direction change that lists it
 * loses that item; a change with nothing left is decided (no card waits on him) and its inbox
 * item retires with the reason. Its chat card is redrawn after the commit.
 */
export async function replaceBriefRow(
  deps: BriefDeps,
  briefId: string,
  /** Undefined = the brief was already replaced (a change recorded after it): only the cards. */
  patch: Parameters<BriefStore["update"]>[1] | undefined,
): Promise<void> {
  const reason = "Nothing left to decide: the brief it named was replaced by a newer version.";
  const changed = await deps.prisma.$transaction(async (tx) => {
    if (patch) await createBriefStore(tx).update(briefId, patch);
    const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT "id" FROM "direction_changes" WHERE "status" = 'pending' AND "items" @> $1::jsonb FOR UPDATE`,
      JSON.stringify([{ type: "brief", refId: briefId }]),
    );
    const out: ChangeRow[] = [];
    const store = createBriefStore(tx);
    for (const { id } of rows) {
      const change = await store.change(id);
      if (change?.status !== "pending") continue;
      const items = change.items.filter(
        (item) => !(item.type === "brief" && item.refId === briefId),
      );
      const empty = items.length === 0;
      await store.updateChange(id, { items, ...(empty ? { status: "decided" as const } : {}) }, [
        "pending",
      ]);
      if (empty && change.inboxItemId)
        await tx.$executeRawUnsafe(
          `UPDATE "owner_inbox_items" SET "state" = 'retired', "retiredReason" = $2, "updatedAt" = now()
            WHERE "id" = $1 AND "state" = 'open'`,
          change.inboxItemId,
          reason,
        );
      getLogger().info("direction.brief_replaced", {
        "direction.id": id,
        "brief.id": briefId,
        "direction.items_left": items.length,
        "direction.retired": empty,
      });
      out.push({ ...change, items, ...(empty ? { status: "decided" as const } : {}) });
    }
    return out;
  });
  for (const change of changed)
    await updateCard(
      deps,
      change,
      change.messageId,
      isChangeCard(change.id),
      directionChangeBlock(change),
    ).catch(() => undefined);
}

/** Replaces the card block of `messageId` that `matches`. */
export async function updateCard(
  deps: BriefDeps,
  target: { spaceId: string; threadId: string; botId: string },
  messageId: string | null,
  matches: (block: MessageBlock) => boolean,
  block: MessageBlock,
): Promise<void> {
  if (!messageId) return;
  const seq = await deps.prisma.$transaction(async (tx) => {
    const message = await tx.message.findFirst({
      where: { id: messageId, threadId: target.threadId },
      select: { id: true, blocks: true, botId: true },
    });
    if (!message) return undefined;
    const changed = changeMessageBlocks(message, (existing: MessageBlock) =>
      matches(existing) ? block : existing,
    );
    if (!changed) return undefined;
    await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: message.botId ?? target.botId,
      type: "thread.message.updated",
      payload: { messageId: message.id, role: "bot", blocks: changed.blocks },
    });
    return event.seq;
  });
  if (seq !== undefined) await deps.events?.notify(target.threadId, seq).catch(() => undefined);
}

export { postCard as postBriefCardMessage };

/**
 * Fork (integration 1129): the brief's cards take the id of its work item (1.45) once the ledger
 * has made one (the intake judge may answer after the brief is written).
 */
export async function stampBriefCards(deps: BriefDeps, briefId: string): Promise<void> {
  const row = await createBriefStore(deps.prisma).get(briefId);
  const workItemId = row?.workItemId;
  if (!row || !workItemId) return;
  for (const messageId of new Set([row.messageId, row.directionsMessageId, row.budgetMessageId])) {
    if (!messageId) continue;
    const seq = await deps.prisma.$transaction(async (tx) => {
      const message = await tx.message.findFirst({
        where: { id: messageId, threadId: row.threadId },
        select: { id: true, blocks: true, botId: true },
      });
      if (!message) return undefined;
      let stamped = false;
      const changed = changeMessageBlocks(message, (existing: MessageBlock) => {
        if (existing.kind !== "brief" || existing.briefId !== row.id || existing.workItemId)
          return existing;
        stamped = true;
        return { ...existing, workItemId };
      });
      if (!changed || !stamped) return undefined;
      await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
      const event = await appendEventInTransaction(tx, {
        spaceId: row.spaceId,
        threadId: row.threadId,
        botId: message.botId ?? row.botId,
        type: "thread.message.updated",
        payload: { messageId: message.id, role: "bot", blocks: changed.blocks },
      });
      return event.seq;
    });
    if (seq !== undefined) await deps.events?.notify(row.threadId, seq).catch(() => undefined);
  }
}

const isBriefCard = (id: string, view: BriefBlock["view"]) => (block: MessageBlock) =>
  block.kind === "brief" && block.briefId === id && block.view === view;

async function refreshBriefCard(
  deps: BriefDeps,
  id: string,
  view: BriefBlock["view"],
  status: BriefCardStatus,
  spent?: BriefSpent,
): Promise<BriefBlock | undefined> {
  const row = await createBriefStore(deps.prisma).get(id);
  if (!row) return undefined;
  const block = briefBlock(row, view, status, spent);
  const messageId =
    view === "directions"
      ? row.directionsMessageId
      : view === "budget"
        ? row.budgetMessageId
        : row.messageId;
  await updateCard(deps, row, messageId, isBriefCard(id, view), block);
  return block;
}

// --- Brief gate at the start of a run ----------------------------------------------------------

export interface GateState {
  verdict: GateDecision["verdict"];
  basis: string;
  soft: boolean;
  /** The approved brief that covers this request (verdict none, basis covered). */
  coveredBy?: BriefRow | undefined;
  /** The standing decision that covers it, by key. */
  coveredByDecision?: string | undefined;
  isWork?: boolean | undefined;
}

export interface BriefPromptState {
  /** Fork (FORK.md 1.65): a card his own words settled before this run (owner-words.ts). */
  settledByWords?: BriefWordsSettled | undefined;
  /** Fork (FORK.md 1.66, live 1130h D1): his words may answer a card, but could not be read. */
  wordsUnread?: boolean | undefined;
  gate?: GateState | undefined;
  /** Briefs this run works under (locked, or skipped by the owner), newest first. */
  active: Array<{ brief: BriefRow; budget: BudgetState }>;
  /** A brief of this chat still waiting for the owner's approval. */
  pending?: BriefRow | undefined;
  /** Briefs of this chat whose directions wait for his pick, or whose budget card waits. */
  waiting?: Array<{ brief: BriefRow; on: "pick" | "budget" }> | undefined;
  /** A change of direction read from this run's message (pivot.ts). */
  pivot?:
    | {
        changeId: string;
        key: string;
        statement: string;
        previous?: string;
        affected: number;
        /** Fork (FORK.md 1.62): kept for these agents only (absent = every agent). */
        scope?: "agent" | "group" | undefined;
        savedFor?: string[] | undefined;
        /** The scope judge was unsure: he is told it is this agent's and how to widen it. */
        unsure?: boolean | undefined;
      }
    | undefined;
  config: BriefConfig;
}

export interface StandingAccess {
  /** STANDING.md of the Space as it stands. */
  read(): Promise<{ content: string; revision: number }>;
  commit(content: string, expectedRevision: number): Promise<void>;
  /**
   * Fork (FORK.md 1.62): one agent's own standing orders (same path, the agent's scope). Absent
   * = no agent scope here: everything goes to the Space, as before.
   */
  agent?(botId: string): StandingAccess;
}

export interface BriefStateOptions {
  ownerStartedRun: boolean;
  messagingChannelRun?: boolean | undefined;
  /** A call's own turn: no judge call (it must answer at once); the soft form applies. */
  voiceCall?: boolean | undefined;
  botName?: string | undefined;
  standing?: StandingAccess | undefined;
  config?: BriefConfig | undefined;
  /** Test seams. */
  gateJudge?: typeof judgeBriefGate | undefined;
  /** Fork (FORK.md 1.65): the judge that reads his words against an open brief card. */
  wordsJudge?: BriefWordsJudge | undefined;
  wordsJudgeOptions?: DecisionJudgeOptions | undefined;
  judgeOptions?: JudgeOptions | undefined;
  /**
   * Integration 1129: told once what the run waited for its blocking judges (the gate and the
   * direction-change judge run together), also when no judge was asked (0).
   */
  onJudged?: ((overhead: JudgeOverhead) => void) | undefined;
  /** Reads the owner's message for a change of direction (pivot.ts), when the caller wires it. */
  directionChange?:
    | ((input: {
        store: BriefStore;
        text: string;
        sourceMessageId: string;
        recent: Array<{ role: "person" | "agent"; text: string }>;
      }) => Promise<BriefPromptState["pivot"]>)
    | undefined;
}

/** STANDING.md of the Space through the memory store, as standing_set reads and writes it. */
export function standingAccess(
  memory: {
    read(
      target: { scope: "user"; path: string },
      context: never,
    ): Promise<{
      documents: Array<{ content: string; revision: number }>;
    }>;
    commit(input: never, context: never): Promise<unknown>;
  },
  context: unknown,
  source: { runId?: string | undefined; threadId?: string | undefined } = {},
  botId?: string,
): StandingAccess {
  const owner = botId ? { scope: "bot" as const, botId } : { scope: "user" as const };
  return {
    async read() {
      const snapshot = await memory.read(
        { ...owner, path: "STANDING.md" } as never,
        context as never,
      );
      const doc = snapshot.documents[0];
      return { content: doc?.content ?? "", revision: doc?.revision ?? 0 };
    },
    agent: (id: string) => standingAccess(memory, context, source, id),
    async commit(content, expectedRevision) {
      await memory.commit(
        {
          ...owner,
          path: "STANDING.md",
          content,
          expectedRevision,
          ...(source.runId ? { sourceRunId: source.runId } : {}),
          ...(source.threadId ? { sourceThreadId: source.threadId } : {}),
        } as never,
        context as never,
      );
    },
  };
}

/** STANDING.md lines of kind decision, newest last: `- [decision key …] date: text`. */
export function standingDecisions(content: string): Array<{ key: string; text: string }> {
  const out: Array<{ key: string; text: string }> = [];
  for (const line of content.split("\n")) {
    const match = /^- \[decision ([^\]\s]+)[^\]]*\] \d{4}-\d{2}-\d{2}: (.*)$/.exec(line.trim());
    if (match) out.push({ key: match[1]!, text: match[2]! });
  }
  return out;
}

interface CoverSet {
  candidates: GateCoverCandidate[];
  briefs: Map<string, BriefRow>;
  decisions: Map<string, string>;
}

/** What can cover new work: this chat's live locked briefs, brand kits, approved briefs, decisions. */
export async function coverCandidates(
  store: BriefStore,
  run: Pick<BriefRun, "spaceId" | "threadId" | "botId">,
  config: BriefConfig,
  standingContent?: string,
): Promise<CoverSet> {
  const out: CoverSet = { candidates: [], briefs: new Map(), decisions: new Map() };
  if (!config.reuse) return out;
  const since = new Date(Date.now() - config.liveHours * 3_600_000);
  const live = (await store.liveInChat(run.threadId, run.botId, since)).filter(
    (row) => row.state === "locked_by_owner" || row.state === "locked_by_agent",
  );
  const approved = await store.covers(run.spaceId, 6);
  const seen = new Set<string>();
  for (const row of [...live, ...approved]) {
    if (seen.has(row.id) || out.candidates.length >= 7) continue;
    seen.add(row.id);
    const key = `C${out.candidates.length + 1}`;
    out.briefs.set(key, row);
    out.candidates.push({
      key,
      kind: isBrandKit(row) ? "brand_kit" : "brief",
      title: row.title,
      summary: [
        row.goal,
        row.audience ? `Audience: ${row.audience}` : "",
        row.mustHaves.length ? `Must have: ${row.mustHaves.join("; ")}` : "",
        row.questions.length
          ? `Settled: ${row.questions.map((q) => `${q.question} -> ${q.answer ?? q.recommended}`).join("; ")}`
          : "",
        row.threadId === run.threadId && row.stage !== "done" ? "In progress in this chat." : "",
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  for (const decision of standingDecisions(standingContent ?? "").slice(-6)) {
    if (out.candidates.length >= 10) break;
    const key = `C${out.candidates.length + 1}`;
    out.decisions.set(key, decision.key);
    out.candidates.push({
      key,
      kind: "standing_decision",
      title: decision.key,
      summary: decision.text,
    });
  }
  return out;
}

/** The newest turns before `before`, as the judges read them. */
export async function recentTurns(
  prisma: PrismaClient,
  threadId: string,
  before: Date,
  limit = 4,
): Promise<Array<{ role: "person" | "agent"; text: string }>> {
  const rows = await prisma.message.findMany({
    where: { threadId, createdAt: { lt: before }, role: { in: ["user", "bot"] } },
    orderBy: { createdAt: "desc" },
    take: limit * 3,
    select: { id: true, role: true, blocks: true },
  });
  const turns: Array<{ role: "person" | "agent"; text: string }> = [];
  for (const row of rows) {
    const blocks = readMessageBlocks(row as never).blocks as Array<Record<string, unknown>>;
    const text =
      messageText(blocks) ||
      blocks
        .map((block) =>
          block.kind === "choice"
            ? String(block.question ?? "")
            : block.kind === "ask"
              ? String(block.text ?? "")
              : block.kind === "brief" || block.kind === "plan"
                ? `[card: ${String(block.title ?? "")}]`
                : "",
        )
        .filter(Boolean)
        .join(" ");
    if (!text) continue;
    turns.push({ role: row.role === "user" ? "person" : "agent", text: clip(text, 300) });
    if (turns.length >= limit) break;
  }
  return turns.reverse();
}

function gateFromRow(row: GateRow, covers?: CoverSet): GateState {
  return {
    verdict: row.verdict,
    basis: row.basis,
    soft: row.soft,
    ...(row.coveredByKey && covers?.decisions.size ? { coveredByDecision: row.coveredByKey } : {}),
  };
}

function logGate(run: BriefRun, seam: string, decision: GateDecision, judged: Judged<unknown>) {
  // Verdict and timing only: never the request.
  getLogger().info("brief.gate", {
    "run.id": run.id,
    "brief.seam": seam,
    "brief.verdict": decision.verdict,
    "brief.basis": decision.basis,
    "brief.soft": decision.soft,
    "brief.effort": decision.answer?.effort ?? "",
    "brief.taste": decision.answer?.taste ?? "",
    "brief.outward": decision.answer?.outward ?? false,
    "brief.confidence": decision.answer?.confidence ?? 0,
    "brief.covered": Boolean(decision.coveredBy),
    "brief.judge_ms": judged.ms,
    "brief.judge_model": judged.model ?? "",
    "brief.judge_hedged": judged.hedged === true,
  });
}

/** Judges one request and stores the verdict for the run and seam. */
async function judgeAndStore(
  store: BriefStore,
  run: BriefRun,
  seam: "run_start" | "handoff",
  input: {
    request: string;
    agentName?: string | undefined;
    recent?: Array<{ role: "person" | "agent"; text: string }> | undefined;
    covers: CoverSet;
    sourceMessageId: string | null;
  },
  config: BriefConfig,
  options: Pick<BriefStateOptions, "gateJudge" | "judgeOptions">,
): Promise<GateState> {
  const judged = await (options.gateJudge ?? judgeBriefGate)(
    briefGateJudgeInput({
      request: input.request,
      seam: seam === "handoff" ? "handoff" : "owner",
      ...(input.agentName ? { agent: { name: input.agentName } } : {}),
      recent: input.recent,
      covers: input.covers.candidates,
      maxBytes: config.judgeMaxInputBytes,
    }),
    config,
    options.judgeOptions,
  );
  const decision = decideBriefGate({
    judged: judged.answer,
    coverKeys: input.covers.candidates.map((cover) => cover.key),
    thresholds: config,
  });
  logGate(run, seam, decision, judged);
  const coveredBrief = decision.coveredBy ? input.covers.briefs.get(decision.coveredBy) : undefined;
  const coveredDecision = decision.coveredBy
    ? input.covers.decisions.get(decision.coveredBy)
    : undefined;
  await store.insertGate({
    id: randomUUID(),
    spaceId: run.spaceId,
    botId: run.botId,
    threadId: run.threadId,
    runId: run.id,
    seam,
    sourceMessageId: input.sourceMessageId,
    verdict: decision.verdict,
    basis: decision.basis,
    soft: decision.soft,
    effort: decision.answer?.effort ?? null,
    taste: decision.answer?.taste ?? null,
    outward: decision.answer?.outward ?? null,
    confidence: decision.answer?.confidence ?? null,
    coveredByBriefId: coveredBrief?.id ?? null,
    coveredByKey: coveredDecision ?? null,
    briefId: null,
    ms: judged.ms,
  });
  return {
    verdict: decision.verdict,
    basis: decision.basis,
    soft: decision.soft,
    coveredBy: coveredBrief,
    coveredByDecision: coveredDecision,
    isWork: decision.answer?.isWork,
  };
}

// --- A gate verdict that arrives after the run's first model call (integration 1129) -----------

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

interface LateGate {
  /** The verdict, stored and with the run bound where it applies; undefined when judging failed. */
  settled: Promise<GateState | undefined>;
  /** The run was told (a refused call carried the instruction), or the verdict needs no telling. */
  delivered: boolean;
  note?: Promise<string | undefined>;
  /** Live fix 1129d (D8): the verdict once it arrived, so every later call is held by it too. */
  verdict?: GateState | undefined;
  /** Raises the judge call's class while it still waits for a slot (FORK.md 1.52). */
  ticket?: JudgeTicket;
}
const lateGates = new Map<string, LateGate>();

function registerLateGate(
  runId: string,
  settled: Promise<GateState | undefined>,
  ticket?: JudgeTicket,
) {
  if (lateGates.size >= 2_000)
    for (const key of [...lateGates.keys()].slice(0, 500)) lateGates.delete(key);
  const late: LateGate = { settled, delivered: false, ...(ticket ? { ticket } : {}) };
  lateGates.set(runId, late);
  settled.then(
    (gate) => {
      late.verdict = gate;
    },
    () => undefined,
  );
}

/**
 * Fork (FORK.md 1.52): how long a step of the run waits for a late verdict. The judge's limit
 * starts when its call starts, so the wait for a slot of the judge scheduler (now as p0: something
 * waits on the verdict) is added to it.
 */
function lateGateWaitMs(late: LateGate, config: BriefConfig): number {
  late.ticket?.promote("p0");
  return config.judgeTimeoutMs + 2_000 + (judgeQueueWaitMs("p0") > 0 ? RUN_WAITS_QUEUE_WAIT_MS : 0);
}

/** Test seam: forget the verdicts still on their way. */
export function resetLateBriefGates(): void {
  lateGates.clear();
}

/**
 * The run's verdict if it was still being judged when the run started: waits for it, never longer
 * than the judge's own limit (plus the write). After this the gate row is in the table, or the
 * judge failed and the caller finds no row (nothing is held).
 */
async function lateGateOf(runId: string, config: BriefConfig): Promise<LateGate | undefined> {
  const late = lateGates.get(runId);
  if (!late) return undefined;
  await Promise.race([late.settled, pause(lateGateWaitMs(late, config))]);
  return late;
}

/** Small work while exactly one brief is carried out in the chat is done under that brief. */
async function bindToCarriedBrief(
  deps: BriefDeps,
  store: BriefStore,
  run: BriefRun,
  gate: GateState,
  config: BriefConfig,
): Promise<void> {
  if (gate.verdict !== "none" || !gate.isWork) return;
  if ((await store.boundTo(run.id)).length) return;
  const since = new Date(Date.now() - config.liveHours * 3_600_000);
  const carrying = (await store.liveInChat(run.threadId, run.botId, since)).filter(
    (row) => row.state !== "draft" && (row.stage === "options" || row.stage === "production"),
  );
  const target =
    gate.coveredBy && carrying.find((row) => row.id === gate.coveredBy?.id)
      ? gate.coveredBy
      : !gate.coveredBy && carrying.length === 1
        ? carrying[0]
        : undefined;
  if (!target) return;
  await store.addRun(target.id, run.id);
  await workLink(() => noteBriefRun(deps.prisma, { workItemIds: [target.workItemId], run }));
}

const BRIEF_FIELDS =
  "title, goal (one sentence), audience, must_have, must_not, references he gave or approved, done_when (3 to 5 points that can be checked) and budget";

/** What the agent is told about a gate verdict when no brief exists yet. */
function gateLine(gate: GateState): string | undefined {
  const fields = BRIEF_FIELDS;
  if (gate.verdict === "owner_brief")
    return `Brief gate: this request is large or a matter of the owner's taste, and nothing he approved covers it. Do NOT start building it and hand nothing on. First call brief_write with ${fields}, and questions = the open choices of taste (positioning, style, tone, "an example you like"), at most 4, each with the default you recommend. Use what he said and what your memory and knowledge hold; do not ask him in prose. He sees it as one card (Approve / Edit / skip the brief, just build): end your turn with one short line.`;
  if (gate.verdict === "self_brief" && !gate.soft)
    return `Brief gate: this is a medium-size task. Before you start, call brief_write with ${fields}. It is locked at once and posted for the owner as a notice; tell him in one line and carry on in the same turn. A hand-off is refused until the brief exists. Ask him nothing about it.`;
  if (gate.verdict === "self_brief")
    return `Brief gate (the size check did not answer): if this message asks for more than a small task (more than a few minutes of work, several outputs, or work another agent will build), call brief_write first with ${fields}; it is locked at once and posted as a notice, then tell him in one line and carry on. If it is small, or a question, just do it.`;
  if (gate.coveredBy)
    return `This request is covered by what the owner already approved, so no new brief: follow it and do not ask again about what it settles.\n${briefText(gate.coveredBy, 1_200)}`;
  if (gate.coveredByDecision)
    return `This request is covered by the standing decision [${gate.coveredByDecision}]: follow it, no brief is needed.`;
  return undefined;
}

/** A brief this run works under, or one of its chat that waits for the owner, already exists. */
async function runHasBrief(
  store: BriefStore,
  run: BriefRun,
  config: BriefConfig,
): Promise<boolean> {
  if ((await store.boundTo(run.id)).length) return true;
  const since = new Date(Date.now() - config.liveHours * 3_600_000);
  return (await store.liveInChat(run.threadId, run.botId, since)).some(
    (row) => row.state === "draft" && !row.skipped,
  );
}

/**
 * The first call of a run that is not a reporting one, while its verdict was late: the call waits
 * for the verdict, and when the verdict asks for a brief the call is refused once with the
 * instruction the prompt would have carried.
 */
function lateGateNote(
  deps: BriefDeps,
  run: BriefRun,
  late: LateGate,
  toolName: string,
  config: BriefConfig,
): Promise<string | undefined> {
  late.note ??= (async () => {
    const started = Date.now();
    const gate = await Promise.race([
      late.settled,
      pause(lateGateWaitMs(late, config)).then(() => undefined),
    ]);
    let note: string | undefined;
    if (gate && gate.verdict !== "none") {
      const line = (await runHasBrief(createBriefStore(deps.prisma), run, config))
        ? undefined
        : gateLine(gate);
      if (line)
        note = `Not run yet: the platform's size check of this request finished after you started. ${line} Call this tool again only when that is done or does not apply.`;
    }
    late.delivered = true;
    getLogger().info("brief.gate_late", {
      "run.id": run.id,
      "brief.verdict": gate?.verdict ?? "",
      "brief.soft": gate?.soft ?? false,
      "brief.waited_ms": Date.now() - started,
      "brief.tool": toolName,
      "brief.told": Boolean(note),
    });
    return note;
  })();
  return late.note;
}

/**
 * Read once per run during assembly. Never throws; undefined = nothing in the prompt. Only a run
 * the owner started in his own chat is judged; a run that carries out another agent's request got
 * its brief with the request.
 */
export async function briefPromptState(
  deps: BriefDeps,
  run: BriefRun,
  options: BriefStateOptions,
): Promise<BriefPromptState | undefined> {
  const config = options.config ?? briefConfig();
  if (!config.gate) return undefined;
  if (!options.ownerStartedRun || options.messagingChannelRun || !BRIEF_TRIGGERS.has(run.trigger))
    return undefined;
  try {
    const store = createBriefStore(deps.prisma);
    const since = new Date(Date.now() - config.liveHours * 3_600_000);
    const source = run.sourceMessageId
      ? await deps.prisma.message.findFirst({
          where: { id: run.sourceMessageId, threadId: run.threadId },
          select: { id: true, role: true, blocks: true, clientNonce: true, createdAt: true },
        })
      : null;
    const text =
      source && source.role === "user"
        ? messageText(readMessageBlocks(source as never).blocks)
        : "";
    const nonce = source?.clientNonce ?? "";
    // A tap on a card (plan, brief, direction change) is certain: no model reads it.
    const cardReply = /^(plan|brief|pivot):/.test(nonce);
    if (cardReply && nonce.startsWith("brief:")) {
      const id = nonce.split(":")[1];
      if (id) await store.addRun(id, run.id);
    }
    let gate: GateState | undefined;
    let pivot: BriefPromptState["pivot"];
    // Fork (FORK.md 1.65): his own words (typed, or spoken on a call) can settle a brief card
    // that waits for him in this chat. The platform reads them here, before the run; an agent's
    // tool call never can (1.64 D5). Only when such a card is open: no judge otherwise.
    let settledByWords: BriefWordsSettled | undefined;
    let wordsUnread = false;
    if (source && text && !cardReply && source.role === "user") {
      const open = await store.liveInChat(run.threadId, run.botId, since);
      if (
        open.some(
          (row) =>
            (row.state === "draft" && !row.skipped) ||
            awaitsPick(row) ||
            (row.budgetAskedAt && !row.budgetStoppedAt),
        )
      ) {
        const before = await recentTurns(deps.prisma, run.threadId, source.createdAt, 2);
        const words = await settleBriefByOwnerWords(deps, store, run, {
          text,
          source,
          via: options.voiceCall || nonce.startsWith("call:") ? "voice" : "text",
          live: open,
          agentLast: [...before].reverse().find((turn) => turn.role === "agent")?.text,
          config,
          judge: options.wordsJudge,
          judgeOptions: options.wordsJudgeOptions,
        });
        // Fork (FORK.md 1.66, live 1130h D1): a failed reading settles nothing and is no change.
        if (words && "unread" in words) wordsUnread = true;
        else settledByWords = words;
      }
    }
    if (source && text && !cardReply && !settledByWords) {
      const known =
        (await store.gateOf(run.id, "run_start")) ?? (await store.gateOfMessage(source.id));
      const standingContent = options.standing
        ? await options.standing
            .read()
            .then((doc) => doc.content)
            .catch(() => "")
        : "";
      const covers = await coverCandidates(store, run, config, standingContent);
      const recent =
        known && !options.directionChange
          ? []
          : await recentTurns(deps.prisma, run.threadId, source.createdAt);
      const gateTicket = judgeTicket();
      const gateWork: Promise<GateState> = known
        ? Promise.resolve({
            ...gateFromRow(known, covers),
            coveredBy: known.coveredByBriefId ? await store.get(known.coveredByBriefId) : undefined,
          })
        : options.voiceCall || !config.judge
          ? Promise.resolve<GateState>(
              config.judge
                ? { verdict: "self_brief", basis: "voice_call", soft: true }
                : { verdict: "none", basis: "judge_off", soft: false },
            )
          : judgeAndStore(
              store,
              run,
              "run_start",
              {
                request: text,
                agentName: options.botName,
                recent,
                covers,
                sourceMessageId: source.id,
              },
              config,
              { ...options, judgeOptions: { ...options.judgeOptions, ticket: gateTicket } },
            );
      const pivotWork =
        options.directionChange && config.pivot && !options.voiceCall
          ? options
              .directionChange({ store, text, sourceMessageId: source.id, recent })
              .catch((error: unknown) => {
                getLogger().warn("direction.change_failed", { error: String(error) });
                return undefined;
              })
          : Promise.resolve(undefined);
      // Integration 1129: both judges block the reply, so they run together and the run waits
      // for the slower one, not for their sum. What it waited is reported once (run.judge_overhead_ms).
      const waitStarted = Date.now();
      const judgedGate = !known && !options.voiceCall && config.judge;
      const judgedPivot = Boolean(options.directionChange && config.pivot && !options.voiceCall);
      const timed = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => {
        const value = await work;
        return { value, ms: Date.now() - waitStarted };
      };
      // Integration 1129 (part 2): neither judge may hold the run's first model call. A verdict
      // that is there within `firstCallWaitMs` goes into the prompt as before; a later one is
      // applied when it arrives: the gate's at the run's first hand-off or first tool that is not
      // a reporting one (briefToolHold, briefGateForHandoff), in brief_write and at the turn's
      // end; the direction-change judge only records (its card, STANDING.md) and finishes beside
      // the run.
      const grace = config.firstCallWaitMs;
      const inTime = <T>(work: Promise<T>, judged: boolean): Promise<{ value: T } | undefined> =>
        !judged || grace >= config.judgeTimeoutMs
          ? work.then((value) => ({ value }))
          : Promise.race([work.then((value) => ({ value })), pause(grace).then(() => undefined)]);
      const [gateDone, pivotDone] = await Promise.all([
        timed(inTime(gateWork, Boolean(judgedGate))),
        timed(inTime(pivotWork, judgedPivot)),
      ]);
      gate = gateDone.value?.value;
      pivot = pivotDone.value?.value;
      const deferred: string[] = [];
      if (!gateDone.value) {
        deferred.push("brief_gate");
        registerLateGate(
          run.id,
          gateWork
            .then(async (state) => {
              await bindToCarriedBrief(deps, store, run, state, config);
              return state;
            })
            .catch((error: unknown) => {
              getLogger().warn("brief.late_gate_failed", { error: String(error) });
              return undefined;
            }),
          gateTicket,
        );
      }
      if (!pivotDone.value) {
        deferred.push("direction_change");
        // Fork (FORK.md 1.64, live 1130f D3): a scope verdict that came after the prompt was
        // made cannot be in the reply: its "Saved for ... only" line follows as one chat line.
        void pivotWork
          .then((late) =>
            late?.scope && late.unsure ? sendLateScopeLine(deps, run, late) : undefined,
          )
          .catch(() => undefined);
      }
      if (judgedGate || judgedPivot)
        options.onJudged?.({
          waitMs: Date.now() - waitStarted,
          judges: {
            ...(judgedGate && gateDone.value ? { brief_gate: gateDone.ms } : {}),
            ...(judgedPivot && pivotDone.value ? { direction_change: pivotDone.ms } : {}),
          },
          timedOut: [
            ...(judgedGate && gate?.basis === "judge_timeout" ? ["brief_gate"] : []),
            ...(judgedPivot && pivotDone.value && pivotDone.ms >= config.pivotTimeoutMs
              ? ["direction_change"]
              : []),
          ],
          ...(deferred.length ? { deferred } : {}),
        });
    }
    let bound = await store.boundTo(run.id);
    const live = await store.liveInChat(run.threadId, run.botId, since);
    // Work that a brief of this chat covers, or small work while exactly one brief is being
    // carried out here, is done under that brief (and counts toward its budget).
    if (!bound.length && gate?.verdict === "none" && gate.isWork) {
      const carrying = live.filter(
        (row) => row.state !== "draft" && (row.stage === "options" || row.stage === "production"),
      );
      const target =
        gate.coveredBy && carrying.find((row) => row.id === gate.coveredBy?.id)
          ? gate.coveredBy
          : !gate.coveredBy && carrying.length === 1
            ? carrying[0]
            : undefined;
      if (target) {
        await store.addRun(target.id, run.id);
        bound = await store.boundTo(run.id);
      }
    }
    // Fork (integration 1129): this run carries the work items of the briefs it works under.
    if (bound.length)
      await workLink(() =>
        noteBriefRun(deps.prisma, { workItemIds: bound.map((row) => row.workItemId), run }),
      );
    const active: BriefPromptState["active"] = [];
    for (const brief of bound.filter((row) => row.state !== "draft" || row.skipped).slice(0, 2))
      active.push({ brief, budget: await budgetState(store, brief, config) });
    for (const item of active) await raiseBudgetCardIfSpent(deps, store, item.brief, item.budget);
    const pending = live.find((row) => row.state === "draft" && !row.skipped);
    const waiting = live.flatMap(
      (row): NonNullable<BriefPromptState["waiting"]> =>
        awaitsPick(row)
          ? [{ brief: row, on: "pick" }]
          : row.budgetAskedAt && !row.budgetStoppedAt
            ? [{ brief: row, on: "budget" }]
            : [],
    );
    if (
      !gate &&
      !active.length &&
      !pending &&
      !waiting.length &&
      !pivot &&
      !settledByWords &&
      !wordsUnread
    )
      return undefined;
    return {
      gate,
      active,
      pending,
      waiting,
      pivot,
      config,
      ...(settledByWords ? { settledByWords } : {}),
      ...(wordsUnread ? { wordsUnread } : {}),
    };
  } catch (error) {
    getLogger().warn("brief.prompt_state_failed", { error: String(error) });
    return undefined;
  }
}

/**
 * Fork (FORK.md 1.64, live 1130f D3): the direction-change step kept his rule for some agents but
 * was unsure, and it finished after the run's prompt was made, so the reply could not carry the
 * line that tells him how to widen it. It follows as ONE short chat line from the same agent,
 * after the run's reply (waited for, bounded): no push (no run), no card. Never twice for one
 * message: a standing_set call that already told it (or will) wins.
 */
export async function sendLateScopeLine(
  deps: BriefDeps,
  run: BriefRun,
  pivot: NonNullable<BriefPromptState["pivot"]>,
  options: { pollMs?: number; maxWaitMs?: number } = {},
): Promise<boolean> {
  const state = run.sourceMessageId ? messageRuleState(run.sourceMessageId) : undefined;
  if (state?.lineTold) return false;
  if (state) state.lineTold = true;
  const until = Date.now() + (options.maxWaitMs ?? 180_000);
  for (;;) {
    const row = await deps.prisma.run
      .findUnique({ where: { id: run.id }, select: { status: true } })
      .catch(() => null);
    if (!row || !(ACTIVE_RUN_STATUSES as readonly string[]).includes(row.status)) break;
    if (Date.now() >= until) break;
    await pause(options.pollMs ?? 2_000);
  }
  const name = (pivot.savedFor ?? [])[0] ?? "this agent";
  try {
    await postCard(
      deps,
      { spaceId: run.spaceId, threadId: run.threadId, botId: run.botId },
      { kind: "text", text: agentOnlyNote(name) },
      `pivot:${pivot.changeId}:scope-line`,
    );
    getLogger().info("direction.scope_line_late", { "run.id": run.id });
    return true;
  } catch (error) {
    getLogger().warn("direction.scope_line_failed", { error: String(error).slice(0, 200) });
    return false;
  }
}

/**
 * Integration 1129 (FORK.md 1.51): what the gate knows about the work a run does, for the
 * decision judge: its firm verdict on the request, and the brief the run works under when one is
 * locked (by him, by his "skip the brief", or by the agent for its own). A run that carries out
 * another agent's request stands under that run's verdict and brief. Never throws.
 */
export async function briefContextForDecision(
  deps: Pick<BriefDeps, "prisma">,
  run: Pick<BriefRun, "id" | "delegatedFromRunId"> &
    Partial<Pick<BriefRun, "threadId" | "botId" | "userId">>,
  config: BriefConfig = briefConfig(),
): Promise<WorkBriefContext | undefined> {
  if (!config.gate) return undefined;
  try {
    // A verdict still on its way is waited for: the asking call is held for the judge anyway.
    await lateGateOf(run.id, config);
    const store = createBriefStore(deps.prisma);
    let gate: GateRow | undefined;
    let bound: BriefRow[] = [];
    for (const id of [run.id, ...(run.delegatedFromRunId ? [run.delegatedFromRunId] : [])]) {
      gate ??= (await store.gateOf(id, "run_start")) ?? (await store.gateOf(id, "handoff"));
      if (!bound.length) bound = await store.boundTo(id);
    }
    const locked = bound.find(
      (row) => row.state !== "superseded" && (row.state !== "draft" || row.skipped),
    );
    // Fork (FORK.md 1.66, live 1130h N2): a card of his brief that waits for HIM in this chat
    // (bound to this run, or live in its chat): his approval of a posted draft, or his answer on
    // the spent budget. The state decides, not the question's wording.
    const inChat =
      run.threadId && run.botId
        ? await store.liveInChat(
            run.threadId,
            run.botId,
            new Date(Date.now() - config.liveHours * 3_600_000),
          )
        : [];
    const candidates = [...bound, ...inChat].filter(
      (row) => row.state !== "superseded" && (!run.userId || row.userId === run.userId),
    );
    const cardWaiting: WorkBriefContext["cardWaiting"] = candidates.some(
      (row) => row.state === "draft" && !row.skipped && Boolean(row.messageId),
    )
      ? "approval"
      : candidates.some((row) => row.state !== "draft" && row.budgetAskedAt && !row.budgetStoppedAt)
        ? "budget"
        : undefined;
    if (!gate && !locked && !cardWaiting) return undefined;
    return {
      ...(gate && !gate.soft ? { gate: gate.verdict } : {}),
      ...(locked
        ? {
            lockedBrief: {
              key: `brief:${locked.id}`,
              text: briefText(locked, 900),
              lockedBy: locked.state === "locked_by_owner" || locked.skipped ? "owner" : "agent",
            },
          }
        : {}),
      // Fork (FORK.md 1.64, live 1130f D6): his brief's directions wait for HIS pick.
      ...(locked &&
      awaitsPick(locked) &&
      (locked.gate === "owner_brief" || locked.state === "locked_by_owner")
        ? { directionsWaiting: true }
        : {}),
      ...(cardWaiting ? { cardWaiting } : {}),
    };
  } catch (error) {
    getLogger().warn("brief.decision_context_failed", { error: String(error) });
    return undefined;
  }
}

/** The directions are posted and he has neither picked one nor given his own reference. */
export function awaitsPick(row: BriefRow): boolean {
  return (
    row.state !== "draft" &&
    row.state !== "superseded" &&
    row.stage === "options" &&
    Boolean(row.directionsMessageId) &&
    !row.pickedDirection &&
    !row.ownerReference
  );
}

// --- What the prompt says ----------------------------------------------------------------------

/**
 * Fork (FORK.md 1.62 / 1.64): the tool result of any owner-only brief action an agent attempts.
 * Nothing is recorded; his tap on the card is the only way.
 */
export const OWNER_ONLY_BRIEF_ERROR =
  "Only the owner can approve, skip, change or pick a direction of a brief, or continue or stop its budget: nothing was approved, picked or recorded. His tap on the brief's card (in this chat or in Waiting on you), or his own clear words that the platform reads from his message, are the only ways; never your call, also when he tells you to decide it yourself. Tell him in one line that it waits for his answer there, and do not tell him it was decided.";

/**
 * Fork (FORK.md 1.65): what the agent says when his message seems to answer a waiting card but
 * the platform did not read it as a clear choice (this run was not told it was settled).
 */
const WORDS_NOT_CLEAR =
  'If his message seems to answer that card but this prompt does not say the platform settled it, his words were not clear enough: in one line, ask him to say it plainly (for example "approve" or "B") or to tap it on the card.';

export const BRIEF_HOLD_NOTE =
  "A change of direction by the owner touches this work and waits for his choice on its card (continue, adapt or drop). Until he decides: hand nothing on, send or publish nothing and start no expensive generation for it. Cheap internal steps may finish. Cancel nothing yourself; say in one line that it waits for him.";

export const BRIEF_DROPPED_NOTE =
  "The owner dropped this work after a change of direction. Send, publish and hand on nothing for it; say in one line that it was dropped and what exists.";

export function budgetSpentNote(title: string, budget: BudgetState): string {
  return `The budget of the brief "${title}" is spent (${spentText(budget.spent)} of ${capText(budget.cap)}). Stop producing now: report in a few lines what exists (attach the files) and what is missing. The owner has been asked once on a card whether to continue or stop; do not ask again and do not start another round.`;
}

function stageLine(row: BriefRow, config: BriefConfig): string {
  if (awaitsPick(row)) return "";
  if (row.stage === "options")
    return `STAGE, directions first: make ${config.optionsCount} cheap, clearly different directions for it (low fidelity: a thumbnail, an outline, one paragraph or one screen each; no finished work) within ${config.optionsMaxRuns} runs and ${config.optionsMaxMinutes} minutes. Then call brief_write with id "${row.id}" and directions (title, summary, how each differs from the others, the sketch's file or link, and the one you recommend) and end your turn with one short line. Full production starts only after he picks one or gives his own reference. A request you hand to another agent in this stage asks for these low-fidelity directions only.`;
  if (row.stage === "production")
    return `STAGE, production: build it under this brief${row.pickedDirection || row.ownerReference ? ", in the direction he picked" : ""}. Your final report goes through the "done means" points by number (for example "meets points 1-4; point 5 not done because ..."); also call brief_write with id "${row.id}" and results (point, met, note).`;
  return "";
}

/** The prompt lines of the brief gate (beside the plan line). */
export function briefInstruction(state: BriefPromptState | undefined): string | undefined {
  if (!state) return undefined;
  const { config } = state;
  const lines: string[] = [];
  // Fork (FORK.md 1.65): his own words settled a card before this run; the run carries it on.
  if (state.settledByWords) lines.push(state.settledByWords.note);
  if (state.wordsUnread) lines.push(BRIEF_WORDS_UNREAD_NOTE);
  if (state.pivot)
    lines.push(
      state.pivot.scope
        ? // Fork (FORK.md 1.62): his words make it this agent's (or a few named agents') own.
          `Direction change (recorded by the platform from the owner's message) for ${(state.pivot.savedFor ?? []).join(", ") || "you"} only: their own standing decision [${state.pivot.key}] now reads "${state.pivot.statement}". Other agents do not get it. Do not record it again with standing_set.${state.pivot.affected ? ` The ${state.pivot.affected} piece(s) of their open work it affects are listed for him on ONE card with a recommended action each (continue, adapt, drop); cancel, restart or re-brief nothing yourself until he chooses.` : ""} Answer his message in a line or two${state.pivot.unsure ? `, and add this line word for word: ${agentOnlyNote((state.pivot.savedFor ?? [])[0] ?? "this agent")}` : ""}.`
        : `Direction change (recorded by the platform from the owner's message): standing decision [${state.pivot.key}] now reads "${state.pivot.statement}"${state.pivot.previous ? ` and replaced "${state.pivot.previous}"` : ""}. Do not record it again with standing_set. ${
            state.pivot.affected
              ? `The ${state.pivot.affected} piece(s) of open work it affects are listed for him on ONE card with a recommended action each (continue, adapt, drop); cancel, restart or re-brief nothing yourself until he chooses.`
              : "No open work was found that it affects."
          } Answer his message in a line or two.`,
    );
  for (const { brief, budget } of state.active) {
    lines.push(
      `You are working under this brief; it binds this work and every request you hand on about it (the platform attaches it).\n${briefText(brief)}`,
    );
    if (brief.state === "superseded") lines.push(BRIEF_DROPPED_NOTE);
    else if (brief.holdChangeId) lines.push(BRIEF_HOLD_NOTE);
    else if (brief.budgetStoppedAt)
      lines.push(
        `The owner stopped "${brief.title}" at its budget. Produce nothing more for it; report what exists if you have not.`,
      );
    else if (budget.over) lines.push(budgetSpentNote(brief.title, budget));
    else {
      const stage = stageLine(brief, config);
      if (stage) lines.push(stage);
      lines.push(
        `Budget of this brief: ${capText(budget.cap)} (spent ${spentText(budget.spent)}). When it is spent the platform stops the work and asks him once.`,
      );
    }
  }
  if (state.pending)
    lines.push(
      `Brief ${state.pending.id} "${state.pending.title}" (v${state.pending.version}) waits for the owner's approval on its card. Do not build it and hand nothing on for it. Only he can approve it or skip it: by his tap on that card (in this chat or in Waiting on you), or by his own clear words, which the platform reads (not you); you cannot, not even when he tells you to decide. If his message asks for changes to it, call brief_write with id "${state.pending.id}" and the changed fields: the revised brief goes to him as a new card. ${WORDS_NOT_CLEAR} If his message is about something else, answer that.`,
    );
  for (const { brief, on } of state.waiting ?? [])
    lines.push(
      on === "pick"
        ? `The directions for "${brief.title}" (brief ${brief.id}: ${brief.directions
            .map((d) => `${d.letter} ${d.title}`)
            .join(
              ", ",
            )}) wait for the owner's pick on their card. Only he picks one (or gives his own reference): by his tap on that card (in this chat or in Waiting on you), or by his own clear words, which the platform reads (not you); you cannot pick for him. ${WORDS_NOT_CLEAR} Do not start production before he picks.`
        : `The budget of "${brief.title}" (brief ${brief.id}) is spent and its card waits for the owner. Only he can continue or stop it: by his tap on that card, or by his own clear words, which the platform reads (not you). ${WORDS_NOT_CLEAR}`,
    );
  const gate = state.gate;
  const hasBrief = state.active.length > 0 || Boolean(state.pending);
  if (gate && !hasBrief) {
    const line = gateLine(gate);
    if (line) lines.push(line);
  }
  return lines.length ? lines.join("\n") : undefined;
}

// --- Budget card -------------------------------------------------------------------------------

/** Posts the ONE budget card of an allowance; false when it was already asked or not spent. */
export async function raiseBudgetCardIfSpent(
  deps: BriefDeps,
  store: BriefStore,
  row: BriefRow,
  budget: BudgetState,
): Promise<boolean> {
  if (!budget.over || row.budgetAskedAt || row.budgetStoppedAt) return false;
  // Claims the ask first, so two runs of the same work cannot both post the card.
  const claimed = await deps.prisma.$executeRawUnsafe(
    `UPDATE "briefs" SET "budgetAskedAt" = now(), "updatedAt" = now()
     WHERE "id" = $1 AND "budgetAskedAt" IS NULL AND "budgetStoppedAt" IS NULL`,
    row.id,
  );
  if (!claimed) return false;
  const fresh = { ...row, budgetAskedAt: new Date() };
  const messageId = await postCard(
    deps,
    row,
    briefBlock(fresh, "budget", "pending", budget.spent),
    `brief:${row.id}:budget:${Date.now()}`,
  );
  await store.update(row.id, { budgetMessageId: messageId });
  await workLink(() => noteBriefWaiting(deps.prisma, { workItemId: row.workItemId, on: "budget" }));
  row.budgetAskedAt = fresh.budgetAskedAt;
  getLogger().info("brief.budget_spent", {
    "brief.id": row.id,
    "brief.stage": row.stage,
    "brief.runs": budget.spent.runs,
    "brief.minutes": budget.spent.minutes,
    "brief.cost_usd": budget.spent.costUsd,
  });
  return true;
}

// --- brief_write -------------------------------------------------------------------------------

const strings = (raw: unknown, max: number, each = 300): string[] =>
  Array.isArray(raw)
    ? raw
        .map((item) => clip(item, each))
        .filter(Boolean)
        .slice(0, max)
    : typeof raw === "string" && raw.trim()
      ? [clip(raw, each)]
      : [];

function cleanReferences(raw: unknown): BriefReference[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((item): BriefReference[] => {
      if (typeof item === "string") {
        const value = clip(item, 400);
        if (!value) return [];
        return /^https?:\/\//i.test(value)
          ? [{ label: value.slice(0, 200), url: value }]
          : [{ label: value.slice(0, 200) }];
      }
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      const url = clip(row.url ?? row.link, 2_000);
      const label = clip(row.label ?? row.name ?? row.title ?? url, 200);
      const artifactId = clip(row.artifactId ?? row.artifact_id ?? row.file, 200);
      if (!label) return [];
      return [{ label, ...(url ? { url } : {}), ...(artifactId ? { artifactId } : {}) }];
    })
    .slice(0, 12);
}

function cleanQuestions(raw: unknown): BriefQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((item, i): BriefQuestion[] => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      const question = clip(row.question ?? row.q, 300);
      const options = strings(row.options, 5, 200);
      const recommended = clip(row.recommended ?? row.default ?? options[0], 300);
      if (!question || !recommended) return [];
      return [{ id: `q${i + 1}`, question, recommended, ...(options.length ? { options } : {}) }];
    })
    .slice(0, 6);
}

function cleanBudget(raw: unknown): BriefBudget {
  if (!raw || typeof raw !== "object") return {};
  const row = raw as Record<string, unknown>;
  const int = (value: unknown, max: number) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : undefined;
  };
  const runs = int(row.runs, 500);
  const minutes = int(row.minutes, 100_000);
  const cost = Number(row.cost_usd ?? row.costUsd ?? row.cost);
  return {
    ...(runs ? { runs } : {}),
    ...(minutes ? { minutes } : {}),
    ...(Number.isFinite(cost) && cost > 0 ? { costUsd: Math.min(cost, 100_000) } : {}),
  };
}

function cleanDirections(raw: unknown): BriefDirection[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((item): Array<Omit<BriefDirection, "id" | "letter">> => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      const title = clip(row.title ?? row.name, 160);
      const summary = clip(row.summary ?? row.description, 1_200);
      if (!title || !summary) return [];
      const link = clip(row.url ?? row.link ?? row.file, 2_000);
      const differs = clip(row.differs, 200);
      return [
        {
          title,
          summary,
          ...(differs ? { differs } : {}),
          ...(link && /^https?:\/\//i.test(link)
            ? { url: link }
            : link
              ? { artifactId: link.slice(0, 200) }
              : {}),
        },
      ];
    })
    .slice(0, 6)
    .map((direction, i) => {
      const letter = String.fromCharCode(65 + i);
      // Fork (FORK.md 1.66, live 1130h N1): the card adds the letter ("A: A: Forest Vein").
      return {
        ...direction,
        title: stripDirectionMarker(direction.title, letter),
        id: `d${i + 1}`,
        letter,
      };
    });
}

export interface BriefWriteOptions {
  ownerStartedRun: boolean;
  lease?: unknown;
  config?: BriefConfig | undefined;
  /** Written to the knowledge vault when a brand kit is locked (pivot.ts wires it). */
  onBrandKitLocked?: ((row: BriefRow) => Promise<void>) | undefined;
}

async function ownBrief(
  store: BriefStore,
  run: BriefRun,
  id: unknown,
  config: BriefConfig,
): Promise<BriefRow | undefined> {
  const wanted = clip(id, 80);
  if (wanted) {
    const row = await store.get(wanted);
    return row && row.spaceId === run.spaceId && row.botId === run.botId ? row : undefined;
  }
  const bound = await store.boundTo(run.id);
  if (bound[0]) return bound[0];
  const live = await store.liveInChat(
    run.threadId,
    run.botId,
    new Date(Date.now() - config.liveHours * 3_600_000),
  );
  return live.length === 1 ? live[0] : undefined;
}

/** The brief_write tool. Returns the tool result (ok + note, or error). */
export async function writeBrief(
  deps: BriefDeps,
  run: BriefRun,
  args: Record<string, unknown>,
  options: BriefWriteOptions,
): Promise<Record<string, unknown>> {
  const config = options.config ?? briefConfig();
  if (!config.gate)
    return { ok: true, posted: false, note: "Briefs are switched off: go ahead with the work." };
  const store = createBriefStore(deps.prisma);
  const card = { id: run.id, lease: options.lease };

  // 1. Fork (FORK.md 1.64, live 1130f D5): approving, skipping, changing or picking a direction of
  // a brief, and the budget's continue / stop, are HIS: only his tap on the card (in the chat or
  // in Waiting on you) settles them. An agent's call never does, whatever his message says: told
  // "if you think it is good, approve it with your brief tool", an agent approved its own brief.
  // (1.62 still let `owner_reply` through when his message came after the card.)
  if (args.owner_pick !== undefined || args.owner_reply !== undefined) {
    const row = await ownBrief(store, run, args.id, config).catch(() => undefined);
    getLogger().info("brief.owner_only_refused", {
      "run.id": run.id,
      "brief.id": row?.id ?? "",
      "brief.field": args.owner_pick !== undefined ? "owner_pick" : "owner_reply",
    });
    return { error: OWNER_ONLY_BRIEF_ERROR };
  }

  // 2. The cheap directions, for his pick.
  if (args.directions !== undefined) {
    const row = await ownBrief(store, run, args.id, config);
    if (!row) return { error: "no brief of yours with that id in this chat" };
    if (row.state === "draft" && !row.skipped)
      return {
        error: "This brief still waits for the owner's approval; directions come after it.",
      };
    const directions = cleanDirections(args.directions);
    if (directions.length < 2)
      return {
        error: "Give at least 2 clearly different directions, each with a title and a summary.",
      };
    const wanted = clip(args.recommended, 40).toLowerCase();
    const recommended =
      directions.find(
        (d) =>
          d.letter.toLowerCase() === wanted || d.id === wanted || d.title.toLowerCase() === wanted,
      ) ?? directions[0]!;
    if (row.directionsMessageId)
      await refreshBriefCard(deps, row.id, "directions", "replaced").catch(() => undefined);
    await store.update(row.id, {
      directions,
      recommendedDirection: recommended.id,
      stage: "options",
      pickedDirection: null,
      ownerReference: null,
    });
    const fresh = (await store.get(row.id)) ?? row;
    const messageId = await postCard(
      deps,
      fresh,
      briefBlock(fresh, "directions", "pending"),
      `brief:${row.id}:directions:${Date.now()}`,
      card,
    );
    await store.update(row.id, { directionsMessageId: messageId });
    await workLink(() =>
      noteBriefWaiting(deps.prisma, { workItemId: fresh.workItemId, on: "directions" }),
    );
    await bindRun(deps, store, row, run);
    getLogger().info("brief.directions", {
      "run.id": run.id,
      "brief.id": row.id,
      "brief.directions": directions.length,
    });
    return {
      ok: true,
      briefId: row.id,
      status: "pending",
      note: "The directions are in the chat as one card for his pick (on a call they are read out). End your turn now with ONE short line; attach the sketches if they are files. Do not start production and hand nothing on until he picks one or gives his own reference.",
    };
  }

  // 3. The acceptance results of the finished work.
  if (args.results !== undefined) {
    const row = await ownBrief(store, run, args.id, config);
    if (!row) return { error: "no brief of yours with that id in this chat" };
    const results = briefResultsOf(args.results, row.acceptance);
    if (!results.length)
      return {
        error: `results: one entry per "done means" point: {point, met, note}, point = its number (${row.acceptance
          .slice(0, 8)
          .map((text, index) => `${index + 1} "${clip(text, 60)}"`)
          .join(", ")})`,
      };
    await store.update(row.id, { results, stage: "done" });
    await brandKitDone(row, results, options.onBrandKitLocked);
    await refreshBriefCard(
      deps,
      row.id,
      "brief",
      row.state === "locked_by_owner" ? "approved" : row.skipped ? "skipped" : "notice",
    ).catch(() => undefined);
    await bindRun(deps, store, row, run);
    const open = results.filter((result) => !result.met).map((result) => result.point);
    // Fork (FORK.md 1.58, D21): an entry that named no point is said, never dropped silently.
    let given = 0;
    try {
      const list = typeof args.results === "string" ? JSON.parse(args.results) : args.results;
      given = Array.isArray(list) ? Math.min(list.length, 8) : 0;
    } catch {
      given = 0;
    }
    const missing = row.acceptance
      .map((_, index) => index + 1)
      .filter((point) => !results.some((result) => result.point === point));
    const leftOut =
      given > results.length
        ? ` ${given - results.length} entr${given - results.length === 1 ? "y" : "ies"} named no point and ${given - results.length === 1 ? "was" : "were"} left out.`
        : "";
    const unanswered = missing.length
      ? ` No result yet for point${missing.length === 1 ? "" : "s"} ${missing.join(", ")}: send them by number.`
      : "";
    return {
      ok: true,
      briefId: row.id,
      note: `Recorded. In your report say it by number: ${open.length ? `points ${open.join(", ")} not met and why` : "every point is met"}.${leftOut}${unanswered}`,
    };
  }

  // 4. A new brief, or a revision of one.
  const revises = args.id !== undefined ? await ownBrief(store, run, args.id, config) : undefined;
  if (args.id !== undefined && !revises)
    return { error: "no brief of yours with that id in this chat" };
  const title = clip(args.title ?? revises?.title, 200);
  const goal = clip(args.goal ?? revises?.goal, 600);
  const acceptance =
    args.done_when !== undefined ? strings(args.done_when, 8) : (revises?.acceptance ?? []);
  if (!title) return { error: "title is required" };
  if (!goal) return { error: "goal is required: one sentence, what and why" };
  if (!acceptance.length)
    return {
      error: "done_when is required: 3 to 5 points that can be checked when the work is done",
    };
  const kind = clip(args.kind ?? revises?.kind, 10) === "brand" ? "brand" : "work";
  // A verdict still on its way decides who locks this brief: wait for it (integration 1129).
  const lateGate = await lateGateOf(run.id, briefConfig());
  if (lateGate) lateGate.delivered = true;
  const gateRow =
    (await store.gateOf(run.id, "run_start")) ?? (await store.gateOf(run.id, "handoff"));
  // The owner locks it when the gate said so, for a brand kit (it covers later work), when the
  // agent asks for it, and for a revision of a brief he locked (unless he asked for the change).
  const adapting = revises?.gate === "adapt";
  const ownerLocks =
    !adapting &&
    (kind === "brand" ||
      args.ask_owner === true ||
      (gateRow?.verdict === "owner_brief" && !gateRow.soft) ||
      revises?.gate === "owner_brief" ||
      revises?.state === "locked_by_owner" ||
      (revises?.state === "draft" && !revises.skipped));
  const questions =
    args.questions !== undefined ? cleanQuestions(args.questions) : (revises?.questions ?? []);
  const covers = await coverCandidates(store, run, config);
  const named = strings(args.relies_on, 6, 80);
  const reliesOn = [...covers.briefs.values()]
    .filter(
      (row) =>
        row.id !== revises?.id &&
        (isBrandKit(row) ||
          named.some((n) => n === row.id || n.toLowerCase() === row.title.toLowerCase())),
    )
    .slice(0, 4)
    .map((row) => ({ briefId: row.id, title: `${row.title} (v${row.version})` }));
  const stage = ownerLocks
    ? "brief"
    : revises && revises.stage !== "brief"
      ? revises.stage
      : "production";
  const row: BriefRow = {
    id: randomUUID(),
    spaceId: run.spaceId,
    botId: run.botId,
    userId: run.userId,
    threadId: run.threadId,
    runId: run.id,
    sourceMessageId: run.sourceMessageId,
    messageId: null,
    kind,
    title,
    goal,
    audience: clip(args.audience ?? revises?.audience, 400),
    mustHaves:
      args.must_have !== undefined ? strings(args.must_have, 12) : (revises?.mustHaves ?? []),
    mustNot: args.must_not !== undefined ? strings(args.must_not, 12) : (revises?.mustNot ?? []),
    references:
      args.references !== undefined
        ? cleanReferences(args.references)
        : (revises?.references ?? []),
    acceptance,
    budget: args.budget !== undefined ? cleanBudget(args.budget) : (revises?.budget ?? {}),
    budgetExtra: revises?.budgetExtra ?? {},
    questions,
    state: ownerLocks ? "draft" : "locked_by_agent",
    stage,
    gate: adapting
      ? "adapt"
      : ownerLocks
        ? "owner_brief"
        : (revises?.gate ?? (gateRow?.verdict === "self_brief" ? "self_brief" : "manual")),
    version: (revises?.version ?? 0) + 1,
    revisesId: revises?.id ?? null,
    supersededById: null,
    skipped: false,
    directions: revises?.directions ?? [],
    recommendedDirection: revises?.recommendedDirection ?? null,
    directionsMessageId: null,
    pickedDirection: revises?.pickedDirection ?? null,
    ownerReference: revises?.ownerReference ?? null,
    results: [],
    reliesOn,
    runIds: [...new Set([...(revises?.runIds ?? []), run.id])],
    budgetMessageId: null,
    budgetAskedAt: null,
    budgetStoppedAt: null,
    holdChangeId: null,
    vaultPath: null,
    workItemId: revises?.workItemId ?? null,
    inboxItemId: null,
    decisionId: null,
    lockedAt: ownerLocks ? null : new Date(),
    budgetFrom: ownerLocks ? null : new Date(),
    lockedVia: ownerLocks ? null : "agent",
    draftBuiltAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await store.insert(row);
  // Fork (integration 1129): the brief and the work item it is the brief of (1.45) name each
  // other before the card is posted, so the card carries the item's id.
  row.workItemId = (await workLink(() => linkBriefToWork(deps.prisma, row))) ?? row.workItemId;
  if (revises) {
    // The newer version takes the old one's place: it no longer binds or covers anything.
    await replaceBriefRow(deps, revises.id, {
      state: "superseded",
      supersededById: row.id,
      holdChangeId: null,
    });
    if (revises.pickedDirection || revises.ownerReference)
      await store.update(row.id, {
        pickedDirection: revises.pickedDirection,
        ownerReference: revises.ownerReference,
      });
    await refreshBriefCard(deps, revises.id, "brief", "replaced").catch(() => undefined);
  } else {
    // A new brief replaces a draft of this chat that still waits, so "yes" answers the newest.
    const live = await store.liveInChat(
      run.threadId,
      run.botId,
      new Date(Date.now() - config.liveHours * 3_600_000),
    );
    for (const old of live)
      if (old.id !== row.id && old.state === "draft" && !old.skipped && ownerLocks) {
        await replaceBriefRow(deps, old.id, { state: "superseded", supersededById: row.id });
        await refreshBriefCard(deps, old.id, "brief", "replaced").catch(() => undefined);
      }
  }
  const messageId = await postCard(
    deps,
    row,
    briefBlock(row, "brief", ownerLocks ? "pending" : "notice"),
    `brief:${row.id}:card`,
    card,
  );
  await store.update(row.id, { messageId });
  if (ownerLocks)
    await workLink(() =>
      noteBriefWaiting(deps.prisma, { workItemId: row.workItemId, on: "brief" }),
    );
  await store.setGateBrief(run.id, row.id);
  getLogger().info("brief.written", {
    "run.id": run.id,
    "brief.id": row.id,
    "brief.kind": kind,
    "brief.version": row.version,
    "brief.state": row.state,
    "brief.gate": row.gate,
    "brief.questions": questions.length,
    "brief.acceptance": acceptance.length,
  });
  if (ownerLocks)
    return {
      ok: true,
      briefId: row.id,
      status: "pending",
      note: "The brief is in the chat as one card for the owner (Approve / Edit / skip the brief, just build); on a call its short version is read out. End your turn now with ONE short line. Do not build and hand nothing on until he answers.",
    };
  return {
    ok: true,
    briefId: row.id,
    status: "locked",
    note: `The brief is locked and posted for the owner as a notice. Tell him in one line and carry on NOW in this same turn; it rides with every request you hand on. ${stageLine(row, config)}`,
  };
}

// --- The owner's decisions ---------------------------------------------------------------------

export class BriefNotFoundError extends Error {}

function applyEdit(row: BriefRow, edit: BriefEdit | undefined): Record<string, unknown> {
  if (!edit) return {};
  const answers = new Map((edit.answers ?? []).map((a) => [a.id, a.answer.trim()]));
  return {
    ...(edit.title !== undefined ? { title: edit.title } : {}),
    ...(edit.goal !== undefined ? { goal: edit.goal } : {}),
    ...(edit.audience !== undefined ? { audience: edit.audience } : {}),
    ...(edit.mustHaves !== undefined ? { mustHaves: edit.mustHaves } : {}),
    ...(edit.mustNot !== undefined ? { mustNot: edit.mustNot } : {}),
    ...(edit.references !== undefined ? { references: edit.references } : {}),
    ...(edit.acceptance !== undefined ? { acceptance: edit.acceptance } : {}),
    ...(edit.budget !== undefined ? { budget: edit.budget } : {}),
    ...(answers.size
      ? {
          questions: row.questions.map((q) =>
            answers.get(q.id) ? { ...q, answer: answers.get(q.id)! } : q,
          ),
        }
      : {}),
  };
}

/**
 * The owner's decision on a waiting brief, wherever it came from (card, voice, typed reply).
 * approve = locked by him (taste questions he left alone take the recommended default); the work
 * goes to the directions stage when the gate asked for his brief, else to production. A brand kit
 * is a record: locked and done. skip = build without a locked brief (the budget still guards).
 */
export async function applyBriefDecision(
  deps: BriefDeps,
  row: BriefRow,
  decision: "approve" | "change" | "skip",
  via: "click" | "voice" | "text",
  edit?: BriefEdit,
  options: Pick<BriefWriteOptions, "config" | "onBrandKitLocked"> = {},
): Promise<{ changed: boolean; row: BriefRow; block: BriefBlock | undefined }> {
  const config = options.config ?? briefConfig();
  const store = createBriefStore(deps.prisma);
  let changed = false;
  if (decision === "approve") {
    const patch = applyEdit(row, edit);
    const questions = ((patch.questions as BriefQuestion[] | undefined) ?? row.questions).map(
      (q) => ({ ...q, answer: q.answer ?? q.recommended }),
    );
    // Live fix 1129d (D9): a brand brief is work too: its deliverable (the identity) is still to
    // be made, so approving leads to the directions or production, never straight to "done".
    const stage =
      config.optionsFirst &&
      row.gate === "owner_brief" &&
      // A draft built before the lock is the first direction he has already seen.
      !row.draftBuiltAt &&
      !row.pickedDirection &&
      !row.ownerReference
        ? "options"
        : "production";
    changed = await store.update(
      row.id,
      {
        ...patch,
        questions,
        state: "locked_by_owner",
        stage,
        lockedAt: new Date(),
        budgetFrom: new Date(),
        lockedVia: via,
        ...(Object.keys(patch).some((key) => key !== "questions")
          ? { version: row.version + 1 }
          : {}),
      },
      ["draft"],
    );
  } else if (decision === "skip") {
    changed = await store.update(
      row.id,
      { skipped: true, stage: "production", lockedVia: via, budgetFrom: new Date() },
      ["draft"],
    );
  } else {
    changed = row.state === "draft" && !row.skipped;
  }
  const fresh = (await store.get(row.id)) ?? row;
  if (changed)
    await workLink(() => noteBriefAnswered(deps.prisma, { workItemId: fresh.workItemId }));
  if (changed)
    getLogger().info("brief.decided", {
      "brief.id": row.id,
      "brief.decision": decision,
      "brief.via": via,
      "brief.version": fresh.version,
      "brief.stage": fresh.stage,
    });
  const block = changed
    ? await refreshBriefCard(
        deps,
        row.id,
        "brief",
        decision === "approve" ? "approved" : decision === "skip" ? "skipped" : "changes",
      )
    : undefined;
  // Live fix 1129d (D9): the brand kit is recorded when its deliverable exists (the results of
  // the production stage), not at approval (brandKitDone).
  return { changed, row: fresh, block };
}

// --- The end of a turn: work built without the owner's brief ------------------------------------

/** Tools that only read or look something up: calling them builds nothing. */
const BRIEF_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "find_tool",
  "web_search",
  "web_fetch",
  "skill_read",
  "task_catalog",
  "schedule_list",
  "work_list",
  "list_secrets",
  "list_calendars",
  "list_calendar_events",
  "list_reminders",
]);

/** A tool step that produces something (by the tool's kind, never by what the request says). */
export function isProducingStep(name: string): boolean {
  return !BRIEF_REPORTING_TOOLS.has(name) && !BRIEF_LOOKUP_TOOLS.has(name);
}

/**
 * Fork (integration 1129): the bounded check at the end of a turn. The gate asked for the owner's
 * brief (a firm `owner_brief` verdict) and the agent built the work in the same turn anyway, with
 * shell or file tools the hand-off gate does not see. Nothing is discarded: what it delivered
 * stands as a DRAFT, the brief (the agent's, or one the platform writes from his request) waits
 * for him on its card, and the next runs of the work are bound to it. Counts tool steps by kind;
 * reads no text. Never throws.
 */
export async function settleBriefGateAtTurnEnd(
  deps: BriefDeps,
  run: BriefRun,
  input: {
    config?: BriefConfig | undefined;
    lease?: unknown;
    /** Starts the agent again when a late verdict never reached the run (integration 1129). */
    jobs?: Parameters<typeof startPlatformContinuation>[0]["jobs"] | undefined;
  } = {},
): Promise<{ bypassed: boolean; briefId?: string; steps?: number; continuedRunId?: string }> {
  const config = input.config ?? briefConfig();
  if (!config.gate || !BRIEF_TRIGGERS.has(run.trigger)) return { bypassed: false };
  // A verdict that was still on its way when the run started is in the table after this.
  const late = await lateGateOf(run.id, config);
  lateGates.delete(run.id);
  if (!config.bypassCheck && !late) return { bypassed: false };
  try {
    const store = createBriefStore(deps.prisma);
    const gate = await store.gateOf(run.id, "run_start");
    if (gate?.verdict !== "owner_brief" || gate.soft) return { bypassed: false };
    const bound = await store.boundTo(run.id);
    // His lock (or his "skip the brief, just build") is the permission the gate asked for.
    if (bound.some((row) => row.state === "locked_by_owner" || row.skipped))
      return { bypassed: false };
    // The run ended before it was told the verdict (it called nothing that waits for it), and no
    // brief exists: the agent is started once more with the instruction its prompt would have
    // carried, and that run stands under the same verdict.
    if (late && !late.delivered && input.jobs && !(await runHasBrief(store, run, config))) {
      const line = gateLine(gateFromRow(gate));
      const continuedRunId = line
        ? await startPlatformContinuation({ prisma: deps.prisma, jobs: input.jobs }, run, {
            nonce: `briefgate:${run.id}`,
            lines: [
              "The platform's size check of the owner's last request in this chat finished after you had answered.",
              line,
            ],
          })
        : null;
      if (continuedRunId) {
        await store.insertGate({
          ...gate,
          id: randomUUID(),
          runId: continuedRunId,
          sourceMessageId: null,
          basis: "late_verdict",
        });
        getLogger().info("brief.gate_late_continued", {
          "run.id": run.id,
          "run.continuation": continuedRunId,
          "brief.verdict": gate.verdict,
        });
        return { bypassed: false, continuedRunId };
      }
    }
    if (!config.bypassCheck) return { bypassed: false };
    const called = await deps.prisma.event.findMany({
      where: { runId: run.id, type: "agent.tool.called" },
      orderBy: { seq: "desc" },
      take: 200,
      select: { payload: true },
    });
    const steps = called.filter((event) => {
      const name = (event.payload as { name?: unknown } | null)?.name;
      return typeof name === "string" && isProducingStep(name);
    }).length;
    if (steps < config.bypassMinSteps) return { bypassed: false, steps };
    let row = bound.find((candidate) => candidate.state !== "superseded");
    if (row?.draftBuiltAt) return { bypassed: false, steps };
    const hadBrief = Boolean(row);
    if (row) {
      // The agent wrote a brief and built on without waiting: the brief goes (back) to him.
      await store.update(row.id, {
        state: "draft",
        stage: "brief",
        gate: "owner_brief",
        lockedAt: null,
        lockedVia: null,
        draftBuiltAt: new Date(),
      });
    } else {
      const source = run.sourceMessageId
        ? await deps.prisma.message.findFirst({
            where: { id: run.sourceMessageId, threadId: run.threadId },
            select: { id: true, role: true, blocks: true },
          })
        : null;
      const request = source ? messageText(readMessageBlocks(source as never).blocks) : "";
      const fresh: BriefRow = {
        id: randomUUID(),
        spaceId: run.spaceId,
        botId: run.botId,
        userId: run.userId,
        threadId: run.threadId,
        runId: run.id,
        sourceMessageId: run.sourceMessageId,
        messageId: null,
        kind: "work",
        title: clip(request.split("\n")[0], 100) || "Work built without a brief",
        goal: clip(request, 600),
        audience: "",
        mustHaves: [],
        mustNot: [],
        references: [],
        acceptance: ["He has seen the draft and confirmed it, or said what must change"],
        budget: {},
        budgetExtra: {},
        questions: [],
        state: "draft",
        stage: "brief",
        gate: "owner_brief",
        version: 1,
        revisesId: null,
        supersededById: null,
        skipped: false,
        directions: [],
        recommendedDirection: null,
        directionsMessageId: null,
        pickedDirection: null,
        ownerReference: null,
        results: [],
        reliesOn: [],
        runIds: [run.id],
        budgetMessageId: null,
        budgetAskedAt: null,
        budgetStoppedAt: null,
        holdChangeId: null,
        vaultPath: null,
        workItemId: null,
        inboxItemId: null,
        decisionId: null,
        lockedAt: null,
        lockedVia: null,
        draftBuiltAt: new Date(),
        budgetFrom: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      await store.insert(fresh);
      await store.update(fresh.id, { draftBuiltAt: fresh.draftBuiltAt });
      fresh.workItemId = (await workLink(() => linkBriefToWork(deps.prisma, fresh))) ?? null;
      row = fresh;
    }
    const current = (await store.get(row.id)) ?? row;
    // The card says what the delivered work is (`builtBeforeLock`): a new card, or the agent's
    // own card back to pending.
    if (current.messageId) {
      await refreshBriefCard(deps, current.id, "brief", "pending");
    } else {
      const messageId = await postCard(
        deps,
        current,
        briefBlock(current, "brief", "pending"),
        `brief:${current.id}:card`,
      );
      await store.update(current.id, { messageId });
    }
    await store.setGateBrief(run.id, current.id);
    await workLink(() =>
      noteBriefWaiting(deps.prisma, { workItemId: current.workItemId, on: "brief" }),
    );
    // Verdict and counts only: never the request.
    getLogger().warn("brief.gate_bypassed", {
      "run.id": run.id,
      "brief.id": current.id,
      "brief.steps": steps,
      "brief.min_steps": config.bypassMinSteps,
      "brief.had_brief": hadBrief,
    });
    return { bypassed: true, briefId: current.id, steps };
  } catch (error) {
    getLogger().warn("brief.bypass_check_failed", { "run.id": run.id, error: String(error) });
    return { bypassed: false };
  }
}

/** The message that goes to the agent as the owner's, after a card decision. */
export function briefDecisionMessage(
  row: BriefRow,
  decision: "approve" | "change" | "skip",
  text?: string,
): string {
  if (decision === "approve") return `Approved the brief "${row.title}". Go ahead.`;
  // Fork (FORK.md 1.57, live D17): skipping the brief lifts no stop point he set in his request.
  if (decision === "skip")
    return `Skip the brief for "${row.title}", just build it. Any stop or check-in I asked for in my request still stands.`;
  return `Change the brief "${row.title}":\n${text ?? ""}`;
}

/** The directions card: his pick, or none of them with his own reference. */
export async function pickBriefDirection(
  deps: BriefDeps,
  row: BriefRow,
  input: { directionId?: string | undefined; reference?: string | undefined },
): Promise<{ changed: boolean; row: BriefRow; block: BriefBlock | undefined; message: string }> {
  const store = createBriefStore(deps.prisma);
  const direction = input.directionId
    ? row.directions.find((d) => d.id === input.directionId)
    : undefined;
  if (!direction && !input.reference) throw new BriefNotFoundError();
  const open = row.stage === "options" && !row.pickedDirection && !row.ownerReference;
  if (open)
    await store.update(row.id, {
      stage: "production",
      // The options stage had its own allowance; production counts from his pick (D3).
      budgetFrom: new Date(),
      ...(direction ? { pickedDirection: direction.id } : { ownerReference: input.reference }),
    });
  const fresh = (await store.get(row.id)) ?? row;
  const block = open
    ? await refreshBriefCard(deps, row.id, "directions", direction ? "picked" : "own_reference")
    : undefined;
  if (open) await workLink(() => noteBriefAnswered(deps.prisma, { workItemId: fresh.workItemId }));
  if (open)
    getLogger().info("brief.direction_picked", {
      "brief.id": row.id,
      "brief.own_reference": !direction,
      "brief.directions": row.directions.length,
    });
  return {
    changed: open,
    row: fresh,
    block,
    message: direction
      ? `Go with direction ${direction.letter} "${direction.title}" for "${row.title}". Build it.`
      : `None of the directions for "${row.title}". My reference: ${input.reference ?? ""}`,
  };
}

/** The budget card: a further allowance (the brief's own, once more), or stop here. */
export async function decideBriefBudget(
  deps: BriefDeps,
  row: BriefRow,
  decision: "continue" | "stop",
  config: BriefConfig = briefConfig(),
): Promise<{ changed: boolean; row: BriefRow; block: BriefBlock | undefined; message: string }> {
  const store = createBriefStore(deps.prisma);
  const open = Boolean(row.budgetAskedAt) && !row.budgetStoppedAt;
  const spent = await store.spent(row.runIds, budgetSince(row));
  if (open && decision === "continue") {
    await store.update(row.id, { budgetExtra: continuedExtra(row, spent, config) });
    // The card of this allowance is answered; the next allowance may ask once more.
    await refreshBriefCard(deps, row.id, "budget", "continued", spent);
    await deps.prisma.$executeRawUnsafe(
      `UPDATE "briefs" SET "budgetAskedAt" = NULL, "budgetMessageId" = NULL WHERE "id" = $1`,
      row.id,
    );
  } else if (open) {
    await store.update(row.id, { budgetStoppedAt: new Date(), stage: "done" });
    await refreshBriefCard(deps, row.id, "budget", "stopped", spent);
  }
  const fresh = (await store.get(row.id)) ?? row;
  if (open)
    await workLink(() =>
      noteBriefAnswered(deps.prisma, {
        workItemId: fresh.workItemId,
        stopped: decision === "stop",
      }),
    );
  if (open)
    getLogger().info("brief.budget_decided", { "brief.id": row.id, "brief.decision": decision });
  return {
    changed: open,
    row: fresh,
    block: open
      ? briefBlock(fresh, "budget", decision === "continue" ? "continued" : "stopped", spent)
      : undefined,
    message:
      decision === "continue"
        ? `Continue with "${row.title}": you have the same budget once more.`
        : `Stop "${row.title}" here. Report what exists; build nothing more for it.`,
  };
}

/** The owner edits a brief from the Briefs list: a new version; `lock` also locks it. */
export async function updateBriefByOwner(
  deps: BriefDeps,
  row: BriefRow,
  edit: BriefEdit,
  lock: boolean,
): Promise<BriefRow> {
  const store = createBriefStore(deps.prisma);
  if (row.state === "superseded") return row;
  if (lock && row.state === "draft" && !row.skipped) {
    return (await applyBriefDecision(deps, row, "approve", "click", edit)).row;
  }
  const patch = applyEdit(row, edit);
  if (Object.keys(patch).length) {
    await store.update(row.id, {
      ...patch,
      version: row.version + 1,
      ...(lock
        ? {
            state: "locked_by_owner",
            lockedAt: new Date(),
            budgetFrom: new Date(),
            lockedVia: "click",
          }
        : {}),
    });
    await refreshBriefCard(
      deps,
      row.id,
      "brief",
      row.state === "draft" && !lock
        ? "pending"
        : lock || row.state === "locked_by_owner"
          ? "approved"
          : "notice",
    ).catch(() => undefined);
    getLogger().info("brief.edited", { "brief.id": row.id, "brief.lock": lock });
  }
  return (await store.get(row.id)) ?? row;
}

export async function supersedeBrief(
  deps: BriefDeps,
  row: BriefRow,
  byBriefId?: string,
): Promise<BriefRow> {
  const store = createBriefStore(deps.prisma);
  if (row.state !== "superseded") {
    await replaceBriefRow(deps, row.id, { state: "superseded", supersededById: byBriefId ?? null });
    await refreshBriefCard(deps, row.id, "brief", "replaced").catch(() => undefined);
    getLogger().info("brief.superseded", { "brief.id": row.id });
  }
  return (await store.get(row.id)) ?? row;
}

export async function briefContract(
  store: BriefStore,
  row: BriefRow & { botName?: string | null },
): Promise<Brief> {
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  return {
    id: row.id,
    botId: row.botId,
    botName: row.botName ?? null,
    threadId: row.threadId,
    title: row.title,
    briefKind: row.kind,
    goal: row.goal,
    audience: row.audience,
    mustHaves: row.mustHaves,
    mustNot: row.mustNot,
    references: row.references,
    acceptance: row.acceptance,
    budget: row.budget,
    questions: row.questions,
    state: row.state,
    stage: row.stage,
    gate: row.gate,
    version: row.version,
    revisesId: row.revisesId,
    supersededById: row.supersededById,
    skipped: row.skipped,
    onHold: Boolean(row.holdChangeId),
    directions: row.directions,
    pickedDirection: row.pickedDirection,
    ownerReference: row.ownerReference,
    results: row.results,
    reliesOn: row.reliesOn,
    spent: await store.spent(row.runIds, budgetSince(row)),
    workItemId: row.workItemId,
    inboxItemId: row.inboxItemId,
    decisionId: row.decisionId,
    lockedAt: iso(row.lockedAt),
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
  };
}

// --- Hand-off gate -----------------------------------------------------------------------------

export const OWNER_BRIEF_REQUIRED_NOTE =
  "Not sent: this work is large or a matter of the owner's taste and has no brief he locked. Call brief_write (title, goal, audience, must_have, must_not, references, done_when, budget, and the open taste questions each with your recommended default), end your turn with one short line, and hand it on after he approves on the card.";
export const SELF_BRIEF_FIRST_NOTE =
  "Not sent yet: write the brief first. Call brief_write (title, goal, audience, must_have, must_not, done_when, budget); it is locked at once and posted as a notice. Then send this request again in the same turn. Do not ask the owner anything.";
export const BRIEF_PENDING_NOTE =
  "Not sent: the brief for this work still waits for the owner's approval on its card. Hand nothing on until he approves it, says to skip it, or asks for changes.";
export const BRIEF_DIRECTIONS_PENDING_NOTE =
  "Not sent: the directions for this work wait for the owner's pick on their card. Production starts after he picks one or gives his own reference.";

export interface HandoffGate {
  /** Why the request is not sent; absent = allowed. */
  refused?: string;
  /** The brief the request goes out under. */
  briefId?: string;
  /** Text to append to the request so the recipient works under the brief. */
  attach?: string;
}

/**
 * Before a request goes to another agent or a helper. A run under a brief hands on only while
 * that brief is locked (or skipped by the owner), within budget and not held by a change of
 * direction, and the brief rides with the request. A run with no brief hands on unless the gate
 * asked for one. A run nobody sized (a routine, a watch event) is sized here, once, by the
 * request it hands on.
 */
export async function briefGateForHandoff(
  deps: BriefDeps,
  run: BriefRun,
  input: {
    ownerStartedRun: boolean;
    messagingChannelRun?: boolean | undefined;
    intent?: string | undefined;
    text: string;
    agentName?: string | undefined;
    config?: BriefConfig | undefined;
    gateJudge?: typeof judgeBriefGate | undefined;
    judgeOptions?: JudgeOptions | undefined;
  },
): Promise<HandoffGate> {
  const config = input.config ?? briefConfig();
  if (!config.gate || (input.intent ?? "request") !== "request" || input.messagingChannelRun)
    return {};
  try {
    const store = createBriefStore(deps.prisma);
    const bound = (await store.boundTo(run.id))[0];
    if (bound) {
      if (bound.state === "superseded") return { refused: `Not sent: ${BRIEF_DROPPED_NOTE}` };
      if (bound.holdChangeId) return { refused: `Not sent: ${BRIEF_HOLD_NOTE}` };
      if (bound.state === "draft" && !bound.skipped) return { refused: BRIEF_PENDING_NOTE };
      if (bound.budgetStoppedAt)
        return {
          refused: `Not sent: the owner stopped "${bound.title}" at its budget. Report what exists; build nothing more for it.`,
        };
      if (
        bound.stage === "options" &&
        bound.directionsMessageId &&
        !bound.pickedDirection &&
        !bound.ownerReference
      )
        return { refused: BRIEF_DIRECTIONS_PENDING_NOTE };
      const budget = await budgetState(store, bound, config);
      if (budget.over) {
        await raiseBudgetCardIfSpent(deps, store, bound, budget);
        return { refused: `Not sent: ${budgetSpentNote(bound.title, budget)}` };
      }
      const stage =
        bound.stage === "options"
          ? `\nStage: directions first. Deliver low-fidelity directions only (a thumbnail, an outline, one paragraph or one screen each); no finished work, the owner picks before production.`
          : bound.stage === "production"
            ? `\nStage: production. Report against the "done means" points by number.`
            : "";
      return {
        briefId: bound.id,
        attach: `[Brief for this work, binding: follow it and do not reopen what it settles]\n${briefText(bound, 1_600)}${stage}`,
      };
    }
    // A verdict still on its way is waited for here: a hand-off needs it (integration 1129).
    const lateGate = await lateGateOf(run.id, config);
    let gate = (await store.gateOf(run.id, "run_start")) ?? (await store.gateOf(run.id, "handoff"));
    if (
      !gate &&
      config.handoff &&
      config.judge &&
      !DELEGATED_TRIGGERS.has(run.trigger) &&
      !BRIEF_TRIGGERS.has(run.trigger) &&
      !run.delegatedFromRunId
    ) {
      const covers = await coverCandidates(store, run, config);
      const state = await judgeAndStore(
        store,
        run,
        "handoff",
        {
          request: input.text,
          agentName: input.agentName,
          covers,
          sourceMessageId: null,
        },
        config,
        input,
      );
      gate = await store.gateOf(run.id, "handoff");
      if (!gate && state.verdict !== "none") return {};
    }
    if (!gate || gate.soft || gate.verdict === "none") return {};
    const pending = (
      await store.liveInChat(
        run.threadId,
        run.botId,
        new Date(Date.now() - config.liveHours * 3_600_000),
      )
    ).find((row) => row.state === "draft" && !row.skipped);
    getLogger().info("brief.handoff_refused", {
      "run.id": run.id,
      "brief.verdict": gate.verdict,
      "brief.pending": Boolean(pending),
    });
    if (lateGate) lateGate.delivered = true;
    if (pending) return { refused: BRIEF_PENDING_NOTE };
    return {
      refused: gate.verdict === "owner_brief" ? OWNER_BRIEF_REQUIRED_NOTE : SELF_BRIEF_FIRST_NOTE,
    };
  } catch (error) {
    // A broken brief table must never stop delegation.
    getLogger().warn("brief.handoff_gate_failed", { error: String(error) });
    return {};
  }
}

/** The request text with the brief attached, within the bot-message limit. */
export function withBriefAttached(message: string, gate: HandoffGate): string {
  if (!gate.attach) return message;
  const room = BOT_MESSAGE_MAX_LENGTH - message.length - 2;
  if (room < 200) return message;
  return `${message}\n\n${gate.attach.length > room ? `${gate.attach.slice(0, room - 1)}…` : gate.attach}`;
}

/** After a request went out under a brief: the recipient's run counts toward its budget. */
export async function recordBriefRun(
  prisma: PrismaClient,
  gate: HandoffGate,
  runId: string | undefined,
): Promise<void> {
  if (!gate.briefId || !runId) return;
  try {
    await createBriefStore(prisma).addRun(gate.briefId, runId);
  } catch (error) {
    getLogger().warn("brief.run_record_failed", { error: String(error) });
  }
}

/** True when a locked brief of this run stands in for the plan notice (plan mode Notify). */
export async function lockedBriefCoversPlanNotice(
  prisma: PrismaClient,
  runId: string,
): Promise<boolean> {
  try {
    const bound = await createBriefStore(prisma).boundTo(runId);
    return bound.some(
      (row) =>
        (row.state === "locked_by_agent" || row.state === "locked_by_owner") && !row.holdChangeId,
    );
  } catch {
    return false;
  }
}

// --- Hold on expensive and outward tools ---------------------------------------------------------

/** Generation and hand-off tools: expensive whatever the approval mode says. */
export const BRIEF_EXPENSIVE_TOOLS: ReadonlySet<string> = new Set([
  "generate_image",
  "generate_video",
  "handoff_to_bot",
  "message_agent",
  "cloud_agent_launch",
  "spawn_bot",
  "service_call",
  "paid_request",
  "request_purchase",
]);

/** What a run whose brief's budget is spent may still do: report, attach, tidy its notes. */
export const BRIEF_REPORTING_TOOLS: ReadonlySet<string> = new Set([
  "message_user",
  "brief_write",
  "attach_file",
  "list_files",
  "read_file",
  "ask_user",
  "remember",
  "save_memory",
  "recall_memory",
  "standing_set",
  "scratchpad_list",
  "scratchpad_add",
  "scratchpad_update",
  "scratchpad_complete",
  "scratchpad_remove",
  "job_list",
  "job_status",
  "job_output",
  "job_stop",
  "search_history",
  "read_history",
  "knowledge_search",
  "knowledge_read",
  "bot_queue",
  "end_call",
]);

const HOLD_TTL_MS = 15_000;
type HoldEntry = { at: number; hold?: { kind: "change" | "budget"; note: string } | undefined };
const holds = new Map<string, HoldEntry>();

/** Test seam: forget what was cached. */
export function resetBriefHoldCache(): void {
  holds.clear();
  runVerdicts.clear();
}

/**
 * Asked before a tool runs. Returns why the call is refused, or undefined. Only runs that work
 * under a brief (or are listed on a change of direction) can be held:
 * - a change of direction waiting for the owner: the EXPENSIVE and OUTWARD tools only;
 * - a spent budget: everything except the reporting tools, so the run stops and reports.
 * message_bot and run_subagent are left to the hand-off gate (briefGateForHandoff).
 * The lookup is cached per run for a few seconds; any error lets the call through.
 */
export async function briefToolHold(
  deps: BriefDeps,
  run: BriefRun,
  toolName: string,
  call: { consequential: boolean; args?: Record<string, unknown> | undefined },
  config: BriefConfig = briefConfig(),
): Promise<string | undefined> {
  if (!config.gate) return undefined;
  // Hand-offs are judged by the hand-off gate, which knows the brief; anything else a run tells
  // another agent (a result, a status, a question) is reporting.
  if (toolName === "message_bot" || toolName === "run_subagent") return undefined;
  try {
    const late = lateGates.get(run.id);
    if (late && !late.delivered && !BRIEF_REPORTING_TOOLS.has(toolName)) {
      const note = await lateGateNote(deps, run, late, toolName, config);
      if (note) return note;
    }
    // Live fix 1129d (D8): a verdict that asks for a brief holds EVERY producing call of the run
    // (the rest of that step and the later steps) until the brief exists and, for his brief, until
    // he approves or skips it; not only the first call after a late verdict.
    if (!BRIEF_REPORTING_TOOLS.has(toolName)) {
      const note = await gateHold(deps, run, config);
      if (note) return note;
    }
    let entry = holds.get(run.id);
    if (!entry || Date.now() - entry.at > HOLD_TTL_MS) {
      entry = { at: Date.now(), hold: await findHold(deps, run, config) };
      holds.set(run.id, entry);
      if (holds.size > 2_000) for (const key of [...holds.keys()].slice(0, 500)) holds.delete(key);
    }
    const hold = entry.hold;
    if (!hold) return undefined;
    if (hold.kind === "change")
      return call.consequential || BRIEF_EXPENSIVE_TOOLS.has(toolName) ? hold.note : undefined;
    return BRIEF_REPORTING_TOOLS.has(toolName) ? undefined : hold.note;
  } catch (error) {
    getLogger().warn("brief.tool_hold_failed", { error: String(error) });
    return undefined;
  }
}

export const BRIEF_WAITS_OWNER_BUILD_NOTE =
  "Not run: the brief for this work waits for the owner's approval on its card. Build, write and produce nothing for it until he approves it, says to skip it, or asks for changes; end your turn with one short line.";

const VERDICT_TTL_MS = 60_000;
const runVerdicts = new Map<
  string,
  { at: number; gate: Pick<GateState, "verdict" | "soft"> | undefined }
>();

/** The run's own gate verdict: the late one when it arrived, else the stored row (cached). */
async function runVerdict(
  store: BriefStore,
  run: BriefRun,
): Promise<Pick<GateState, "verdict" | "soft"> | undefined> {
  const late = lateGates.get(run.id);
  if (late?.verdict) return late.verdict;
  const cached = runVerdicts.get(run.id);
  if (cached && Date.now() - cached.at < VERDICT_TTL_MS) return cached.gate;
  const row = await store.gateOf(run.id, "run_start");
  const gate = row ? { verdict: row.verdict, soft: row.soft } : undefined;
  // A missing row may still be written (a late verdict): only a found one is kept long.
  runVerdicts.set(run.id, { at: row ? Date.now() : Date.now() - VERDICT_TTL_MS + 2_000, gate });
  if (runVerdicts.size > 2_000)
    for (const key of [...runVerdicts.keys()].slice(0, 500)) runVerdicts.delete(key);
  return gate;
}

/**
 * Live fix 1129d (D8): the hold of a run whose own verdict asks for a brief. owner_brief: nothing
 * is produced until a brief exists and he approved or skipped it. self_brief: nothing until the
 * brief exists (it is locked at once). A soft verdict (the judge did not answer) holds nothing.
 */
async function gateHold(
  deps: BriefDeps,
  run: BriefRun,
  config: BriefConfig,
): Promise<string | undefined> {
  const store = createBriefStore(deps.prisma);
  const gate = await runVerdict(store, run);
  if (!gate || gate.soft || gate.verdict === "none") return undefined;
  const bound = await store.boundTo(run.id);
  const since = new Date(Date.now() - config.liveHours * 3_600_000);
  const drafts = bound.length
    ? []
    : (await store.liveInChat(run.threadId, run.botId, since)).filter(
        (row) => row.state === "draft" && !row.skipped,
      );
  if (!bound.length && !drafts.length) {
    const line = gateLine({ verdict: gate.verdict, soft: false, basis: "judge" });
    return line ? `Not run yet: ${line} Call this tool again only when that is done.` : undefined;
  }
  if (gate.verdict !== "owner_brief") return undefined;
  const waiting = bound.length
    ? bound.every((row) => row.state === "draft" && !row.skipped)
    : drafts.length > 0;
  return waiting ? BRIEF_WAITS_OWNER_BUILD_NOTE : undefined;
}

async function findHold(
  deps: BriefDeps,
  run: BriefRun,
  config: BriefConfig,
): Promise<HoldEntry["hold"]> {
  const store = createBriefStore(deps.prisma);
  const ids = [run.id, ...(run.delegatedFromRunId ? [run.delegatedFromRunId] : [])];
  let briefs: BriefRow[] = [];
  for (const id of ids) {
    briefs = await store.boundTo(id);
    if (briefs.length) break;
  }
  const held = briefs.find((row) => row.holdChangeId);
  if (held)
    return {
      kind: "change",
      note: held.state === "superseded" ? BRIEF_DROPPED_NOTE : BRIEF_HOLD_NOTE,
    };
  const change = await store.changeHoldingRun(run.spaceId, run.id);
  const item = change?.items.find((entry) => entry.type === "run" && entry.refId === run.id);
  if (change && item && (change.status === "pending" || item.action === "drop"))
    return {
      kind: "change",
      note:
        item.action === "drop"
          ? "The owner dropped this work after a change of direction. Send, publish and hand on nothing for it; say in one line that it was dropped."
          : BRIEF_HOLD_NOTE,
    };
  if (!config.budgetGuard) return undefined;
  for (const row of briefs) {
    if (row.state === "draft" && !row.skipped) continue;
    if (row.budgetStoppedAt)
      return {
        kind: "budget",
        note: `The owner stopped "${row.title}" at its budget. Produce nothing more for it; report what exists.`,
      };
    const budget = await budgetState(store, row, config);
    if (budget.over) {
      await raiseBudgetCardIfSpent(deps, store, row, budget);
      return { kind: "budget", note: budgetSpentNote(row.title, budget) };
    }
  }
  return undefined;
}
