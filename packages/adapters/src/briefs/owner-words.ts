/**
 * Fork (FORK.md 1.65): the owner settles a brief card with his OWN words (a chat message, a
 * spoken call turn, or a typed answer in Waiting on you). The PLATFORM reads them, never the
 * agent: one bounded judge (decisions/judge.ts `judgeBriefWords`, p1) maps his words to one of the
 * open card's actions only when they clearly choose it (`decideBriefWords`, @rakazo/core). The
 * card's own procedure then runs, as for his tap, and a decision row records his quoted words.
 * An agent's tool call still settles nothing (1.64 D5, `OWNER_ONLY_BRIEF_ERROR`). Never throws.
 */
import type {
  BriefWordsAnswer,
  BriefWordsCard,
  BriefWordsChosen,
  BriefWordsDecision,
  BriefWordsFailure,
} from "@rakazo/core";
import {
  briefInboxCard,
  briefInboxOptionOf,
  decideBriefWords,
  exactBriefWords,
  stripDirectionMarker,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { DecisionJudgeOptions } from "../decisions/judge.js";
import { judgeBriefWords } from "../decisions/judge.js";
import { createDecisionStore } from "../decisions/store.js";
import type { BriefDeps, BriefRun } from "./briefs.js";
import {
  applyBriefDecision,
  awaitsPick,
  decideBriefBudget,
  pickBriefDirection,
  resetBriefHoldCache,
} from "./briefs.js";
import type { BriefConfig } from "./config.js";
import { briefConfig } from "./config.js";
import type { BriefRow, BriefStore } from "./store.js";

export type BriefWordsJudge = (input: {
  message: string;
  cards: readonly BriefWordsCard[];
  agentLast?: string | undefined;
}) => Promise<{ answer: BriefWordsAnswer | BriefWordsFailure; ms: number }>;

/** One open card in a chat, with the brief it belongs to. */
export interface OpenBriefCard extends BriefWordsCard {
  row: BriefRow;
}

/**
 * The owner's own words, not the platform's: a message he typed or spoke himself. Messages the
 * platform sends in his name carry a prefixed nonce (`brief:`, `plan:`, `pivot:`, `inbox:` -
 * the Waiting-on-you answer, read there already - `decision-reverse:` ...); his composer and his
 * app use a bare id (a UUID, `<uuid>:<n>` for an app attachment), a call turn `call:`.
 */
export function isOwnWordsNonce(nonce: string | null | undefined): boolean {
  if (!nonce) return true;
  if (nonce.startsWith("call:")) return true;
  if (!nonce.includes(":")) return true;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d+$/i.test(nonce);
}

/** The brief cards of a chat that wait for him and were posted before his message. */
export async function openBriefCards(
  deps: Pick<BriefDeps, "prisma">,
  rows: readonly BriefRow[],
  before: Date,
  userId: string,
): Promise<OpenBriefCard[]> {
  const cards: OpenBriefCard[] = [];
  const postedAt = async (messageId: string | null) =>
    messageId
      ? (
          await deps.prisma.message.findFirst({
            where: { id: messageId },
            select: { createdAt: true },
          })
        )?.createdAt
      : undefined;
  for (const row of rows) {
    if (row.userId !== userId) continue;
    const key = `C${cards.length + 1}`;
    if (row.state === "draft" && !row.skipped && row.messageId) {
      const at = await postedAt(row.messageId);
      if (at && at <= before) cards.push({ key, on: "approval", title: row.title, row });
    } else if (awaitsPick(row) && row.directions.length) {
      const at = await postedAt(row.directionsMessageId);
      if (at && at <= before)
        cards.push({
          key,
          on: "pick",
          title: row.title,
          directions: row.directions.map((d) => ({
            letter: d.letter,
            title: stripDirectionMarker(d.title, d.letter),
          })),
          recommended: row.recommendedDirection,
          row,
        });
    } else if (row.budgetAskedAt && !row.budgetStoppedAt && row.budgetAskedAt <= before) {
      cards.push({ key, on: "budget", title: row.title, row });
    }
  }
  return cards.slice(0, 6);
}

/**
 * Reads his words against the cards: a decision, never a throw (a failure is no action).
 * Fork (FORK.md 1.66, live 1130h D1): a whole message that is exactly one of the cards' own
 * answers ("approve", "skip", "stop", "B") is settled without the judge (`basis exact`); a judge
 * that fails is `basis judge_failed` with `failure` set ("off" = no judge configured).
 */
export async function readBriefWords(
  input: { message: string; cards: readonly BriefWordsCard[]; agentLast?: string | undefined },
  options: { judge?: BriefWordsJudge | undefined; judgeOptions?: DecisionJudgeOptions } = {},
): Promise<BriefWordsDecision & { ms: number; failure?: BriefWordsFailure | undefined }> {
  if (!input.cards.length || !input.message.trim())
    return { action: "none", basis: "judge_none", ms: 0 };
  const exact = exactBriefWords(input.message, input.cards);
  if (exact) {
    getLogger().info("brief.words_read", {
      "brief.words_action": exact.action,
      "brief.words_basis": exact.basis,
      "brief.cards": input.cards.length,
      "judge.ms": 0,
    });
    return { ...exact, ms: 0 };
  }
  try {
    const judged = await (options.judge ?? ((i) => judgeBriefWords(i, options.judgeOptions)))(
      input,
    );
    const decision = decideBriefWords({
      judged: judged.answer,
      cards: input.cards,
      message: input.message,
    });
    const failure = typeof judged.answer === "string" ? judged.answer : undefined;
    getLogger().info("brief.words_read", {
      "brief.words_action": decision.action,
      "brief.words_basis": decision.basis,
      "brief.cards": input.cards.length,
      "judge.ms": judged.ms,
      ...(failure ? { "brief.words_failure": failure } : {}),
    });
    return { ...decision, ms: judged.ms, ...(failure ? { failure } : {}) };
  } catch (error) {
    getLogger().warn("brief.words_failed", { error: String(error).slice(0, 200) });
    return { action: "none", basis: "judge_failed", ms: 0, failure: "error" };
  }
}

/** The card's question and the label of his choice, as the decision log shows them. */
export function briefWordsChoice(
  card: Pick<OpenBriefCard, "on" | "title" | "row">,
  action: BriefWordsChosen,
  letter?: string,
  reference?: string,
): { question: string; choice: string; alternatives: string[] } {
  if (card.on === "approval")
    return {
      question: `Approve the brief "${card.title}"?`,
      choice: action === "skip" ? "Skip the brief, just build" : "Approve",
      alternatives: [action === "skip" ? "Approve" : "Skip the brief, just build"],
    };
  if (card.on === "budget")
    return {
      question: `The budget of "${card.title}" is spent. Continue or stop?`,
      choice: action === "stop" ? "Stop here" : "Continue",
      alternatives: [action === "stop" ? "Continue" : "Stop here"],
    };
  const shown = (d: { letter: string; title: string }) =>
    `${d.letter}: ${stripDirectionMarker(d.title, d.letter)}`;
  const labels = card.row.directions.map(shown);
  const picked = card.row.directions.find((d) => d.letter === letter);
  const choice = picked
    ? shown(picked)
    : `None of them; his reference: ${(reference ?? "").slice(0, 200)}`;
  return {
    question: `Pick a direction for "${card.title}".`,
    choice,
    alternatives: labels.filter((label) => label !== choice),
  };
}

/**
 * Fork (FORK.md 1.66, live 1130h D1): his words may answer a waiting card, but the judge that
 * reads them failed (timeout, error, unreadable): nothing was settled and nothing may be read as
 * a change; the agent asks him to tap the card or say it again.
 */
export interface BriefWordsUnread {
  unread: true;
  failure: BriefWordsFailure;
}

/** The prompt line for {@link BriefWordsUnread}. */
export const BRIEF_WORDS_UNREAD_NOTE =
  "The platform could not read his last message against the brief card that waits for him (its reader did not answer in time): nothing on that card was approved, skipped, picked, changed or stopped. Do not take his words as a change of the brief and do not rewrite or re-post it. In one line, tell him his answer could not be read just now and ask him to tap it on the card or say it again.";

export interface BriefWordsSettled {
  briefId: string;
  title: string;
  action: BriefWordsChosen;
  quote: string;
  /** What the run is told (it carries his message on). */
  note: string;
  decisionId?: string | undefined;
}

/**
 * Fork (FORK.md 1.65): before the run his message started, the platform reads his own words
 * against the brief cards that wait for him in this chat. When they clearly choose an action, it
 * is applied as his tap would be (no second message in his name: his own message is the one this
 * run carries), the run is bound to the brief, and a decision row records his quoted words.
 * Undefined = nothing settled; his message is a normal message.
 */
export async function settleBriefByOwnerWords(
  deps: BriefDeps,
  store: BriefStore,
  run: BriefRun,
  input: {
    text: string;
    source: { id: string; createdAt: Date; clientNonce: string | null };
    via: "text" | "voice";
    live: readonly BriefRow[];
    agentLast?: string | undefined;
    config?: BriefConfig | undefined;
    judge?: BriefWordsJudge | undefined;
    judgeOptions?: DecisionJudgeOptions | undefined;
  },
): Promise<BriefWordsSettled | BriefWordsUnread | undefined> {
  try {
    if (!isOwnWordsNonce(input.source.clientNonce)) return undefined;
    const cards = await openBriefCards(deps, input.live, input.source.createdAt, run.userId);
    if (!cards.length) return undefined;
    const read = await readBriefWords(
      { message: input.text, cards, agentLast: input.agentLast },
      { judge: input.judge, judgeOptions: input.judgeOptions },
    );
    // Fork (FORK.md 1.66, live 1130h D1): a judge that failed read nothing; "off" (no judge
    // configured) leaves his words a normal message, as before 1.65.
    if (read.basis === "judge_failed" && read.failure && read.failure !== "off") {
      getLogger().info("brief.words_unread", {
        "run.id": run.id,
        "brief.words_failure": read.failure,
        "brief.cards": cards.length,
      });
      return { unread: true, failure: read.failure };
    }
    if (read.action === "none" || !read.card || !read.quote) return undefined;
    const card = cards.find((candidate) => candidate.key === read.card?.key);
    if (!card) return undefined;
    const config = input.config ?? briefConfig();
    const fresh = (await store.get(card.row.id)) ?? card.row;
    const action = read.action;
    let changed = false;
    let note = "";
    let reference: string | undefined;
    if (action === "approve" || action === "skip") {
      const done = await applyBriefDecision(deps, fresh, action, input.via, undefined, { config });
      changed = done.changed;
      note =
        action === "approve"
          ? `The platform read his message as approving brief ${fresh.id} "${fresh.title}" (his words: "${read.quote}"): it is locked by him, as if he had tapped Approve. Do not ask him to approve it again.`
          : `The platform read his message as "skip the brief, just build" for "${fresh.title}" (his words: "${read.quote}"). Any stop or check-in he asked for in his request still stands.`;
    } else if (action === "pick" || action === "own_reference") {
      const direction =
        action === "pick" ? fresh.directions.find((d) => d.letter === read.direction) : undefined;
      if (action === "pick" && !direction) return undefined;
      reference = action === "own_reference" ? input.text.trim().slice(0, 4_000) : undefined;
      const done = await pickBriefDirection(
        deps,
        fresh,
        direction ? { directionId: direction.id } : { reference },
      );
      changed = done.changed;
      note = `The platform read his message as his pick (his words: "${read.quote}"). ${done.message}`;
    } else {
      const done = await decideBriefBudget(deps, fresh, action, config);
      changed = done.changed;
      resetBriefHoldCache();
      note = `The platform read his message as his answer on the budget card (his words: "${read.quote}"). ${done.message}`;
    }
    if (!changed) return undefined;
    await store.addRun(fresh.id, run.id);
    const shown = briefWordsChoice(card, action, read.direction, reference);
    const decision = await createDecisionStore(deps.prisma)
      .insertDecision({
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        threadId: run.threadId,
        runId: run.id,
        messageId: input.source.id,
        decidedBy: "owner",
        source: "brief_words",
        question: shown.question,
        choice: shown.choice,
        reason: `His words (${input.via === "voice" ? "on a call" : "in the chat"}): "${read.quote.slice(0, 300)}"`,
        alternatives: shown.alternatives,
        reversible: false,
        workItemId: fresh.workItemId,
      })
      .catch((error: unknown) => {
        getLogger().warn("brief.words_decision_failed", { error: String(error).slice(0, 200) });
        return undefined;
      });
    getLogger().info("brief.words_settled", {
      "run.id": run.id,
      "brief.id": fresh.id,
      "brief.words_action": action,
      "brief.via": input.via,
      "decision.id": decision?.id,
    });
    return {
      briefId: fresh.id,
      title: fresh.title,
      action,
      quote: read.quote,
      note,
      ...(decision ? { decisionId: decision.id } : {}),
    };
  } catch (error) {
    getLogger().warn("brief.words_settle_failed", { error: String(error).slice(0, 200) });
    return undefined;
  }
}

/**
 * Fork (FORK.md 1.65): his typed answer on a brief card in Waiting on you. Returns the card's
 * option his words clearly choose, or undefined: then the answer goes on as before (a change of
 * the brief, his own reference for directions, his words to the agent's chat for a budget card).
 * Fork (FORK.md 1.66, live 1130h D1): an exact answer ("approve", "B") needs no judge; a judge
 * that failed is `{ unread }`, never undefined (undefined would make "approve" a change).
 */
export async function briefWordsInboxOption(
  item: {
    blockKind: string;
    title: string;
    options: ReadonlyArray<{ id: string; label: string }>;
  },
  text: string,
  options: { judge?: BriefWordsJudge | undefined; judgeOptions?: DecisionJudgeOptions } = {},
): Promise<{ optionId: string; quote: string } | BriefWordsUnread | undefined> {
  const shape = briefInboxCard(item);
  if (!shape || !text.trim()) return undefined;
  const read = await readBriefWords({ message: text, cards: [shape.card] }, options);
  if (read.basis === "judge_failed" && read.failure && read.failure !== "off")
    return { unread: true, failure: read.failure };
  if (read.action === "none" || !read.quote) return undefined;
  const optionId = briefInboxOptionOf(item, shape.directions, read);
  return optionId ? { optionId, quote: read.quote } : undefined;
}
