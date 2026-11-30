/**
 * Fork (FORK.md 1.46): one pending decision, from the question to what happens with it.
 *
 * `decidePending` loads the Space's policy, fetches what may already cover the question (the
 * standing decisions closest in meaning, and earlier decisions on similar questions with their
 * reversals: by retrieval, only now, never as a block in every prompt), asks the judge and
 * resolves the rule. When the rule is one of the two "decide" rules, the decision is written to
 * the log and the caller answers the agent in the owner's place; otherwise the caller asks the
 * owner as it always did, and the verdict rides along to the inbox item.
 */
import type { PendingDecision, ResolvedDecision, WorkBriefContext } from "@rakazo/core";
import { decidedForOwnerText, resolveDecision } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { nearestEntries } from "../memory/standing-embeddings.js";
import type { StandingEntry } from "../memory/standing-orders.js";
import { parseStandingOrders } from "../memory/standing-orders.js";
import { cosine } from "../skill-autoload/match.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import { embedForInbox } from "./inbox.js";
import type { DecisionJudgeOptions } from "./judge.js";
import { judgePendingDecision } from "./judge.js";
import type { DecisionRow } from "./store.js";
import { createDecisionStore } from "./store.js";

/** Keys of standing decisions a reversal wrote: always offered to the judge, newest first. */
export const DECISION_RIGHTS_KEY_PREFIX = "decided-";
const STANDING_MIN_SIMILARITY = 0.5;

export interface DecideDeps {
  prisma: PrismaClient;
  /** The Space's STANDING.md, or "" when it cannot be read. */
  readStanding?: (() => Promise<string>) | undefined;
  /**
   * Fork (FORK.md 1.63): one agent's OWN STANDING.md (1.62 "Yours only"), or "". Read for the
   * asking agent only, so his rules for one agent never reach another agent's decisions.
   */
  readAgentStanding?: ((botId: string) => Promise<string>) | undefined;
  embedder?: Parameters<typeof embedForInbox>[0]["embedder"];
  judge?: DecisionJudgeOptions | undefined;
  config?: DecisionsConfig | undefined;
  now?: (() => Date) | undefined;
  /**
   * Integration 1129: what the brief gate knows about the work the question belongs to (its
   * verdict, the locked brief). Read beside the precedents; a failure is "nothing known".
   */
  workBrief?: (() => Promise<WorkBriefContext | undefined>) | undefined;
}

export interface DecideInput {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  runId: string;
  messageId?: string | null | undefined;
  pending: Omit<PendingDecision, "standing" | "earlier" | "workBrief">;
  /** The platform's own classes already say this is the owner's (see resolveDecision). */
  structuralOwnerOnly?: boolean | undefined;
  workItemId?: string | null | undefined;
}

export type DecideOutcome =
  | { action: "off" }
  | { action: "ask"; verdict: ResolvedDecision }
  | { action: "decided"; verdict: ResolvedDecision; decision: DecisionRow; text: string };

/** Fork (FORK.md 1.63): how many of the agent's own rules the judge is shown at most. */
export const OWN_STANDING_LIMIT = 4;
/** Own rules embedded to rank them when there are more than the limit (newest first). */
const OWN_STANDING_RANKED = 12;

/**
 * Fork (FORK.md 1.63): the asking agent's own rules for this question. An agent's own list is
 * short, so all of it is offered; only a longer one is narrowed, by meaning (the question's
 * vector against each rule's), else to the newest. Nothing is read without a bot id.
 */
async function ownStandingFor(
  deps: DecideDeps,
  botId: string | undefined,
  vector: number[] | undefined,
): Promise<StandingEntry[]> {
  if (!botId || !deps.readAgentStanding) return [];
  const entries = parseStandingOrders(await deps.readAgentStanding(botId).catch(() => ""));
  if (entries.length <= OWN_STANDING_LIMIT) return entries;
  const newest = entries.slice(-OWN_STANDING_RANKED).reverse();
  if (!vector) return newest.slice(0, OWN_STANDING_LIMIT);
  const scored = await Promise.all(
    newest.map(async (entry) => {
      const own = await embedForInbox(deps, entry.text);
      return { entry, score: own && own.length === vector.length ? cosine(vector, own) : -1 };
    }),
  );
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, OWN_STANDING_LIMIT)
    .map((row) => row.entry);
}

/** Standing decisions and earlier decisions that may cover a question: a handful, by meaning. */
export async function relevantPrecedents(
  deps: DecideDeps,
  input: { spaceId: string; question: string; botId?: string | undefined },
): Promise<{
  vector: number[] | undefined;
  standing: Array<{ key: string; text: string; own?: boolean }>;
  earlier: Array<{ id: string; question: string; choice: string; by: string; reversed: boolean }>;
}> {
  const vector = await embedForInbox(deps, input.question);
  const store = createDecisionStore(deps.prisma);
  const [content, near, earlier] = await Promise.all([
    deps.readStanding ? deps.readStanding().catch(() => "") : Promise.resolve(""),
    vector
      ? nearestEntries(deps.prisma, { spaceId: input.spaceId, key: "", vector, limit: 6 }).catch(
          () => [],
        )
      : Promise.resolve([]),
    store.similarDecisions(input.spaceId, vector, { limit: 4, minSimilarity: 0.6 }),
  ]);
  const entries = parseStandingOrders(content);
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const picked = new Map<string, string>();
  for (const hit of near) {
    const entry = byKey.get(hit.key);
    if (entry && hit.similarity >= STANDING_MIN_SIMILARITY) picked.set(entry.key, entry.text);
  }
  // What the owner said when he reversed a decision is never left to similarity alone.
  for (const entry of [...entries].reverse()) {
    if (picked.size >= 8) break;
    if (entry.key.startsWith(DECISION_RIGHTS_KEY_PREFIX)) picked.set(entry.key, entry.text);
  }
  const own = await ownStandingFor(deps, input.botId, vector);
  return {
    vector,
    standing: [
      ...own.map((entry) => ({ key: entry.key, text: entry.text, own: true })),
      ...[...picked].map(([key, text]) => ({ key, text })),
    ],
    earlier: earlier.map((row) => ({
      id: row.id,
      question: row.question,
      choice: row.choice,
      by: row.decidedBy,
      reversed: row.status === "reversed",
    })),
  };
}

/**
 * Fork (FORK.md 1.54): the reading and the rule only, nothing written: what `decidePending` would
 * decide. The inbox re-check uses it for a dry run and before it applies a decision itself.
 */
export async function judgeDecision(
  deps: DecideDeps,
  input: DecideInput,
): Promise<
  | { action: "off" }
  | {
      action: "judged";
      verdict: ResolvedDecision;
      precedents: Awaited<ReturnType<typeof relevantPrecedents>>;
      judgeMs: number;
    }
> {
  const config = deps.config ?? decisionsConfig();
  if (!config.policy) return { action: "off" };
  const started = Date.now();
  const store = createDecisionStore(deps.prisma);
  const now = deps.now?.() ?? new Date();
  const [policy, precedents, recent, workBrief] = await Promise.all([
    store.policy(input.spaceId),
    relevantPrecedents(deps, {
      spaceId: input.spaceId,
      question: input.pending.question,
      botId: input.botId,
    }),
    store.autoDecisionsSince(input.threadId, new Date(now.getTime() - 3_600_000)),
    deps.workBrief ? deps.workBrief().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  // Fork (FORK.md 1.64, live 1130f D6): his pick among his brief's directions is certain to be
  // his; the judge is not asked (it once read the locked brief as covering the pick).
  // Fork (FORK.md 1.66, live 1130h N2): so is his answer on his brief's waiting approval or
  // budget card.
  const judged: Awaited<ReturnType<typeof judgePendingDecision>> =
    workBrief?.directionsWaiting || workBrief?.cardWaiting
      ? { answer: "off", ms: 0, calls: 0 }
      : await judgePendingDecision(
          {
            ...input.pending,
            standing: precedents.standing,
            earlier: precedents.earlier,
            ...(workBrief ? { workBrief } : {}),
          },
          policy,
          { ...deps.judge, config },
        );
  const verdict = resolveDecision({
    judged: judged.answer,
    policy,
    structuralOwnerOnly: input.structuralOwnerOnly,
    minConfidence: config.minConfidence,
    askBelowConfidence: config.askBelowConfidence,
    knownCoverKeys: [
      ...precedents.standing.map((entry) => entry.key),
      ...precedents.earlier.filter((entry) => !entry.reversed).map((entry) => entry.id),
      ...(workBrief?.lockedBrief ? [workBrief.lockedBrief.key] : []),
    ],
    workBrief,
    overLimit: recent >= config.maxAutoPerHour,
    // Fork (FORK.md 1.57): a choice resting on his words must point to words he wrote.
    ownerWords: [input.pending.ownerRequest ?? "", ...(input.pending.ownerMessages ?? [])].filter(
      Boolean,
    ),
  });
  getLogger().info("decision.judged", {
    "decision.source": input.pending.source,
    "decision.rule": verdict.rule,
    "decision.basis": verdict.basis,
    "decision.class": verdict.class ?? undefined,
    "decision.decided": verdict.decided,
    "decision.confidence": verdict.confidence,
    "decision.precedents": precedents.standing.length + precedents.earlier.length,
    "decision.own_rules": precedents.standing.filter((entry) => entry.own).length,
    "decision.brief_gate": workBrief?.gate,
    "decision.locked_brief": Boolean(workBrief?.lockedBrief),
    "decision.directions_waiting": workBrief?.directionsWaiting === true,
    "decision.card_waiting": workBrief?.cardWaiting,
    "decision.judge_ms": judged.ms,
    "decision.ms": Date.now() - started,
    "run.id": input.runId,
    "bot.id": input.botId,
    "thread.id": input.threadId,
  });
  return { action: "judged", verdict, precedents, judgeMs: judged.ms };
}

/** Write a decision the platform made for the owner (the log row and the digest entry). */
export async function recordDecision(
  deps: DecideDeps,
  input: DecideInput & { source?: string | undefined },
  verdict: ResolvedDecision,
  vector: number[] | undefined,
): Promise<DecisionRow> {
  const store = createDecisionStore(deps.prisma);
  const decision = await store.insertDecision({
    spaceId: input.spaceId,
    userId: input.userId,
    botId: input.botId,
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.messageId,
    decidedBy: "agent",
    class: verdict.class,
    rule: verdict.rule,
    source: input.source ?? input.pending.source,
    question: input.pending.question,
    choice: verdict.choice,
    reason: verdict.reason,
    alternatives: (input.pending.options ?? []).filter(
      (option) => option.trim().toLowerCase() !== verdict.choice.trim().toLowerCase(),
    ),
    reversible: verdict.reversible,
    workItemId: input.workItemId,
    embedding: vector,
  });
  if (verdict.rule === "decide_notify")
    await store
      .addDigestEntry({
        spaceId: input.spaceId,
        userId: input.userId,
        kind: "decided",
        botId: input.botId,
        threadId: input.threadId,
        runId: input.runId,
        title: "decided",
      })
      .catch((error) => getLogger().error("decision.digest_entry", error));
  return decision;
}

export async function decidePending(deps: DecideDeps, input: DecideInput): Promise<DecideOutcome> {
  const judged = await judgeDecision(deps, input);
  if (judged.action === "off") return { action: "off" };
  const { verdict } = judged;
  if (!verdict.decided) return { action: "ask", verdict };
  const decision = await recordDecision(deps, input, verdict, judged.precedents.vector);
  return { action: "decided", verdict, decision, text: decidedForOwnerText(verdict) };
}
