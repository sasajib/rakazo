/**
 * Fork (FORK.md 1.46): the owner's inbox ("Waiting on you").
 *
 * One item is one thing that waits on the owner. It comes from a card in a chat (any block
 * `isNeedsPersonBlock` knows: a question, an approval, a secret, a plan, a learned skill, a
 * takeover, a server to connect) or from a question an agent wrote as prose at the end of a
 * reply. The same question from several runs or agents is one item with several askers; one answer
 * goes to each of them through the path its card already has. An item whose card was answered in
 * the chat closes with that answer; one whose run ended, or whose question was settled elsewhere,
 * is retired and its card says so.
 *
 * What a card is, and whether it still waits, is read from the stored block and the run's status:
 * facts. Whether two questions are one, and whether an answer settles another question, is a
 * model's reading (judge.ts) with "no" as the answer whenever it is unsure or unreachable.
 */
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { InboxAsker, InboxCard, InboxKind, InboxOption, ResolvedDecision } from "@rakazo/core";
import {
  ATTENTION_INBOX_KINDS,
  exactBriefInboxOption,
  inboxCardOf,
  inboxCompareText,
  inboxItemPushesNow,
  matchingOption,
  sameQuestionMerges,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { ledgerConfig } from "../memory-ledger/config.js";
import type { Embedder } from "../memory-ledger/embeddings.js";
import { createEmbedder } from "../memory-ledger/embeddings.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import type { DecisionJudgeOptions } from "./judge.js";
import { judgeSameQuestion, judgeSettledByAnswer } from "./judge.js";
import { applyMemoryCheckAnswer, memoryCheckAnswers } from "./memory-check.js";
import type { DecisionRow, DecisionStore, InboxItemRow } from "./store.js";
import { createDecisionStore } from "./store.js";

export interface InboxDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "answerRunInput" | "notify">;
  jobs: Pick<JobPublisher, "enqueue">;
  /** Test seams. */
  embedder?: Embedder | undefined;
  /**
   * Fork (FORK.md 1.65): reads his typed words on a brief card (briefs/owner-words.ts
   * `briefWordsInboxOption`, wired by the API): the option they clearly choose, else undefined.
   */
  briefWords?:
    | ((
        item: InboxItemRow,
        text: string,
        options: { judgeOptions?: DecisionJudgeOptions | undefined },
      ) => Promise<
        | { optionId: string; quote: string }
        /** Fork (FORK.md 1.66): the judge failed; nothing may be read as a change. */
        | { unread: true; failure?: string | undefined }
        | undefined
      >)
    | undefined;
  judge?: DecisionJudgeOptions | undefined;
  config?: DecisionsConfig | undefined;
  now?: (() => Date) | undefined;
  /**
   * Integration 1129: a backfill (a Space's first scan, going back OWNER_INBOX_BACKFILL_DAYS)
   * says nothing per item: no log line each, one summary line from the caller.
   */
  quiet?: boolean | undefined;
}

/** A per-item line, unless the pass is a backfill (which logs one summary). */
function itemLog(deps: Pick<InboxDeps, "quiet">, event: string, fields: Record<string, unknown>) {
  if (!deps.quiet) getLogger().info(event, fields);
}

const EMBED_BUDGET_MS = 2_500;
let sharedEmbedder: Embedder | undefined | null = null;

/** The text's vector, or undefined: no service, a slow one, or an odd answer. Never throws. */
export async function embedForInbox(
  deps: Pick<InboxDeps, "embedder">,
  text: string,
): Promise<number[] | undefined> {
  if (sharedEmbedder === null) sharedEmbedder = createEmbedder(ledgerConfig().embeddings);
  const embedder = deps.embedder ?? sharedEmbedder;
  if (!embedder) return undefined;
  try {
    return await embedder.embed(text, AbortSignal.timeout(EMBED_BUDGET_MS));
  } catch {
    return undefined;
  }
}

/** For tests: forget the process-wide embedder (its config is read once). */
export function resetInboxEmbedder(): void {
  sharedEmbedder = null;
}

const title = (question: string): string => {
  const line = question.replace(/\s+/g, " ").trim();
  return line.length > 110 ? `${line.slice(0, 109)}…` : line;
};

const stricter = (a: string, b: string) => (a === "must_ask" || b === "must_ask" ? "must_ask" : a);
const COST = { low: 0, medium: 1, high: 2 } as const;

export interface TrackInput {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  runId?: string | null | undefined;
  messageId?: string | null | undefined;
  card: InboxCard;
  /** The decision judge's reading, when the question went through it. */
  verdict?: ResolvedDecision | undefined;
  askedAt?: Date | undefined;
  /** Integration 1129: the tracked work item the asking run carries, when it has one. */
  workItemId?: string | null | undefined;
}

export interface TrackResult {
  item: InboxItemRow;
  /** created = a new item; merged = added as an asker to an open one; known = already tracked. */
  outcome: "created" | "merged" | "known";
}

/** The option id a recommendation names on this card, or the text itself for a free answer. */
function recommendedFor(card: InboxCard, verdict: ResolvedDecision | undefined): string | null {
  // Live fix 1129d (N1): money and outward questions carry no recommended default: none can be
  // "spend / send", and no deadline default applies to them.
  if (verdict?.class === "money" || verdict?.class === "outward") return null;
  if (verdict?.choice) {
    const label = matchingOption(
      verdict.choice,
      card.options.map((option) => option.label),
    );
    const option = label ? card.options.find((candidate) => candidate.label === label) : undefined;
    if (option) return option.id;
    // A proposal's default must be something that can be applied: an option, or for a question
    // with no options the text itself.
    if (!card.options.length) return verdict.choice;
  }
  return card.recommended ?? null;
}

/** Agents' names by id (for the dedupe judge); a failed read is no names. */
async function agentNames(
  prisma: PrismaClient,
  spaceId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const rows = await prisma.bot
    .findMany({ where: { id: { in: wanted }, spaceId }, select: { id: true, name: true } })
    .catch(() => []);
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** Fork (FORK.md 1.58): what one asker's question is about: its work item and its brief. */
export interface AskerWork {
  workItemId?: string | undefined;
  briefId?: string | undefined;
  /** For the dedupe judge: the work item's and the brief's titles. */
  title?: string | undefined;
}

const askerKey = (asker: { botId: string; threadId: string; workItemId?: string | undefined }) =>
  `${asker.botId}|${asker.threadId}|${asker.workItemId ?? ""}`;

/**
 * Fork (FORK.md 1.58, live 1129g D24): each asker's work, read in two queries: the work item it
 * carried (title, brief), else the chat's current brief by that agent. A failed read is no work
 * (the judge then reads the words alone).
 */
export async function askerWorkOf(
  prisma: PrismaClient,
  spaceId: string,
  askers: ReadonlyArray<{ botId: string; threadId: string; workItemId?: string | undefined }>,
): Promise<Map<string, AskerWork>> {
  const out = new Map<string, AskerWork>();
  const itemIds = [
    ...new Set(askers.flatMap((asker) => (asker.workItemId ? [asker.workItemId] : []))),
  ];
  const threadIds = [...new Set(askers.map((asker) => asker.threadId).filter(Boolean))];
  const items = itemIds.length
    ? await prisma
        .$queryRawUnsafe<Array<{ id: string; title: string; briefId: string | null }>>(
          `SELECT "id", "title", "briefId" FROM "work_items" WHERE "spaceId" = $1 AND "id" = ANY($2::text[])`,
          spaceId,
          itemIds,
        )
        .catch(() => [])
    : [];
  const briefs = threadIds.length
    ? await prisma
        .$queryRawUnsafe<Array<{ id: string; title: string; threadId: string; botId: string }>>(
          `SELECT DISTINCT ON ("threadId", "botId") "id", "title", "threadId", "botId" FROM "briefs"
            WHERE "spaceId" = $1 AND "threadId" = ANY($2::text[]) AND "state" <> 'superseded'
            ORDER BY "threadId", "botId", "updatedAt" DESC`,
          spaceId,
          threadIds,
        )
        .catch(() => [])
    : [];
  const briefTitles = new Map<string, string>();
  const ofItemBriefs = [...new Set(items.flatMap((row) => (row.briefId ? [row.briefId] : [])))];
  if (ofItemBriefs.length) {
    const rows = await prisma
      .$queryRawUnsafe<Array<{ id: string; title: string }>>(
        `SELECT "id", "title" FROM "briefs" WHERE "spaceId" = $1 AND "id" = ANY($2::text[])`,
        spaceId,
        ofItemBriefs,
      )
      .catch(() => []);
    for (const row of rows) briefTitles.set(row.id, row.title);
  }
  for (const asker of askers) {
    const item = asker.workItemId ? items.find((row) => row.id === asker.workItemId) : undefined;
    const brief = briefs.find(
      (row) => row.threadId === asker.threadId && row.botId === asker.botId,
    );
    const briefId = item?.briefId ?? brief?.id;
    const briefTitle = item?.briefId ? briefTitles.get(item.briefId) : brief?.title;
    const titles = [...new Set([item?.title, briefTitle].filter((text): text is string => !!text))];
    out.set(askerKey(asker), {
      ...(asker.workItemId ? { workItemId: asker.workItemId } : {}),
      ...(briefId ? { briefId } : {}),
      ...(titles.length ? { title: titles.join(" / ") } : {}),
    });
  }
  return out;
}

/**
 * Fork (FORK.md 1.58, live 1129g D24): a deterministic guard before the judge. Two askers whose
 * questions belong to different work items, or to different briefs, never share one item: one
 * answer cannot be his decision for two pieces of work.
 */
export function differentWork(a: AskerWork | undefined, b: AskerWork | undefined): boolean {
  if (!a || !b) return false;
  if (a.workItemId && b.workItemId && a.workItemId !== b.workItemId) return true;
  return Boolean(a.briefId && b.briefId && a.briefId !== b.briefId);
}

/**
 * Fork (FORK.md 1.58, live 1129g D23): the cards of this agent's chat that already put a step to
 * him: a brief waiting on him (approval, a direction to pick, a budget) and a pending change of
 * direction that lists this chat's work. Each as the question it asks him.
 */
export async function openOwnerCardsIn(
  prisma: PrismaClient,
  input: { spaceId: string; threadId: string; botId: string },
): Promise<Array<{ id: string; kind: "brief" | "direction"; question: string }>> {
  const briefs = await prisma
    .$queryRawUnsafe<
      Array<{
        id: string;
        title: string;
        goal: string;
        state: string;
        stage: string;
        budgetAskedAt: Date | null;
      }>
    >(
      `SELECT b."id", b."title", b."goal", b."state", b."stage", b."budgetAskedAt" FROM "briefs" b
        WHERE b."spaceId" = $1 AND b."threadId" = $2 AND b."botId" = $3
          AND b."state" <> 'superseded' AND b."stage" <> 'done' AND (
            (b."state" = 'draft' AND NOT b."skipped")
            OR (b."state" <> 'draft' AND b."stage" = 'options' AND b."directionsMessageId" IS NOT NULL
                AND b."pickedDirection" IS NULL AND b."ownerReference" IS NULL)
            OR (b."state" <> 'draft' AND b."budgetAskedAt" IS NOT NULL AND b."budgetStoppedAt" IS NULL))
        ORDER BY b."updatedAt" DESC LIMIT 2`,
      input.spaceId,
      input.threadId,
      input.botId,
    )
    .catch(() => []);
  const changes = await prisma
    .$queryRawUnsafe<Array<{ id: string; statement: string; items: unknown }>>(
      `SELECT "id", "statement", "items" FROM "direction_changes"
        WHERE "spaceId" = $1 AND "status" = 'pending'
          AND ("threadId" = $2 OR "items" @> $3::jsonb)
        ORDER BY "createdAt" DESC LIMIT 2`,
      input.spaceId,
      input.threadId,
      JSON.stringify([{ threadId: input.threadId }]),
    )
    .catch(() => []);
  return [
    ...briefs.map((row) => ({
      id: row.id,
      kind: "brief" as const,
      question:
        row.state === "draft"
          ? `Do you approve the brief "${row.title}"${row.goal ? ` (${row.goal.slice(0, 200)})` : ""} so the work can start?`
          : row.stage === "options"
            ? `Which direction do you pick for "${row.title}"?`
            : `Do you approve the extra budget for "${row.title}"?`,
    })),
    ...changes.map((row) => {
      const items = (Array.isArray(row.items) ? row.items : []) as Array<{ title?: unknown }>;
      const titles = items.map((item) => String(item.title ?? "")).filter(Boolean);
      return {
        id: row.id,
        kind: "direction" as const,
        question: `The direction changed: ${row.statement.slice(0, 300)}. For the work it affects${titles.length ? ` (${titles.slice(0, 4).join("; ")})` : ""}: adapt it, continue as is, or drop it? Approve going ahead with the change?`,
      };
    }),
  ];
}

/**
 * Fork (FORK.md 1.58, live 1129g D23): a question the agent puts to him while a brief card or a
 * direction card of its chat is open folds into that card when it asks the card's own step,
 * whatever the run's brief verdict was. Whether it asks that step is the dedupe judge's reading
 * (one answer settles both); no verdict, or unsure, = filed as its own card (the safe side).
 */
export async function ownerCardForQuestion(
  deps: Pick<InboxDeps, "prisma" | "judge" | "config">,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    botName?: string | undefined;
    question: string;
  },
): Promise<{ id: string; kind: "brief" | "direction" } | undefined> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inboxDedupe || !input.question.trim()) return undefined;
  const cards = await openOwnerCardsIn(deps.prisma, input);
  if (!cards.length) return undefined;
  const judged = await judgeSameQuestion(
    { question: input.question, options: [], askedBy: input.botName },
    cards.map((card) => ({
      id: card.id,
      question: card.question,
      options: [],
      askedBy: input.botName,
    })),
    { ...deps.judge, config },
  );
  if (typeof judged.answer === "string") return undefined;
  const hit = judged.answer
    .filter((entry) => sameQuestionMerges(entry, config.inboxDedupeMinConfidence, false))
    .sort((a, b) => b.confidence - a.confidence)[0];
  const card = hit ? cards.find((entry) => entry.id === hit.id) : undefined;
  return card ? { id: card.id, kind: card.kind } : undefined;
}

/**
 * Put a waiting card (or a prose ask) into the inbox: known already, merged into the open item
 * that asks the same thing, or a new item.
 */
export async function trackInboxCard(deps: InboxDeps, input: TrackInput): Promise<TrackResult> {
  const config = deps.config ?? decisionsConfig();
  const store = createDecisionStore(deps.prisma);
  const now = deps.now?.() ?? new Date();
  const { card } = input;
  const probe = { messageId: input.messageId ?? undefined, refId: card.refId };
  const known = await store.findByAsker(input.spaceId, probe);
  if (known) return { item: known, outcome: "known" };
  const askerWorkItemId = input.workItemId ?? card.workItemId ?? undefined;
  const asker: InboxAsker = {
    botId: input.botId,
    threadId: input.threadId,
    ...(askerWorkItemId ? { workItemId: askerWorkItemId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(card.refId ? { refId: card.refId } : {}),
    state: "waiting",
    askedAt: (input.askedAt ?? now).toISOString(),
  };
  const compare = inboxCompareText(card);
  const embedding = await embedForInbox(deps, compare);
  const verdict = input.verdict;
  const rule = card.ownerOnly ? "must_ask" : (verdict?.rule ?? "must_ask");
  const recommended = recommendedFor(card, verdict);

  // The same question, already open: one item, one more asker. Only questions merge (an approval,
  // a plan or a learned skill is its own thing), and a secret card only with a secret card.
  const mergeable = card.kind === "ask" || card.kind === "prose" || card.blockKind === "secret";
  if (config.inboxDedupe && mergeable) {
    const shortlist = (
      await store.nearestOpenItems(input.spaceId, embedding, {
        limit: 4,
        minSimilarity: config.inboxDedupeMinSimilarity,
      })
    ).filter((candidate) =>
      card.blockKind === "secret"
        ? candidate.blockKind === "secret"
        : candidate.kind === "ask" || candidate.kind === "prose",
    );
    // Fork (FORK.md 1.58, live 1129g D24): each asker's work. Different work items or briefs
    // never merge; the judge sees the work and must name the shared subject across agents.
    const askerOf = (candidate: InboxItemRow) =>
      candidate.askers
        .filter((entry) => entry.state === "waiting")
        .map((entry) => ({
          botId: entry.botId,
          threadId: entry.threadId,
          workItemId:
            entry.workItemId ??
            (candidate.askers[0] === entry ? (candidate.workItemId ?? undefined) : undefined),
        }));
    const works = shortlist.length
      ? await askerWorkOf(deps.prisma, input.spaceId, [
          { botId: input.botId, threadId: input.threadId, workItemId: askerWorkItemId },
          ...shortlist.flatMap(askerOf),
        ])
      : new Map<string, AskerWork>();
    const mine = works.get(
      askerKey({ botId: input.botId, threadId: input.threadId, workItemId: askerWorkItemId }),
    );
    const candidates = shortlist.filter((candidate) => {
      const apart = askerOf(candidate).some((entry) =>
        differentWork(mine, works.get(askerKey(entry))),
      );
      if (apart)
        itemLog(deps, "inbox.merge_refused", {
          "inbox.item_id": candidate.id,
          "inbox.basis": "different_work",
          "bot.id": input.botId,
        });
      return !apart;
    });
    const workOf = (candidate: InboxItemRow) =>
      [
        ...new Set(
          askerOf(candidate).flatMap((entry) => {
            const title = works.get(askerKey(entry))?.title;
            return title ? [title] : [];
          }),
        ),
      ].join("; ") || undefined;
    if (candidates.length) {
      // Fork (FORK.md 1.54): the judge is told who asks (a question about an agent itself is
      // that agent's own, however alike the words).
      const names = await agentNames(deps.prisma, input.spaceId, [
        input.botId,
        ...candidates.flatMap((candidate) => candidate.askers.map((asker) => asker.botId)),
      ]);
      const judged = await judgeSameQuestion(
        {
          question: card.question,
          options: card.options.map((option) => option.label),
          askedBy: names.get(input.botId),
          work: mine?.title,
        },
        candidates.map((candidate) => ({
          id: candidate.id,
          question: candidate.question,
          options: candidate.options.map((option) => option.label),
          askedBy:
            [
              ...new Set(
                candidate.askers.flatMap((asker) => {
                  const name = names.get(asker.botId);
                  return name ? [name] : [];
                }),
              ),
            ].join(", ") || undefined,
          work: workOf(candidate),
        })),
        { ...deps.judge, config },
      );
      const crossAgent = (id: string) =>
        candidates
          .find((candidate) => candidate.id === id)
          ?.askers.some((entry) => entry.botId !== input.botId) ?? false;
      const same =
        typeof judged.answer === "string"
          ? undefined
          : judged.answer
              .filter((entry) =>
                sameQuestionMerges(entry, config.inboxDedupeMinConfidence, crossAgent(entry.id)),
              )
              .sort((a, b) => b.confidence - a.confidence)[0];
      const target = same ? candidates.find((candidate) => candidate.id === same.id) : undefined;
      // Fork (FORK.md 1.66, 46g): another tracker of this very card may have filed it meanwhile.
      const filed = target ? await store.findByAsker(input.spaceId, probe) : undefined;
      if (filed) return { item: filed, outcome: "known" };
      if (target) {
        const merged = await store.updateItem(
          input.spaceId,
          target.id,
          {
            askers: [...target.askers, asker],
            rule: stricter(target.rule, rule) as InboxItemRow["rule"],
            costOfDelay:
              verdict && COST[verdict.costOfDelay] > COST[target.costOfDelay]
                ? verdict.costOfDelay
                : target.costOfDelay,
          },
          "open",
        );
        if (merged) {
          itemLog(deps, "inbox.merged", {
            "inbox.item_id": merged.id,
            "inbox.askers": merged.askers.length,
            "bot.id": input.botId,
            "thread.id": input.threadId,
            "run.id": input.runId ?? undefined,
          });
          return { item: merged, outcome: "merged" };
        }
      }
    }
  }
  const deadlineHours =
    !card.ownerOnly && rule === "propose_default" && recommended ? verdict?.deadlineHours : null;
  // Fork (FORK.md 1.66, journey 46g): two trackers of the same card (the run's own filing in the
  // worker, a reconcile pass from the API's list) both passed the check above while the other
  // was still embedding / judging, and the card was filed twice. The insert is serialised per
  // card (a transaction lock on its message / ref id) and checks again under the lock.
  const filed = await insertItemOnce(deps.prisma, input.spaceId, probe, {
    spaceId: input.spaceId,
    userId: input.userId,
    kind: card.kind,
    blockKind: card.blockKind,
    title: title(card.question),
    question: card.question,
    detail: card.detail ?? null,
    options: card.options,
    recommended,
    rule: rule as InboxItemRow["rule"],
    class: verdict?.class ?? null,
    deadlineAt: deadlineHours ? new Date(now.getTime() + deadlineHours * 3_600_000) : null,
    blocked: verdict?.blocked || null,
    costOfDelay: verdict?.costOfDelay ?? "medium",
    askers: [asker],
    workItemId: input.workItemId ?? card.workItemId ?? null,
    // Fork (FORK.md 1.54): kept so the re-check sweep can ask the decision judge again for a
    // question it filed only because it had no verdict in time.
    decisionBasis: verdict?.basis ?? null,
    embedding,
    createdAt: input.askedAt,
  });
  if (!filed.created) return { item: filed.item, outcome: "known" };
  const item = filed.item;
  if (item.workItemId)
    await deps.prisma.workItem
      .updateMany({
        where: { id: item.workItemId, spaceId: input.spaceId },
        data: { inboxItemId: item.id },
      })
      .catch(() => undefined);
  itemLog(deps, "inbox.created", {
    "inbox.item_id": item.id,
    "inbox.kind": item.kind,
    "inbox.block_kind": item.blockKind,
    "inbox.rule": item.rule,
    "inbox.cost_of_delay": item.costOfDelay,
    "bot.id": input.botId,
    "thread.id": input.threadId,
    "run.id": input.runId ?? undefined,
  });
  return { item, outcome: "created" };
}

/**
 * Fork (FORK.md 1.66, journey 46g): insert an inbox item unless one already tracks this card
 * (its message id or ref id), checked again under a transaction lock on that key so that two
 * concurrent trackers of the same card file it once. No key: a plain insert.
 */
export async function insertItemOnce(
  prisma: PrismaClient,
  spaceId: string,
  probe: { messageId?: string | undefined; refId?: string | undefined },
  input: Parameters<DecisionStore["insertItem"]>[0],
): Promise<{ item: InboxItemRow; created: boolean }> {
  const key = probe.refId ?? probe.messageId;
  if (!key) return { item: await createDecisionStore(prisma).insertItem(input), created: true };
  const { embedding, ...row } = input;
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS "locked"`,
      `inbox-card:${spaceId}:${key}`,
    );
    const store = createDecisionStore(tx as never);
    const again = await store.findByAsker(spaceId, probe);
    if (again) return { item: again, created: false };
    // The vector is set after the transaction: a database without pgvector fails that statement.
    return { item: await store.insertItem(row), created: true };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (result.created && embedding?.length)
    await createDecisionStore(prisma).setItemEmbedding(result.item.id, embedding);
  return result;
}

/** The cards of one stored message that still wait on the person. */
export function waitingCardsOf(message: { id: string; blocks: unknown }): InboxCard[] {
  return storedMessageBlocks(message as Parameters<typeof storedMessageBlocks>[0]).flatMap(
    (block: MessageBlock) => {
      const card = inboxCardOf(block);
      return card ? [card] : [];
    },
  );
}

type CardState =
  | {
      state: "waiting";
      runWaiting: boolean;
      /** Fork (FORK.md 1.54): the asking run is over (completed, failed, cancelled) or gone. */
      runEnded?: boolean | undefined;
    }
  | { state: "answered"; answer: string }
  | { state: "gone" };

/** Where an asker's card stands now: still waiting, answered (in the chat), or gone. */
async function cardState(
  prisma: PrismaClient,
  spaceId: string,
  item: Pick<InboxItemRow, "kind" | "blockKind">,
  asker: InboxAsker,
): Promise<CardState> {
  if (!asker.messageId) return { state: "gone" };
  const message = await prisma.message.findFirst({
    where: { id: asker.messageId, thread: { spaceId } },
    select: { id: true, blocks: true },
  });
  if (!message) return { state: "gone" };
  if (item.kind === "prose") return { state: "waiting", runWaiting: false };
  const blocks = storedMessageBlocks(message);
  const waiting = blocks.some((block) => {
    const card = inboxCardOf(block);
    return (
      card !== undefined &&
      card.blockKind === item.blockKind &&
      (!asker.refId || card.refId === asker.refId)
    );
  });
  if (waiting) {
    const run = asker.runId
      ? await prisma.run.findFirst({
          where: { id: asker.runId, spaceId },
          select: { status: true },
        })
      : null;
    return {
      state: "waiting",
      runWaiting: run?.status === "waiting_input" || run?.status === "waiting_takeover",
      runEnded: Boolean(
        asker.runId && (!run || ["completed", "failed", "cancelled"].includes(run.status)),
      ),
    };
  }
  for (const block of blocks) {
    if (block.kind === "ask" && block.status === "answered") {
      const label = block.actions?.find((action) => action.id === block.answer)?.label;
      return { state: "answered", answer: label ?? block.answer ?? "" };
    }
    if (block.kind === "plan" && (!asker.refId || block.planId === asker.refId))
      return { state: "answered", answer: block.status };
    if (block.kind === "learned_skill" && (!asker.refId || block.proposalId === asker.refId))
      return { state: "answered", answer: block.status };
  }
  return { state: "answered", answer: "" };
}

/**
 * Mark an ask card retired, where the chat shows it. A card still pending is closed with the
 * reason as its answer; one the answer path just closed only gains the mark.
 */
export async function markAskCardRetired(
  deps: Pick<InboxDeps, "prisma" | "events">,
  input: { spaceId: string; threadId: string; messageId: string; reason: string },
): Promise<boolean> {
  const seq = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const message = await tx.message.findFirst({
      where: { id: input.messageId, threadId: input.threadId, thread: { spaceId: input.spaceId } },
      select: { id: true, blocks: true, botId: true },
    });
    if (!message?.botId) return undefined;
    const botId = message.botId;
    let touched = false;
    const changed = changeMessageBlocks(message, (block) => {
      if (block.kind !== "ask" || block.retired) return block;
      touched = true;
      return {
        ...block,
        status: "answered" as const,
        answer: input.reason,
        retired: true as const,
      };
    });
    if (!changed || !touched) return undefined;
    await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId,
      type: "thread.message.updated",
      allowCancelledRun: true,
      payload: { messageId: message.id, role: "bot", blocks: changed.blocks },
    });
    return event.seq;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (seq === undefined) return false;
  await deps.events.notify(input.threadId, seq).catch(() => undefined);
  return true;
}

/** What only the API can do for an asker: it needs the owner's session (a message as him). */
export interface InboxAnswerHooks {
  /** Send the owner's answer into the chat of a prose ask, marked as coming from the inbox. */
  prose?(asker: InboxAsker, text: string, item: InboxItemRow): Promise<void>;
  plan?(asker: InboxAsker, optionId: string, text: string | undefined): Promise<void>;
  /**
   * Integration 1129: an item of the attention kinds (brief, direction, work) is answered through
   * its own feature's procedure. Returns false when the answer could not be applied; "chat"
   * when his own words could not be mapped to an action and were given to the agent in its
   * chat instead (FORK.md 1.60: the card is then answered via the chat).
   */
  attention?(
    asker: InboxAsker,
    item: InboxItemRow,
    answer: { optionId?: string | undefined; text?: string | undefined },
  ): Promise<boolean | "chat">;
  skill?(asker: InboxAsker, optionId: string): Promise<void>;
}

/** The text put to an agent whose prose question the owner answered from the inbox. */
export function inboxProseAnswerText(question: string, answer: string): string {
  return `[Answer from "Waiting on you"] You asked: "${question.slice(0, 300)}"\nMy answer: ${answer}`;
}

/**
 * Give one answer to one asker through the path its card has. Returns whether it took: a card
 * answered meanwhile, or a kind this caller cannot answer, is false.
 */
async function answerAsker(
  deps: InboxDeps,
  item: InboxItemRow,
  asker: InboxAsker,
  answer: { optionId?: string | undefined; label?: string | undefined; text?: string | undefined },
  answeredByUserId: string,
  hooks: InboxAnswerHooks,
): Promise<boolean | "chat"> {
  const spoken = answer.label ?? answer.text ?? "";
  try {
    if (item.kind === "prose" || item.kind === "memory") {
      if (!hooks.prose) return false;
      await hooks.prose(asker, spoken, item);
      return true;
    }
    if (ATTENTION_INBOX_KINDS.has(item.kind)) {
      if (!hooks.attention) return false;
      return await hooks.attention(asker, item, { optionId: answer.optionId, text: answer.text });
    }
    if (item.kind === "plan") {
      if (!hooks.plan || !asker.refId) return false;
      await hooks.plan(asker, answer.optionId ?? "change", answer.text);
      return true;
    }
    if (item.kind === "skill") {
      if (!hooks.skill || !asker.refId || !answer.optionId) return false;
      await hooks.skill(asker, answer.optionId);
      return true;
    }
    if ((item.kind !== "ask" && item.kind !== "approval") || !asker.runId || !asker.messageId)
      return false;
    let value = answer.optionId ?? spoken;
    if (item.kind === "ask") {
      // Each asker's card has its own option ids; the label is what the answers share.
      const message = await deps.prisma.message.findFirst({
        where: { id: asker.messageId, thread: { spaceId: item.spaceId } },
        select: { id: true, blocks: true },
      });
      const actions = message
        ? storedMessageBlocks(message).flatMap((block) =>
            block.kind === "ask" && block.status !== "answered" ? (block.actions ?? []) : [],
          )
        : [];
      const wanted = spoken.trim().toLowerCase();
      value = actions.find((action) => action.label.trim().toLowerCase() === wanted)?.id ?? spoken;
    }
    if (!value) return false;
    const answered = await deps.events.answerRunInput({
      spaceId: item.spaceId,
      threadId: asker.threadId,
      runId: asker.runId,
      messageId: asker.messageId,
      answeredByUserId,
      answer: value,
    });
    if (!answered) return false;
    await wakeRun(deps.jobs, asker.runId);
    return true;
  } catch (error) {
    getLogger().error("inbox.answer_failed", error);
    return false;
  }
}

export interface AnswerInput {
  spaceId: string;
  /** Who answers: the owner, or for a default the item's own user. */
  userId: string;
  id: string;
  optionId?: string | undefined;
  text?: string | undefined;
  via: "web" | "app" | "voice" | "chat" | "default";
  hooks?: InboxAnswerHooks | undefined;
  /** An asker whose card already holds this answer (it was given in the chat). */
  answeredMessageId?: string | undefined;
}

/**
 * Fork (FORK.md 1.66, live 1130h D1): what he is told when his typed answer on a brief card could
 * not be read (the judge timed out or failed). The card stays open; nothing was changed.
 */
export const INBOX_UNREAD_ANSWER =
  "Your answer could not be read just now, so nothing was changed: tap one of the options, or type it again.";

/**
 * Fork (FORK.md 1.66, live 1130h D1): what a typed answer on a brief card that chose none of its
 * options does (the API's `attention` hook), as the decision log names it.
 */
function briefTextChoice(blockKind: string): string {
  return blockKind === "brief_directions"
    ? "None of them: his own reference"
    : blockKind === "brief_budget"
      ? "His words to the agent"
      : "Change the brief";
}

/** Fork (FORK.md 1.60): what he is told when an answer to an attention card was refused. */
export const INBOX_REFUSED_ANSWER =
  "Pick one of the options: this answer could not be applied to the card.";

export class InboxError extends Error {
  constructor(
    readonly code: "not_found" | "closed" | "chat_only" | "bad_option",
    message: string,
  ) {
    super(message);
  }
}

/**
 * One answer for every asker of an item. Closes the item (answered, or defaulted when a
 * deadline's default applied), writes the decision, and retires other open items the answer
 * settles too.
 */
export async function answerInboxItem(
  deps: InboxDeps,
  input: AnswerInput,
): Promise<{ item: InboxItemRow; decision: DecisionRow | undefined; reached: number }> {
  const store = createDecisionStore(deps.prisma);
  const now = deps.now?.() ?? new Date();
  const item = await store.getItem(input.spaceId, input.id);
  if (!item) throw new InboxError("not_found", "No such item.");
  if (item.state !== "open") throw new InboxError("closed", "This item is already closed.");
  if (item.kind === "chat")
    throw new InboxError("chat_only", "This one can only be answered in its chat.");
  // Fork (FORK.md 1.65): his typed words on a brief card are read by the platform. When they
  // clearly choose one of its options ("approve", "B", "stop") they are that option; anything
  // else goes on as before (a change of the brief, his own reference, his words to the chat).
  // Fork (FORK.md 1.66, live 1130h D1): a whole answer that is exactly one of the card's options
  // ("approve", "Skip", "B") is that option with no judge; when the judge fails on any other
  // answer the card stays open and he is asked again: a failed reading is never a change.
  const typed =
    item.kind === "brief" && !input.optionId && input.via !== "default"
      ? input.text?.trim() || undefined
      : undefined;
  const exactOption = typed ? exactBriefInboxOption(item, typed) : undefined;
  const read =
    typed && !exactOption && deps.briefWords
      ? await deps.briefWords(item, typed, { judgeOptions: deps.judge }).catch((error: unknown) => {
          getLogger().warn("inbox.brief_words_failed", { error: String(error).slice(0, 200) });
          return { unread: true as const, failure: "error" };
        })
      : undefined;
  if (read && "unread" in read) {
    itemLog(deps, "inbox.answer_unread", {
      "inbox.item_id": item.id,
      "inbox.block_kind": item.blockKind,
      "inbox.via": input.via,
      "brief.words_failure": read.failure ?? "",
    });
    throw new InboxError("bad_option", INBOX_UNREAD_ANSWER);
  }
  const words = exactOption ? { optionId: exactOption, quote: typed ?? "" } : read;
  const optionId = input.optionId ?? words?.optionId;
  const option = optionId ? item.options.find((candidate) => candidate.id === optionId) : undefined;
  if (input.optionId && !option && item.kind !== "prose")
    throw new InboxError("bad_option", "That is not one of the options.");
  const label = option?.label ?? input.text ?? input.optionId ?? "";
  // Fork (FORK.md 1.66, live 1130h D1 c): the decision log names what was applied. A typed
  // brief answer that chose no option was a change (or his reference / his words to the chat),
  // never his raw words shown as if they were the choice.
  const appliedChoice = typed && !option ? briefTextChoice(item.blockKind) : label;
  // A memory check is answered into the ledger, not into a chat (memory-check.ts).
  const memoryAnswers =
    item.kind === "memory"
      ? memoryCheckAnswers(item.askers.length, { optionId: option?.id, text: input.text })
      : undefined;
  if (memoryAnswers && !memoryAnswers.size)
    throw new InboxError("bad_option", 'Pick an option, or answer like "1 yes, 2 no".');
  // An item of the attention kinds acts on its own feature: without an action it stays open.
  if (ATTENTION_INBOX_KINDS.has(item.kind) && !input.optionId && !input.text?.trim())
    throw new InboxError("bad_option", "Pick one of the options.");
  // Claim the item first: a second answer racing this one finds it closed.
  const claimed = await store.updateItem(
    input.spaceId,
    item.id,
    {
      state: input.via === "default" ? "defaulted" : "answered",
      answer: label,
      answeredAt: now,
      answeredVia: input.via,
    },
    "open",
  );
  if (!claimed) throw new InboxError("closed", "This item is already closed.");
  let reached = 0;
  let viaChat = false;
  const askers: InboxAsker[] = [];
  for (const asker of item.askers) {
    if (asker.state !== "waiting") {
      askers.push(asker);
      continue;
    }
    const already = Boolean(input.answeredMessageId && asker.messageId === input.answeredMessageId);
    const took =
      already ||
      Boolean(memoryAnswers) ||
      (await answerAsker(
        deps,
        item,
        asker,
        { optionId: option?.id, label: option?.label, text: words ? undefined : input.text },
        input.userId,
        input.hooks ?? {},
      ));
    if (took === "chat") viaChat = true;
    if (took) reached += 1;
    askers.push({ ...asker, state: "answered" });
  }
  // The feature refused the answer (an unknown direction, a brief that moved on): the item is
  // his to answer again, not closed on nothing.
  if (ATTENTION_INBOX_KINDS.has(item.kind) && reached === 0 && input.via !== "chat") {
    await store.updateItem(input.spaceId, item.id, {
      state: "open",
      answer: null,
      answeredAt: null,
      answeredVia: null,
    });
    throw new InboxError("bad_option", INBOX_REFUSED_ANSWER);
  }
  if (memoryAnswers) await applyMemoryCheckAnswer(deps, item, memoryAnswers);
  const decision = await store.insertDecision({
    spaceId: item.spaceId,
    userId: item.userId,
    botId: item.askers[0]?.botId || undefined,
    threadId: item.askers[0]?.threadId || undefined,
    runId: item.askers[0]?.runId,
    messageId: item.askers[0]?.messageId,
    decidedBy: input.via === "default" ? "default_on_timeout" : "owner",
    class: item.class,
    rule: item.rule,
    source: "inbox",
    question: item.question,
    choice: appliedChoice,
    reason:
      input.via === "default"
        ? "No answer by the deadline; the recommended default applied."
        : words || typed
          ? `His words: "${input.text?.trim().slice(0, 300) ?? ""}"`
          : null,
    alternatives: item.options
      .map((candidate) => candidate.label)
      .filter((name) => name !== appliedChoice),
    reversible: input.via === "default",
    inboxItemId: item.id,
    workItemId: item.workItemId,
    embedding: await embedForInbox(deps, inboxCompareText(item)),
  });
  const closed =
    (await store.updateItem(input.spaceId, item.id, {
      askers,
      decisionId: decision.id,
      // Fork (FORK.md 1.60): his words went to the agent's chat as his message.
      ...(viaChat && input.via !== "default" ? { answeredVia: "chat" } : {}),
    })) ?? claimed;
  itemLog(deps, "inbox.answered", {
    "inbox.item_id": item.id,
    "inbox.kind": item.kind,
    "inbox.via": input.via,
    "inbox.askers": item.askers.length,
    "inbox.reached": reached,
  });
  await retireSettledByAnswer(deps, closed, label).catch((error) =>
    getLogger().error("inbox.settle_related", error),
  );
  return { item: closed, decision, reached };
}

/** After an answer: other open questions it settles too are retired (the judge decides). */
async function retireSettledByAnswer(deps: InboxDeps, answered: InboxItemRow, answer: string) {
  const config = deps.config ?? decisionsConfig();
  if (!config.inboxRetire || !config.inboxDedupe) return;
  if (answered.kind !== "ask" && answered.kind !== "prose") return;
  const store = createDecisionStore(deps.prisma);
  const vector = await embedForInbox(deps, inboxCompareText(answered));
  const candidates = (
    await store.nearestOpenItems(answered.spaceId, vector, {
      limit: 4,
      minSimilarity: config.inboxDedupeMinSimilarity,
      excludeId: answered.id,
    })
  ).filter((candidate) => candidate.kind === "ask" || candidate.kind === "prose");
  if (!candidates.length) return;
  const judged = await judgeSettledByAnswer(
    { question: answered.question, answer },
    candidates.map((candidate) => ({
      id: candidate.id,
      question: candidate.question,
      options: candidate.options.map((option) => option.label),
    })),
    { ...deps.judge, config },
  );
  if (typeof judged.answer === "string") return;
  for (const entry of judged.answer) {
    if (!entry.same || entry.confidence < config.inboxDedupeMinConfidence) continue;
    const item = candidates.find((candidate) => candidate.id === entry.id);
    if (item)
      await retireInboxItem(deps, {
        item,
        reason: `Settled by your answer "${answer.slice(0, 120)}" to a later question.`,
        basis: "settled_by_answer",
      });
  }
}

/**
 * Retire an item: it no longer needs the owner. Each waiting asker's card says so; a run still
 * waiting on a question is resumed with the reason, so it goes on instead of waiting for good.
 * An approval is never resumed by a retire (nothing may approve an action but the person): its
 * card is closed as not approved.
 */
export async function retireInboxItem(
  deps: InboxDeps,
  input: {
    item: InboxItemRow;
    reason: string;
    /** For the log: why it was retired (never the text). */
    basis:
      | "owner"
      | "run_ended"
      | "settled_by_answer"
      | "settled_in_reply"
      | "answered_elsewhere"
      // Fork (FORK.md 1.54): the re-check sweep.
      | "settled_later"
      | "answered_in_chat"
      | "decided_on_recheck"
      // Fork (FORK.md 1.61): a learned-skill proposal applied by Auto.
      | "auto_applied";
    userId?: string | undefined;
    /**
     * Fork (FORK.md 1.54): what a run still waiting on the question is answered with (default
     * "No longer needed: <reason>"): a decision made for him on a re-check is the answer itself.
     */
    runAnswer?: string | undefined;
  },
): Promise<InboxItemRow> {
  const { item, reason } = input;
  const store = createDecisionStore(deps.prisma);
  const claimed = await store.updateItem(
    item.spaceId,
    item.id,
    { state: "retired", retiredReason: reason.slice(0, 300) },
    "open",
  );
  if (!claimed) return (await store.getItem(item.spaceId, item.id)) ?? item;
  const askers: InboxAsker[] = [];
  for (const asker of item.askers) {
    if (
      asker.state === "waiting" &&
      asker.messageId &&
      (item.kind === "ask" || item.kind === "approval" || item.blockKind === "secret")
    ) {
      const state = await cardState(deps.prisma, item.spaceId, item, asker).catch(() => undefined);
      if (state?.state === "waiting") {
        if (state.runWaiting && asker.runId) {
          // A waiting run is told through its own answer path, then goes on.
          const resumed = await deps.events
            .answerRunInput({
              spaceId: item.spaceId,
              threadId: asker.threadId,
              runId: asker.runId,
              messageId: asker.messageId,
              answeredByUserId: input.userId ?? item.userId,
              ...(item.blockKind === "secret"
                ? { answer: "", dismiss: true }
                : item.kind === "approval"
                  ? { answer: "deny" }
                  : { answer: input.runAnswer ?? `No longer needed: ${reason}` }),
            })
            .catch(() => false);
          if (resumed) await wakeRun(deps.jobs, asker.runId);
        }
        await markAskCardRetired(deps, {
          spaceId: item.spaceId,
          threadId: asker.threadId,
          messageId: asker.messageId,
          reason,
        }).catch((error) => getLogger().error("inbox.card_retire_failed", error));
      }
    }
    askers.push(asker.state === "waiting" ? { ...asker, state: "retired" } : asker);
  }
  const retired = (await store.updateItem(item.spaceId, item.id, { askers })) ?? claimed;
  getLogger().info("inbox.retired", {
    "inbox.item_id": item.id,
    "inbox.kind": item.kind,
    "inbox.basis": input.basis,
    "inbox.askers": item.askers.length,
  });
  return retired;
}

/**
 * Fork (FORK.md 1.58, live 1129g D24): one agent's own part of an item is settled (its later
 * reply shows it no longer needs him). Only that agent's askers in that chat are retired (their
 * cards say so, a run of theirs still waiting is told); the item stays open for every other
 * asker still waiting. When nobody else waits, the whole item retires as before.
 */
export async function retireAskerPart(
  deps: InboxDeps,
  input: {
    item: InboxItemRow;
    botId: string;
    threadId: string;
    reason: string;
    basis: "settled_in_reply";
  },
): Promise<InboxItemRow> {
  const { item, reason } = input;
  const own = (asker: InboxAsker) =>
    asker.botId === input.botId && asker.threadId === input.threadId;
  const othersWait = item.askers.some((asker) => asker.state === "waiting" && !own(asker));
  if (!othersWait) return retireInboxItem(deps, { item, reason, basis: input.basis });
  const store = createDecisionStore(deps.prisma);
  const askers: InboxAsker[] = [];
  for (const asker of item.askers) {
    if (!own(asker) || asker.state !== "waiting") {
      askers.push(asker);
      continue;
    }
    if (asker.messageId && (item.kind === "ask" || item.blockKind === "secret")) {
      const state = await cardState(deps.prisma, item.spaceId, item, asker).catch(() => undefined);
      if (state?.state === "waiting") {
        if (state.runWaiting && asker.runId) {
          const resumed = await deps.events
            .answerRunInput({
              spaceId: item.spaceId,
              threadId: asker.threadId,
              runId: asker.runId,
              messageId: asker.messageId,
              answeredByUserId: item.userId,
              ...(item.blockKind === "secret"
                ? { answer: "", dismiss: true }
                : { answer: `No longer needed: ${reason}` }),
            })
            .catch(() => false);
          if (resumed) await wakeRun(deps.jobs, asker.runId);
        }
        await markAskCardRetired(deps, {
          spaceId: item.spaceId,
          threadId: asker.threadId,
          messageId: asker.messageId,
          reason,
        }).catch((error) => getLogger().error("inbox.card_retire_failed", error));
      }
    }
    askers.push({ ...asker, state: "retired" });
  }
  const after = (await store.updateItem(item.spaceId, item.id, { askers }, "open")) ?? item;
  getLogger().info("inbox.asker_retired", {
    "inbox.item_id": item.id,
    "inbox.kind": item.kind,
    "inbox.basis": input.basis,
    "inbox.askers": item.askers.length,
    "inbox.waiting": askers.filter((asker) => asker.state === "waiting").length,
  });
  return after;
}

/**
 * Fork (FORK.md 1.56): the `stateReason` his own Work-page actions write (service.ts `updateWork`,
 * by "owner"): how a later reader tells that HE ended the work, not one of its runs.
 */
export const OWNER_ENDED_WORK_REASONS: Readonly<Record<"done" | "dropped", string>> = {
  done: "confirmed by him",
  dropped: "dropped by him",
};

/** Whether a work row was ended by his own action (done / dropped on the Work page). */
export function workEndedByOwner(
  work: { state: string; stateReason: string | null } | null | undefined,
): "done" | "dropped" | undefined {
  if (!work) return undefined;
  if (work.state === "done_told" && work.stateReason === OWNER_ENDED_WORK_REASONS.done)
    return "done";
  if (work.state === "dropped" && work.stateReason === OWNER_ENDED_WORK_REASONS.dropped)
    return "dropped";
  return undefined;
}

/** What the card and a run still waiting on it are told when he ended the work himself. */
export function ownerEndedWorkTexts(ended: "done" | "dropped"): { reason: string; run: string } {
  return ended === "done"
    ? {
        reason: "No longer waiting: you marked this done.",
        run: "He marked this work done on his Work page, so this question is no longer needed. Do not go on with it; end with one short line.",
      }
    : {
        reason: "No longer waiting: you dropped this work.",
        run: "He dropped this work on his Work page, so this question is no longer needed. Do not go on with it; end with one short line.",
      };
}

/**
 * Fork (FORK.md 1.56, live 1129e D12): he ended a work item himself (done or dropped on the Work
 * page). The 1.54 trigger keeps the cards the work's own run asked (it cannot tell who ended the
 * work) and those whose run still waits; his action is the answer to all of them. Every open
 * card linked to the item (not a brief or a change of direction: their own feature) is retired
 * through `retireInboxItem`, so a run still waiting on its card is told and goes on. Returns how
 * many were retired.
 */
export async function retireCardsOfOwnerEndedWork(
  deps: InboxDeps,
  input: {
    spaceId: string;
    workItemId: string;
    ended: "done" | "dropped";
    userId?: string | undefined;
  },
): Promise<number> {
  const store = createDecisionStore(deps.prisma);
  const rows = await deps.prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "owner_inbox_items"
     WHERE "spaceId" = ${input.spaceId} AND "workItemId" = ${input.workItemId}
       AND "state" = 'open' AND "kind" NOT IN ('brief', 'direction')
     ORDER BY "createdAt" LIMIT 50`;
  const texts = ownerEndedWorkTexts(input.ended);
  let retired = 0;
  for (const row of rows) {
    const item = await store.getItem(input.spaceId, row.id);
    if (item?.state !== "open") continue;
    const after = await retireInboxItem(deps, {
      item,
      reason: texts.reason,
      basis: "owner",
      userId: input.userId,
      runAnswer: texts.run,
    });
    if (after.state === "retired") retired += 1;
  }
  return retired;
}

/**
 * Bring one open item in line with its cards: answered in the chat -> the item is answered and
 * the answer goes to the other askers; a card whose run ended -> that asker is retired (the card
 * says so); no asker left waiting -> the item closes.
 */
export async function refreshInboxItem(
  deps: InboxDeps,
  item: InboxItemRow,
  hooks: InboxAnswerHooks = {},
): Promise<InboxItemRow> {
  const config = deps.config ?? decisionsConfig();
  // The attention kinds have no card to follow: the attention read opens and closes them.
  if (item.state !== "open" || item.kind === "memory" || ATTENTION_INBOX_KINDS.has(item.kind))
    return item;
  const store = createDecisionStore(deps.prisma);
  let askers = item.askers;
  let changed = false;
  for (const asker of item.askers) {
    if (asker.state !== "waiting") continue;
    const state = await cardState(deps.prisma, item.spaceId, item, asker).catch(() => undefined);
    if (!state) continue;
    if (state.state === "answered") {
      // Answered on its card in the chat: that is the item's answer, for every other asker too.
      const option = item.options.find(
        (candidate) => candidate.label === state.answer || candidate.id === state.answer,
      );
      if (item.kind === "ask" && state.answer) {
        const done = await answerInboxItem(deps, {
          spaceId: item.spaceId,
          userId: item.userId,
          id: item.id,
          ...(option ? { optionId: option.id } : { text: state.answer }),
          via: "chat",
          hooks,
          answeredMessageId: asker.messageId,
        }).catch(() => undefined);
        if (done) return done.item;
      }
      askers = askers.map((entry) => (entry === asker ? { ...entry, state: "answered" } : entry));
      changed = true;
      continue;
    }
    const cardBound =
      item.kind === "ask" || item.kind === "approval" || item.blockKind === "secret";
    // Fork (FORK.md 1.54, live D11): a chat-only card (a takeover, a connection, a call) whose
    // run was cancelled, failed, ended or replaced no longer waits either. A plan or a learned
    // skill can be answered after its run and stays.
    const runBound = item.kind === "chat" && state.state === "waiting" && state.runEnded === true;
    if (state.state === "gone" || (cardBound && !state.runWaiting) || runBound) {
      // The run that asked is over (stopped, replaced, finished, failed): nothing waits on this card.
      if (!config.inboxRetire) continue;
      if (state.state === "waiting" && asker.messageId)
        await markAskCardRetired(deps, {
          spaceId: item.spaceId,
          threadId: asker.threadId,
          messageId: asker.messageId,
          reason: "No longer needed: the task that asked this has ended.",
        }).catch((error) => getLogger().error("inbox.card_retire_failed", error));
      askers = askers.map((entry) => (entry === asker ? { ...entry, state: "retired" } : entry));
      changed = true;
    }
  }
  if (!changed) return item;
  const waiting = askers.some((asker) => asker.state === "waiting");
  if (waiting) return (await store.updateItem(item.spaceId, item.id, { askers }, "open")) ?? item;
  const answered = askers.some((asker) => asker.state === "answered");
  const closed = await store.updateItem(
    item.spaceId,
    item.id,
    answered
      ? { askers, state: "answered", answeredAt: deps.now?.() ?? new Date(), answeredVia: "chat" }
      : {
          askers,
          state: "retired",
          retiredReason: "The task that asked this has ended.",
        },
    "open",
  );
  if (closed)
    itemLog(deps, answered ? "inbox.answered" : "inbox.retired", {
      "inbox.item_id": item.id,
      "inbox.kind": item.kind,
      ...(answered ? { "inbox.via": "chat" } : { "inbox.basis": "run_ended" }),
      "inbox.askers": item.askers.length,
    });
  return closed ?? item;
}

const SCAN_PAGE = 200;
const SCAN_MAX_PAGES = 10;

/**
 * Find cards the inbox does not know yet: bot messages written since the Space was last scanned
 * (the first scan looks back `OWNER_INBOX_BACKFILL_DAYS`). Each message is read once; a card's
 * later state is followed through its item.
 */
export async function scanSpaceForCards(
  deps: InboxDeps,
  space: { spaceId: string; userId: string },
): Promise<number> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox) return 0;
  const store = createDecisionStore(deps.prisma);
  const now = deps.now?.() ?? new Date();
  const state = await store.state(space.spaceId);
  let since =
    state.scannedThrough ?? new Date(now.getTime() - config.inboxBackfillDays * 86_400_000);
  let found = 0;
  for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
    const rows = await deps.prisma.message.findMany({
      where: { role: "bot", createdAt: { gt: since }, thread: { spaceId: space.spaceId } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: SCAN_PAGE,
      select: { id: true, blocks: true, botId: true, threadId: true, runId: true, createdAt: true },
    });
    for (const row of rows) {
      since = row.createdAt;
      if (!row.botId) continue;
      for (const card of waitingCardsOf(row)) {
        const tracked = await trackInboxCard(deps, {
          spaceId: space.spaceId,
          userId: space.userId,
          botId: row.botId,
          threadId: row.threadId,
          runId: row.runId,
          messageId: row.id,
          card,
          askedAt: row.createdAt,
        }).catch((error) => {
          getLogger().error("inbox.track_failed", error);
          return undefined;
        });
        if (tracked?.outcome === "created" || tracked?.outcome === "merged") found += 1;
      }
    }
    if (rows.length < SCAN_PAGE) break;
  }
  await store.setState(space.spaceId, { scannedThrough: since });
  return found;
}

/** Scan for new cards, then bring every open item in line with its cards. */
export async function reconcileSpaceInbox(
  deps: InboxDeps,
  space: { spaceId: string; userId: string },
  hooks: InboxAnswerHooks = {},
): Promise<InboxItemRow[]> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox) return [];
  const store = createDecisionStore(deps.prisma);
  // Integration 1129: a Space's FIRST scan is a backfill (every waiting card of the last
  // OWNER_INBOX_BACKFILL_DAYS, most of them of runs long ended, which are retired below). It is
  // quiet: nothing is pushed and no chat line is written per item (as always), no line is logged
  // per item, nothing is put into the digest, and no model is asked whether two old cards ask the
  // same. One summary line says what it did.
  const backfill = !(await store.state(space.spaceId).catch(() => undefined))?.scannedThrough;
  const pass: InboxDeps = backfill
    ? { ...deps, quiet: true, config: { ...config, inboxDedupe: false } }
    : deps;
  const found =
    (await scanSpaceForCards(pass, space).catch((error) => {
      getLogger().error("inbox.scan_failed", error);
      return 0;
    })) ?? 0;
  const open = await store.listItems(space.spaceId, { state: "open", limit: 200 });
  const items: InboxItemRow[] = [];
  for (const item of open) {
    items.push(
      await refreshInboxItem(pass, item, hooks).catch((error) => {
        getLogger().error("inbox.refresh_failed", error);
        return item;
      }),
    );
  }
  if (backfill)
    getLogger().info("inbox.backfill", {
      "space.id": space.spaceId,
      "inbox.days": config.inboxBackfillDays,
      "inbox.found": found,
      "inbox.retired": items.filter((item) => item.state === "retired").length,
      "inbox.answered": items.filter((item) => item.state === "answered").length,
      "inbox.open": items.filter((item) => item.state === "open").length,
    });
  return items.filter((item) => item.state === "open");
}

/**
 * Proposals past their deadline: the recommended default applies, as the answer to every asker.
 * Only an item that is a proposal (never must_ask), of a kind the platform can answer by itself
 * (a question card or a prose ask), with a default to apply. `prose` is how a default reaches
 * the agent that asked in prose (a continuation the platform starts).
 */
export async function applyDueDefaults(
  deps: InboxDeps,
  hooks: InboxAnswerHooks = {},
): Promise<number> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox || !config.policy) return 0;
  const store: DecisionStore = createDecisionStore(deps.prisma);
  const now = deps.now?.() ?? new Date();
  let applied = 0;
  for (const item of await store.dueProposals(now)) {
    const kind: InboxKind = item.kind;
    if (
      item.rule !== "propose_default" ||
      !item.recommended ||
      (kind !== "ask" && kind !== "prose")
    ) {
      // Not something a timeout may decide: it simply keeps waiting, without a deadline.
      await store.updateItem(item.spaceId, item.id, { deadlineAt: null }, "open");
      continue;
    }
    const fresh = await refreshInboxItem(deps, item, hooks);
    if (fresh.state !== "open") continue;
    const option: InboxOption | undefined = fresh.options.find(
      (candidate) => candidate.id === fresh.recommended,
    );
    const done = await answerInboxItem(deps, {
      spaceId: fresh.spaceId,
      userId: fresh.userId,
      id: fresh.id,
      ...(option ? { optionId: option.id } : { text: fresh.recommended ?? "" }),
      via: "default",
      hooks,
    }).catch((error) => {
      getLogger().error("inbox.default_failed", error);
      return undefined;
    });
    if (done) {
      applied += 1;
      await store.addDigestEntry({
        spaceId: fresh.spaceId,
        userId: fresh.userId,
        kind: "defaulted",
        botId: fresh.askers[0]?.botId,
        threadId: fresh.askers[0]?.threadId,
        title: "defaulted",
      });
    }
  }
  return applied;
}

export { inboxItemPushesNow };
