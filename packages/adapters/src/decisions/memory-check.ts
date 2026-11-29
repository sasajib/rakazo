/**
 * Fork (FORK.md 1.46, D4): the memory check without the noise. A fact the ledger is unsure of, or
 * two facts that contradict, used to be a line in whatever chat the run was in (69 lines, about
 * 4 answered). In `MEMORY_CHECK_MODE=inbox` the writer only marks the question as wanting an
 * answer; once a day this pass puts what gathered into ONE item of the owner's inbox (at most
 * MAX_CARD_QUESTIONS, the rest waits for the next day). He answers all with a tap, or some with
 * the card's own words ("1 yes, 2 no"); the answer is applied by the ledger's own rule
 * (writer.ts settleQuestion). Nothing is asked while an earlier batch is still open.
 */
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Answer, Question } from "../memory-ledger/card.js";
import {
  MAX_CARD_QUESTIONS,
  orderQuestions,
  parseAnswers,
  renderCard,
} from "../memory-ledger/card.js";
import { createSqlLedgerStore } from "../memory-ledger/store.js";
import type { Fact, FactLink } from "../memory-ledger/types.js";
import { INBOX_CARD_PREFIX, settleQuestion } from "../memory-ledger/writer.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import type { InboxItemRow } from "./store.js";
import { createDecisionStore } from "./store.js";

export const MEMORY_ALL_YES = "all-yes";
export const MEMORY_ALL_NO = "all-no";
const LINK_REF = "link:";

type Sql = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

/**
 * Open one inbox item for the questions gathered since the last batch. `today` is the owner's
 * local day (one batch per day). Returns the item, or undefined when there was nothing to ask,
 * today's batch exists, or an earlier one is still open.
 */
export async function openMemoryCheckBatch(
  deps: { prisma: PrismaClient; config?: DecisionsConfig | undefined; now?: () => Date },
  space: { spaceId: string; userId: string },
  today: string,
): Promise<InboxItemRow | undefined> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox || config.memoryCheckMode !== "inbox") return undefined;
  const store = createDecisionStore(deps.prisma);
  if ((await store.state(space.spaceId)).lastMemoryBatchDay === today) return undefined;
  const sql: Sql = deps.prisma;
  const open = await sql.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "owner_inbox_items" WHERE "spaceId" = $1 AND "kind" = 'memory' AND "state" = 'open' LIMIT 1`,
    space.spaceId,
  );
  if (open.length) return undefined;
  const ledger = createSqlLedgerStore(deps.prisma);
  const facts = await sql.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "memory_facts" WHERE "spaceId" = $1 AND "status" = 'tentative' AND "validTo" IS NULL
       AND "askedAt" IS NOT NULL AND "askedMessageId" IS NULL ORDER BY "askedAt" LIMIT $2`,
    space.spaceId,
    MAX_CARD_QUESTIONS,
  );
  const links = await sql.$queryRawUnsafe<FactLink[]>(
    `SELECT * FROM "memory_fact_links" WHERE "spaceId" = $1 AND "kind" = 'contradicts' AND "resolvedAt" IS NULL
       AND "askedAt" IS NOT NULL AND "askedMessageId" IS NULL ORDER BY "askedAt" LIMIT $2`,
    space.spaceId,
    MAX_CARD_QUESTIONS,
  );
  const loaded = await ledger.getFacts(space.spaceId, [
    ...facts.map((fact) => fact.id),
    ...links.flatMap((link) => [link.fromId, link.toId]),
  ]);
  const byId = new Map(loaded.map((fact) => [fact.id, fact]));
  const questions = orderQuestions<Question>([
    ...links.flatMap((link) => {
      const newer = byId.get(link.fromId);
      const older = byId.get(link.toId);
      return newer && older ? [{ kind: "conflict" as const, link, older, newer }] : [];
    }),
    ...facts.flatMap((row) => {
      const fact = byId.get(row.id);
      return fact ? [{ kind: "unsure" as const, fact }] : [];
    }),
  ]).slice(0, MAX_CARD_QUESTIONS);
  await store.setState(space.spaceId, { lastMemoryBatchDay: today });
  if (!questions.length) return undefined;

  const now = deps.now?.() ?? new Date();
  const source = (question: Question): Fact =>
    question.kind === "conflict" ? question.newer : question.fact;
  const item = await store.insertItem({
    spaceId: space.spaceId,
    userId: space.userId,
    kind: "memory",
    blockKind: "memory",
    title:
      questions.length === 1 ? "Memory check: 1 note" : `Memory check: ${questions.length} notes`,
    question:
      questions.length === 1
        ? "Is this note about you right?"
        : `Are these ${questions.length} notes about you right?`,
    detail: renderCard(questions),
    options: [
      { id: MEMORY_ALL_YES, label: questions.length === 1 ? "Yes" : "All correct" },
      { id: MEMORY_ALL_NO, label: questions.length === 1 ? "No" : "None are right" },
    ],
    rule: "must_ask",
    costOfDelay: "low",
    blocked: "Nothing waits on this.",
    // One asker per question, in the card's order: the answer's numbers follow it.
    askers: questions.map((question) => ({
      botId: source(question).writtenByBotId ?? "",
      threadId: source(question).sourceThreadId ?? "",
      refId: question.kind === "conflict" ? `${LINK_REF}${question.link.id}` : question.fact.id,
      state: "waiting" as const,
      askedAt: now.toISOString(),
    })),
  });
  const asked = { askedMessageId: `${INBOX_CARD_PREFIX}${item.id}` };
  for (const question of questions) {
    if (question.kind === "conflict")
      await ledger.updateLink(space.spaceId, question.link.id, asked);
    else await ledger.updateFact(space.spaceId, question.fact.id, asked);
  }
  getLogger().info("memory.check_batched", {
    "space.id": space.spaceId,
    "inbox.item_id": item.id,
    "memory.questions": questions.length,
  });
  return item;
}

/** The answers in what the owner tapped or typed; empty when it answers nothing. */
export function memoryCheckAnswers(
  count: number,
  input: { optionId?: string | undefined; text?: string | undefined },
): Map<number, Answer> {
  if (input.optionId === MEMORY_ALL_YES) return parseAnswers("all yes", count);
  if (input.optionId === MEMORY_ALL_NO) return parseAnswers("all no", count);
  return parseAnswers(input.text ?? "", count);
}

/**
 * Apply the owner's answer to a memory-check item. Questions he did not answer go back to
 * waiting, so a later batch asks them again. Returns how many were settled.
 */
export async function applyMemoryCheckAnswer(
  deps: { prisma: PrismaClient; now?: () => Date },
  item: InboxItemRow,
  answers: ReadonlyMap<number, Answer>,
): Promise<number> {
  const ledger = createSqlLedgerStore(deps.prisma);
  const sql: Sql = deps.prisma;
  const now = deps.now?.() ?? new Date();
  let settled = 0;
  for (const [index, asker] of item.askers.entries()) {
    const ref = asker.refId;
    if (!ref) continue;
    const answer = answers.get(index + 1);
    if (!ref.startsWith(LINK_REF)) {
      const [fact] = await ledger.getFacts(item.spaceId, [ref]);
      if (fact?.status !== "tentative") continue;
      if (!answer) {
        await ledger.updateFact(item.spaceId, ref, { askedMessageId: null });
        continue;
      }
      await settleQuestion(ledger, item.spaceId, { kind: "unsure", fact }, answer, now);
      settled += 1;
      continue;
    }
    const id = ref.slice(LINK_REF.length);
    const [link] = await sql.$queryRawUnsafe<FactLink[]>(
      `SELECT * FROM "memory_fact_links" WHERE "spaceId" = $1 AND "id" = $2 AND "resolvedAt" IS NULL`,
      item.spaceId,
      id,
    );
    if (!link) continue;
    if (!answer) {
      await ledger.updateLink(item.spaceId, id, { askedMessageId: null });
      continue;
    }
    const pair = await ledger.getFacts(item.spaceId, [link.fromId, link.toId]);
    const newer = pair.find((fact) => fact.id === link.fromId);
    const older = pair.find((fact) => fact.id === link.toId);
    if (!newer || !older) continue;
    await settleQuestion(
      ledger,
      item.spaceId,
      { kind: "conflict", link, older, newer },
      answer,
      now,
    );
    settled += 1;
  }
  getLogger().info("memory.check_answered", {
    "inbox.item_id": item.id,
    "memory.questions": item.askers.length,
    "memory.settled": settled,
  });
  return settled;
}
