/**
 * Fork (FORK.md 1.46): storage of decision rights, the decision log and the owner's inbox.
 *
 * Tables are raw SQL (migration 20270204090000_decisions_inbox); every query runs in the caller's
 * tenant context and names the Space, as the plan tables do. Vectors are optional: without
 * pgvector (or without an embedding) rows are stored and read the same, only the similarity
 * shortlists come back empty.
 */
import { randomUUID } from "node:crypto";
import type {
  CostOfDelay,
  DecisionClass,
  DecisionPolicy,
  DecisionPolicyRow,
  DecisionRule,
  InboxAsker,
  InboxKind,
  InboxOption,
  InboxState,
} from "@rakazo/core";
import {
  DECISION_CLASSES,
  DECISION_RULES,
  decisionPolicyOverrides,
  INBOX_KINDS,
  INBOX_STATES,
  mergeDecisionPolicy,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type Sql = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

export type DecidedBy = "agent" | "owner" | "default_on_timeout";

export interface DecisionRow {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  threadId: string | null;
  runId: string | null;
  messageId: string | null;
  decidedBy: DecidedBy;
  class: DecisionClass | null;
  rule: DecisionRule | null;
  source: string;
  question: string;
  choice: string;
  reason: string | null;
  alternatives: string[];
  reversible: boolean;
  status: "active" | "reversed";
  reversedAt: Date | null;
  reversalNote: string | null;
  standingKey: string | null;
  inboxItemId: string | null;
  workItemId: string | null;
  createdAt: Date;
}

export interface InboxItemRow {
  id: string;
  spaceId: string;
  userId: string;
  state: InboxState;
  kind: InboxKind;
  blockKind: string;
  title: string;
  question: string;
  detail: string | null;
  options: InboxOption[];
  recommended: string | null;
  rule: DecisionRule;
  class: DecisionClass | null;
  deadlineAt: Date | null;
  snoozedUntil: Date | null;
  blocked: string | null;
  costOfDelay: CostOfDelay;
  askers: InboxAsker[];
  answer: string | null;
  answeredAt: Date | null;
  answeredVia: string | null;
  retiredReason: string | null;
  pushedAt: Date | null;
  decisionId: string | null;
  workItemId: string | null;
  /**
   * Fork (FORK.md 1.54): why the decision judge left it to him (resolveDecision's basis, e.g.
   * `judge_timeout`, `flag`); null = not read by it, or filed before 1.54.
   */
  decisionBasis: string | null;
  /** Fork (FORK.md 1.54): the re-check sweep's last reading of it, and how many it had. */
  recheckedAt: Date | null;
  recheckCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DigestEntryRow {
  id: string;
  spaceId: string;
  userId: string;
  kind: string;
  reason: string | null;
  botId: string | null;
  threadId: string | null;
  runId: string | null;
  title: string;
  createdAt: Date;
}

export interface InboxStateRow {
  scannedThrough: Date | null;
  lastDigestAt: Date | null;
  lastDigestSlot: string | null;
  lastMemoryBatchDay: string | null;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length ? value : null;
const date = (value: unknown): Date | null =>
  value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
const json = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
};
const oneOf = <T extends string>(value: unknown, all: readonly T[], fallback: T): T =>
  (all as readonly unknown[]).includes(value) ? (value as T) : fallback;
const nullableOf = <T extends string>(value: unknown, all: readonly T[]): T | null =>
  (all as readonly unknown[]).includes(value) ? (value as T) : null;

function toDecision(row: Record<string, unknown>): DecisionRow {
  return {
    id: String(row.id),
    spaceId: String(row.spaceId),
    userId: String(row.userId),
    botId: text(row.botId),
    threadId: text(row.threadId),
    runId: text(row.runId),
    messageId: text(row.messageId),
    decidedBy: oneOf(row.decidedBy, ["agent", "owner", "default_on_timeout"] as const, "agent"),
    class: nullableOf(row.class, DECISION_CLASSES),
    rule: nullableOf(row.rule, DECISION_RULES),
    source: String(row.source ?? ""),
    question: String(row.question ?? ""),
    choice: String(row.choice ?? ""),
    reason: text(row.reason),
    alternatives: json<unknown[]>(row.alternatives, []).map(String),
    reversible: row.reversible !== false,
    status: row.status === "reversed" ? "reversed" : "active",
    reversedAt: date(row.reversedAt),
    reversalNote: text(row.reversalNote),
    standingKey: text(row.standingKey),
    inboxItemId: text(row.inboxItemId),
    workItemId: text(row.workItemId),
    createdAt: date(row.createdAt) ?? new Date(0),
  };
}

function toAsker(value: unknown): InboxAsker | undefined {
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record.botId !== "string" || typeof record.threadId !== "string")
    return undefined;
  return {
    botId: record.botId,
    threadId: record.threadId,
    ...(typeof record.runId === "string" ? { runId: record.runId } : {}),
    ...(typeof record.messageId === "string" ? { messageId: record.messageId } : {}),
    ...(typeof record.refId === "string" ? { refId: record.refId } : {}),
    ...(typeof record.targetId === "string" ? { targetId: record.targetId } : {}),
    ...(typeof record.workItemId === "string" ? { workItemId: record.workItemId } : {}),
    state: oneOf(record.state, ["waiting", "answered", "retired"] as const, "waiting"),
    askedAt: typeof record.askedAt === "string" ? record.askedAt : new Date(0).toISOString(),
  };
}

function toItem(row: Record<string, unknown>): InboxItemRow {
  return {
    id: String(row.id),
    spaceId: String(row.spaceId),
    userId: String(row.userId),
    state: oneOf(row.state, INBOX_STATES, "open"),
    kind: oneOf(row.kind, INBOX_KINDS, "chat"),
    blockKind: String(row.blockKind ?? "ask"),
    title: String(row.title ?? ""),
    question: String(row.question ?? ""),
    detail: text(row.detail),
    options: json<unknown[]>(row.options, []).flatMap((option) => {
      const record = option as Record<string, unknown> | null;
      return record && typeof record.id === "string" && typeof record.label === "string"
        ? [{ id: record.id, label: record.label }]
        : [];
    }),
    recommended: text(row.recommended),
    rule: oneOf(row.rule, DECISION_RULES, "must_ask"),
    class: nullableOf(row.class, DECISION_CLASSES),
    deadlineAt: date(row.deadlineAt),
    snoozedUntil: date(row.snoozedUntil),
    blocked: text(row.blocked),
    costOfDelay: oneOf(row.costOfDelay, ["low", "medium", "high"] as const, "medium"),
    askers: json<unknown[]>(row.askers, []).flatMap((asker) => {
      const parsed = toAsker(asker);
      return parsed ? [parsed] : [];
    }),
    answer: text(row.answer),
    answeredAt: date(row.answeredAt),
    answeredVia: text(row.answeredVia),
    retiredReason: text(row.retiredReason),
    pushedAt: date(row.pushedAt),
    decisionId: text(row.decisionId),
    workItemId: text(row.workItemId),
    decisionBasis: text(row.decisionBasis),
    recheckedAt: date(row.recheckedAt),
    recheckCount: Number(row.recheckCount ?? 0) || 0,
    createdAt: date(row.createdAt) ?? new Date(0),
    updatedAt: date(row.updatedAt) ?? new Date(0),
  };
}

const DECISION_COLUMNS = `"id","spaceId","userId","botId","threadId","runId","messageId","decidedBy","class","rule","source","question","choice","reason","alternatives","reversible","status","reversedAt","reversalNote","standingKey","inboxItemId","workItemId","createdAt"`;
const ITEM_COLUMNS = `"id","spaceId","userId","state","kind","blockKind","title","question","detail","options","recommended","rule","class","deadlineAt","snoozedUntil","blocked","costOfDelay","askers","answer","answeredAt","answeredVia","retiredReason","pushedAt","decisionId","workItemId","decisionBasis","recheckedAt","recheckCount","createdAt","updatedAt"`;

const vectorLiteral = (vector: readonly number[]): string => `[${vector.join(",")}]`;

export interface NewDecision {
  spaceId: string;
  userId: string;
  botId?: string | null | undefined;
  threadId?: string | null | undefined;
  runId?: string | null | undefined;
  messageId?: string | null | undefined;
  decidedBy: DecidedBy;
  class?: DecisionClass | null | undefined;
  rule?: DecisionRule | null | undefined;
  source: string;
  question: string;
  choice: string;
  reason?: string | null | undefined;
  alternatives?: readonly string[] | undefined;
  reversible?: boolean | undefined;
  inboxItemId?: string | null | undefined;
  workItemId?: string | null | undefined;
  embedding?: readonly number[] | undefined;
}

export interface NewInboxItem {
  spaceId: string;
  userId: string;
  kind: InboxKind;
  blockKind: string;
  title: string;
  question: string;
  detail?: string | null | undefined;
  options?: readonly InboxOption[] | undefined;
  recommended?: string | null | undefined;
  rule: DecisionRule;
  class?: DecisionClass | null | undefined;
  deadlineAt?: Date | null | undefined;
  blocked?: string | null | undefined;
  costOfDelay?: CostOfDelay | undefined;
  askers: readonly InboxAsker[];
  workItemId?: string | null | undefined;
  /** Fork (FORK.md 1.54): the decision judge's basis for leaving it to him. */
  decisionBasis?: string | null | undefined;
  embedding?: readonly number[] | undefined;
  createdAt?: Date | undefined;
}

export function createDecisionStore(prisma: Sql) {
  const q = <T = Record<string, unknown>>(sql: string, ...values: unknown[]) =>
    prisma.$queryRawUnsafe<T[]>(sql, ...values);
  const x = (sql: string, ...values: unknown[]) => prisma.$executeRawUnsafe(sql, ...values);
  /** Sets a row's vector; a database without pgvector just keeps the row without one. */
  const setEmbedding = async (table: string, id: string, vector: readonly number[] | undefined) => {
    if (!vector?.length) return;
    try {
      await x(
        `UPDATE "${table}" SET "embedding" = $2::vector WHERE "id" = $1`,
        id,
        vectorLiteral(vector),
      );
    } catch {
      // No pgvector: similarity is simply not available.
    }
  };

  return {
    // --- policy ---------------------------------------------------------------------------
    async policy(spaceId: string): Promise<DecisionPolicy> {
      const rows = await q<{ rows: unknown }>(
        `SELECT "rows" FROM "decision_policies" WHERE "spaceId" = $1`,
        spaceId,
      );
      return mergeDecisionPolicy(json(rows[0]?.rows, {}));
    },
    /** `row` null puts the class back on its default. Returns the policy in force after it. */
    async setPolicyRow(
      spaceId: string,
      name: DecisionClass,
      row: DecisionPolicyRow | null,
    ): Promise<DecisionPolicy> {
      const current = await this.policy(spaceId);
      const base = mergeDecisionPolicy({});
      const next: DecisionPolicy = { ...current, [name]: row ?? base[name] };
      const merged = mergeDecisionPolicy(next);
      await x(
        `INSERT INTO "decision_policies" ("spaceId", "rows", "updatedAt") VALUES ($1, $2::jsonb, now())
         ON CONFLICT ("spaceId") DO UPDATE SET "rows" = EXCLUDED."rows", "updatedAt" = now()`,
        spaceId,
        JSON.stringify(decisionPolicyOverrides(merged)),
      );
      return merged;
    },

    // --- decisions ------------------------------------------------------------------------
    async insertDecision(input: NewDecision): Promise<DecisionRow> {
      const id = randomUUID();
      const rows = await q(
        `INSERT INTO "decisions" ("id","spaceId","userId","botId","threadId","runId","messageId","decidedBy","class","rule","source","question","choice","reason","alternatives","reversible","inboxItemId","workItemId")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18)
         RETURNING ${DECISION_COLUMNS}`,
        id,
        input.spaceId,
        input.userId,
        input.botId ?? null,
        input.threadId ?? null,
        input.runId ?? null,
        input.messageId ?? null,
        input.decidedBy,
        input.class ?? null,
        input.rule ?? null,
        input.source,
        input.question.slice(0, 2_000),
        input.choice.slice(0, 2_000),
        input.reason?.slice(0, 1_000) ?? null,
        JSON.stringify((input.alternatives ?? []).slice(0, 8).map((item) => item.slice(0, 300))),
        input.reversible !== false,
        input.inboxItemId ?? null,
        input.workItemId ?? null,
      );
      await setEmbedding("decisions", id, input.embedding);
      return toDecision(rows[0] ?? { id, ...input });
    },
    async getDecision(spaceId: string, id: string): Promise<DecisionRow | undefined> {
      const rows = await q(
        `SELECT ${DECISION_COLUMNS} FROM "decisions" WHERE "spaceId" = $1 AND "id" = $2`,
        spaceId,
        id,
      );
      return rows[0] ? toDecision(rows[0]) : undefined;
    },
    async listDecisions(
      spaceId: string,
      options: {
        filter?: "all" | "for_you" | "by_you";
        limit?: number;
        before?: Date;
        /** Only this member's decisions (a Space can have several members). */
        userId?: string;
      } = {},
    ): Promise<DecisionRow[]> {
      const by =
        options.filter === "for_you"
          ? `AND "decidedBy" IN ('agent','default_on_timeout')`
          : options.filter === "by_you"
            ? `AND "decidedBy" = 'owner'`
            : "";
      const rows = await q(
        `SELECT ${DECISION_COLUMNS} FROM "decisions"
         WHERE "spaceId" = $1 ${by} AND "createdAt" < $2 AND ($4::text IS NULL OR "userId" = $4)
         ORDER BY "createdAt" DESC, "id" DESC LIMIT $3`,
        spaceId,
        options.before ?? new Date(Date.now() + 60_000),
        Math.min(200, Math.max(1, options.limit ?? 50)),
        options.userId ?? null,
      );
      return rows.map(toDecision);
    },
    async markReversed(
      spaceId: string,
      id: string,
      input: { note?: string | null; standingKey?: string | null },
    ): Promise<DecisionRow | undefined> {
      const rows = await q(
        `UPDATE "decisions" SET "status" = 'reversed', "reversedAt" = now(), "reversalNote" = $3, "standingKey" = $4
         WHERE "spaceId" = $1 AND "id" = $2 AND "status" = 'active'
         RETURNING ${DECISION_COLUMNS}`,
        spaceId,
        id,
        input.note ?? null,
        input.standingKey ?? null,
      );
      return rows[0] ? toDecision(rows[0]) : undefined;
    },
    /** Decisions the platform made for the owner in one chat since `since`. */
    async autoDecisionsSince(threadId: string, since: Date): Promise<number> {
      const rows = await q<{ count: bigint | number }>(
        `SELECT count(*) AS count FROM "decisions"
         WHERE "threadId" = $1 AND "decidedBy" = 'agent' AND "createdAt" > $2`,
        threadId,
        since,
      );
      return Number(rows[0]?.count ?? 0);
    },
    /** Earlier decisions closest in meaning to a vector. Empty without pgvector. */
    async similarDecisions(
      spaceId: string,
      vector: readonly number[] | undefined,
      options: { limit?: number; minSimilarity?: number } = {},
    ): Promise<Array<DecisionRow & { similarity: number }>> {
      if (!vector?.length) return [];
      try {
        const rows = await q(
          `SELECT ${DECISION_COLUMNS}, 1 - ("embedding" <=> $2::vector) AS similarity FROM "decisions"
           WHERE "spaceId" = $1 AND "embedding" IS NOT NULL
           ORDER BY "embedding" <=> $2::vector LIMIT $3`,
          spaceId,
          vectorLiteral(vector),
          options.limit ?? 5,
        );
        return rows
          .map((row) => ({ ...toDecision(row), similarity: Number(row.similarity) }))
          .filter((row) => row.similarity >= (options.minSimilarity ?? 0.6));
      } catch {
        return [];
      }
    },

    // --- inbox ----------------------------------------------------------------------------
    async insertItem(input: NewInboxItem): Promise<InboxItemRow> {
      const id = randomUUID();
      const created = input.createdAt ?? new Date();
      const rows = await q(
        `INSERT INTO "owner_inbox_items" ("id","spaceId","userId","kind","blockKind","title","question","detail","options","recommended","rule","class","deadlineAt","blocked","costOfDelay","askers","workItemId","createdAt","updatedAt","decisionBasis")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,now(),$19)
         RETURNING ${ITEM_COLUMNS}`,
        id,
        input.spaceId,
        input.userId,
        input.kind,
        input.blockKind,
        input.title.slice(0, 200),
        input.question.slice(0, 2_000),
        input.detail?.slice(0, 2_000) ?? null,
        JSON.stringify(input.options ?? []),
        input.recommended ?? null,
        input.rule,
        input.class ?? null,
        input.deadlineAt ?? null,
        input.blocked?.slice(0, 300) ?? null,
        input.costOfDelay ?? "medium",
        JSON.stringify(input.askers),
        input.workItemId ?? null,
        created,
        input.decisionBasis?.slice(0, 60) ?? null,
      );
      await setEmbedding("owner_inbox_items", id, input.embedding);
      return toItem(rows[0] ?? { id, ...input });
    },
    /** Fork (FORK.md 1.66): an item's vector, set after its insert (see `insertItemOnce`). */
    async setItemEmbedding(id: string, vector: readonly number[] | undefined): Promise<void> {
      await setEmbedding("owner_inbox_items", id, vector);
    },
    async getItem(spaceId: string, id: string): Promise<InboxItemRow | undefined> {
      const rows = await q(
        `SELECT ${ITEM_COLUMNS} FROM "owner_inbox_items" WHERE "spaceId" = $1 AND "id" = $2`,
        spaceId,
        id,
      );
      return rows[0] ? toItem(rows[0]) : undefined;
    },
    async listItems(
      spaceId: string,
      options: { state?: "open" | "closed" | "all"; limit?: number; userId?: string } = {},
    ): Promise<InboxItemRow[]> {
      const state =
        options.state === "all"
          ? ""
          : options.state === "closed"
            ? `AND "state" <> 'open'`
            : `AND "state" = 'open'`;
      const rows = await q(
        `SELECT ${ITEM_COLUMNS} FROM "owner_inbox_items"
         WHERE "spaceId" = $1 ${state} AND ($3::text IS NULL OR "userId" = $3)
         ORDER BY "createdAt" DESC, "id" DESC LIMIT $2`,
        spaceId,
        Math.min(500, Math.max(1, options.limit ?? 100)),
        options.userId ?? null,
      );
      return rows.map(toItem);
    },
    async countOpen(spaceId: string, userId?: string, now = new Date()): Promise<number> {
      const rows = await q<{ count: bigint | number }>(
        `SELECT count(*) AS count FROM "owner_inbox_items"
         WHERE "spaceId" = $1 AND "state" = 'open' AND ("snoozedUntil" IS NULL OR "snoozedUntil" <= $2)
           AND ($3::text IS NULL OR "userId" = $3)`,
        spaceId,
        now,
        userId ?? null,
      );
      return Number(rows[0]?.count ?? 0);
    },
    /** The item (any state) that already tracks this card or reply. */
    async findByAsker(
      spaceId: string,
      asker: { messageId?: string | undefined; refId?: string | undefined },
    ): Promise<InboxItemRow | undefined> {
      const probe = asker.refId
        ? { refId: asker.refId }
        : asker.messageId
          ? { messageId: asker.messageId }
          : undefined;
      if (!probe) return undefined;
      const rows = await q(
        `SELECT ${ITEM_COLUMNS} FROM "owner_inbox_items"
         WHERE "spaceId" = $1 AND "askers" @> $2::jsonb ORDER BY "createdAt" DESC LIMIT 1`,
        spaceId,
        JSON.stringify([probe]),
      );
      return rows[0] ? toItem(rows[0]) : undefined;
    },
    /** Open items of one agent in one chat (what a reply there may settle). */
    async openItemsOf(spaceId: string, threadId: string, botId: string): Promise<InboxItemRow[]> {
      const rows = await q(
        `SELECT ${ITEM_COLUMNS} FROM "owner_inbox_items"
         WHERE "spaceId" = $1 AND "state" = 'open' AND "askers" @> $2::jsonb
         ORDER BY "createdAt" ASC LIMIT 20`,
        spaceId,
        JSON.stringify([{ threadId, botId }]),
      );
      return rows.map(toItem);
    },
    /** Open items closest in meaning to a vector. Empty without pgvector. */
    async nearestOpenItems(
      spaceId: string,
      vector: readonly number[] | undefined,
      options: { limit?: number; minSimilarity?: number; excludeId?: string } = {},
    ): Promise<Array<InboxItemRow & { similarity: number }>> {
      if (!vector?.length) return [];
      try {
        const rows = await q(
          `SELECT ${ITEM_COLUMNS}, 1 - ("embedding" <=> $2::vector) AS similarity FROM "owner_inbox_items"
           WHERE "spaceId" = $1 AND "state" = 'open' AND "embedding" IS NOT NULL AND "id" <> $4
           ORDER BY "embedding" <=> $2::vector LIMIT $3`,
          spaceId,
          vectorLiteral(vector),
          options.limit ?? 4,
          options.excludeId ?? "",
        );
        return rows
          .map((row) => ({ ...toItem(row), similarity: Number(row.similarity) }))
          .filter((row) => row.similarity >= (options.minSimilarity ?? 0.7));
      } catch {
        return [];
      }
    },
    async updateItem(
      spaceId: string,
      id: string,
      patch: Partial<{
        state: InboxState;
        askers: readonly InboxAsker[];
        answer: string | null;
        answeredAt: Date | null;
        answeredVia: string | null;
        retiredReason: string | null;
        snoozedUntil: Date | null;
        deadlineAt: Date | null;
        pushedAt: Date | null;
        decisionId: string | null;
        rule: DecisionRule;
        class: DecisionClass | null;
        costOfDelay: CostOfDelay;
        blocked: string | null;
        recommended: string | null;
        title: string;
        question: string;
        detail: string | null;
        options: readonly InboxOption[];
        recheckedAt: Date | null;
        recheckCount: number;
        decisionBasis: string | null;
      }>,
      /** Only when the item is still in this state (a second answer loses the race). */
      onlyIfState?: InboxState,
    ): Promise<InboxItemRow | undefined> {
      const sets: string[] = [`"updatedAt" = now()`];
      const values: unknown[] = [spaceId, id];
      const set = (column: string, value: unknown, cast = "") => {
        values.push(value);
        sets.push(`"${column}" = $${values.length}${cast}`);
      };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (key === "askers" || key === "options") set(key, JSON.stringify(value), "::jsonb");
        else set(key, value);
      }
      let guard = "";
      if (onlyIfState) {
        values.push(onlyIfState);
        guard = ` AND "state" = $${values.length}`;
      }
      const rows = await q(
        `UPDATE "owner_inbox_items" SET ${sets.join(", ")}
         WHERE "spaceId" = $1 AND "id" = $2${guard} RETURNING ${ITEM_COLUMNS}`,
        ...values,
      );
      return rows[0] ? toItem(rows[0]) : undefined;
    },
    /** Proposals whose deadline passed, any Space (the reconciler's read). */
    async dueProposals(now: Date, limit = 50): Promise<InboxItemRow[]> {
      const rows = await q(
        `SELECT ${ITEM_COLUMNS} FROM "owner_inbox_items"
         WHERE "state" = 'open' AND "deadlineAt" IS NOT NULL AND "deadlineAt" <= $1
         ORDER BY "deadlineAt" ASC LIMIT $2`,
        now,
        limit,
      );
      return rows.map(toItem);
    },
    /** Spaces that have something for the reconciler: open items or unsent digest entries. */
    async activeSpaces(limit = 200): Promise<Array<{ spaceId: string; userId: string }>> {
      return q<{ spaceId: string; userId: string }>(
        `SELECT DISTINCT "spaceId", "userId" FROM (
           SELECT "spaceId", "userId" FROM "owner_inbox_items" WHERE "state" = 'open'
           UNION ALL
           SELECT "spaceId", "userId" FROM "owner_digest_entries" WHERE "sentAt" IS NULL
         ) AS active LIMIT $1`,
        limit,
      );
    },

    // --- per-Space state --------------------------------------------------------------------
    async state(spaceId: string): Promise<InboxStateRow> {
      const rows = await q(
        `SELECT "scannedThrough","lastDigestAt","lastDigestSlot","lastMemoryBatchDay" FROM "owner_inbox_state" WHERE "spaceId" = $1`,
        spaceId,
      );
      const row = rows[0];
      return {
        scannedThrough: date(row?.scannedThrough),
        lastDigestAt: date(row?.lastDigestAt),
        lastDigestSlot: text(row?.lastDigestSlot),
        lastMemoryBatchDay: text(row?.lastMemoryBatchDay),
      };
    },
    async setState(spaceId: string, patch: Partial<InboxStateRow>): Promise<void> {
      const current = await this.state(spaceId);
      const next = { ...current, ...patch };
      await x(
        `INSERT INTO "owner_inbox_state" ("spaceId","scannedThrough","lastDigestAt","lastDigestSlot","lastMemoryBatchDay","updatedAt")
         VALUES ($1,$2,$3,$4,$5,now())
         ON CONFLICT ("spaceId") DO UPDATE SET "scannedThrough" = EXCLUDED."scannedThrough",
           "lastDigestAt" = EXCLUDED."lastDigestAt", "lastDigestSlot" = EXCLUDED."lastDigestSlot",
           "lastMemoryBatchDay" = EXCLUDED."lastMemoryBatchDay", "updatedAt" = now()`,
        spaceId,
        next.scannedThrough,
        next.lastDigestAt,
        next.lastDigestSlot,
        next.lastMemoryBatchDay,
      );
    },
    /**
     * Claims a digest slot for a Space: true for the one caller that gets it. Two workers, or two
     * ticks, never send the same digest twice.
     */
    async claimDigestSlot(spaceId: string, slot: string): Promise<boolean> {
      const changed = await x(
        `INSERT INTO "owner_inbox_state" ("spaceId","lastDigestSlot","lastDigestAt","updatedAt")
         VALUES ($1,$2,now(),now())
         ON CONFLICT ("spaceId") DO UPDATE SET "lastDigestSlot" = EXCLUDED."lastDigestSlot",
           "lastDigestAt" = now(), "updatedAt" = now()
         WHERE "owner_inbox_state"."lastDigestSlot" IS DISTINCT FROM EXCLUDED."lastDigestSlot"`,
        spaceId,
        slot,
      );
      return Number(changed) > 0;
    },

    // --- digest -----------------------------------------------------------------------------
    async addDigestEntry(input: {
      spaceId: string;
      userId: string;
      kind: string;
      reason?: string | null;
      botId?: string | null;
      threadId?: string | null;
      runId?: string | null;
      title: string;
    }): Promise<void> {
      await x(
        `INSERT INTO "owner_digest_entries" ("id","spaceId","userId","kind","reason","botId","threadId","runId","title")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        randomUUID(),
        input.spaceId,
        input.userId,
        input.kind,
        input.reason ?? null,
        input.botId ?? null,
        input.threadId ?? null,
        input.runId ?? null,
        input.title.slice(0, 200),
      );
    },
    async pendingDigestEntries(spaceId: string, limit = 200): Promise<DigestEntryRow[]> {
      const rows = await q(
        `SELECT "id","spaceId","userId","kind","reason","botId","threadId","runId","title","createdAt"
         FROM "owner_digest_entries" WHERE "spaceId" = $1 AND "sentAt" IS NULL
         ORDER BY "createdAt" ASC LIMIT $2`,
        spaceId,
        limit,
      );
      return rows.map((row) => ({
        id: String(row.id),
        spaceId: String(row.spaceId),
        userId: String(row.userId),
        kind: String(row.kind),
        reason: text(row.reason),
        botId: text(row.botId),
        threadId: text(row.threadId),
        runId: text(row.runId),
        title: String(row.title ?? ""),
        createdAt: date(row.createdAt) ?? new Date(0),
      }));
    },
    async markDigestSent(spaceId: string, ids: readonly string[]): Promise<void> {
      if (!ids.length) return;
      await x(
        `UPDATE "owner_digest_entries" SET "sentAt" = now() WHERE "spaceId" = $1 AND "id" = ANY($2::text[])`,
        spaceId,
        [...ids],
      );
    },
  };
}

export type DecisionStore = ReturnType<typeof createDecisionStore>;
