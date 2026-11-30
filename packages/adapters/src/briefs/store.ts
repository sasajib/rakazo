/**
 * Fork (FORK.md 1.49): storage of briefs, gate verdicts and direction changes. Raw SQL (migration
 * 20270207090000_briefs); every query runs in the caller's tenant context.
 */
import type {
  BriefAcceptanceResult,
  BriefBudget,
  BriefDirection,
  BriefKind,
  BriefQuestion,
  BriefReference,
  BriefSpent,
  BriefStage,
  BriefState,
  DirectionChangeItem,
} from "@rakazo/contracts";
import { stripDirectionMarker } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type Sql = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

export interface BriefRow {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  runId: string | null;
  sourceMessageId: string | null;
  messageId: string | null;
  kind: BriefKind;
  title: string;
  goal: string;
  audience: string;
  mustHaves: string[];
  mustNot: string[];
  references: BriefReference[];
  acceptance: string[];
  budget: BriefBudget;
  /** Allowance the owner added on the budget card. */
  budgetExtra: BriefBudget;
  questions: BriefQuestion[];
  state: BriefState;
  stage: BriefStage;
  /** The verdict that asked for it: owner_brief, self_brief, manual, adapt. */
  gate: string;
  version: number;
  revisesId: string | null;
  supersededById: string | null;
  skipped: boolean;
  directions: BriefDirection[];
  recommendedDirection: string | null;
  directionsMessageId: string | null;
  pickedDirection: string | null;
  ownerReference: string | null;
  results: BriefAcceptanceResult[];
  reliesOn: Array<{ briefId: string; title: string }>;
  /** Runs done under this brief (the chat's own and the requests sent to other agents). */
  runIds: string[];
  budgetMessageId: string | null;
  budgetAskedAt: Date | null;
  budgetStoppedAt: Date | null;
  /** Set while a change of direction waits for the owner's choice on this brief. */
  holdChangeId: string | null;
  vaultPath: string | null;
  workItemId: string | null;
  inboxItemId: string | null;
  decisionId: string | null;
  lockedAt: Date | null;
  lockedVia: string | null;
  /**
   * Integration 1129: the agent built the work in the same turn, before he locked this brief. What
   * it delivered is shown to him as a draft; the brief still waits for him.
   */
  draftBuiltAt: Date | null;
  /**
   * Live fix 1129d (D3): the budget counts the runs that started from here on: the lock (by him or
   * the agent), his "skip", his pick of a direction. Runs before it (the gating run that wrote the
   * brief, the options stage once production starts) are not the brief's work. Null on a draft.
   */
  budgetFrom: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface GateRow {
  id: string;
  spaceId: string;
  botId: string;
  threadId: string;
  runId: string;
  seam: string;
  sourceMessageId: string | null;
  verdict: "none" | "self_brief" | "owner_brief";
  basis: string;
  soft: boolean;
  effort: string | null;
  taste: string | null;
  outward: boolean | null;
  confidence: number | null;
  coveredByBriefId: string | null;
  coveredByKey: string | null;
  briefId: string | null;
  ms: number | null;
  createdAt: Date;
}

/** An affected item as stored: the card's item plus where the work lives. */
export type StoredChangeItem = DirectionChangeItem & {
  refId: string;
  threadId: string;
  botId: string;
};

export interface ChangeRow {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  runId: string | null;
  sourceMessageId: string | null;
  messageId: string | null;
  key: string;
  statement: string;
  previous: string | null;
  replacedKey: string | null;
  confidence: number | null;
  items: StoredChangeItem[];
  status: "pending" | "decided" | "undone";
  vaultPath: string | null;
  inboxItemId: string | null;
  decisionId: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  /**
   * Fork (FORK.md 1.62): where the decision was written: the Space's STANDING.md, or the own
   * standing orders of this agent / the named agents (`scopeBotIds`). Absent on older rows = space.
   */
  scope?: "space" | "agent" | "group" | undefined;
  scopeBotIds?: string[] | undefined;
}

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
const list = <T>(value: unknown): T[] => {
  const parsed = json<unknown>(value, []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
};
const record = <T extends object>(value: unknown): T => {
  const parsed = json<unknown>(value, {});
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : ({} as T);
};

const toBrief = (row: Record<string, unknown>): BriefRow => ({
  ...(row as unknown as BriefRow),
  mustHaves: list<string>(row.mustHaves),
  mustNot: list<string>(row.mustNot),
  references: list<BriefReference>(row.references),
  acceptance: list<string>(row.acceptance),
  budget: record<BriefBudget>(row.budget),
  budgetExtra: record<BriefBudget>(row.budgetExtra),
  questions: list<BriefQuestion>(row.questions),
  // Fork (FORK.md 1.66, live 1130h N1): rows stored before 1.66 may hold "A: Forest Vein".
  directions: list<BriefDirection>(row.directions).map((direction) => ({
    ...direction,
    title: stripDirectionMarker(direction.title, direction.letter),
  })),
  results: list<BriefAcceptanceResult>(row.results),
  reliesOn: list<{ briefId: string; title: string }>(row.reliesOn),
  runIds: list<unknown>(row.runIds).filter((id): id is string => typeof id === "string"),
  budgetFrom: (row.budgetFrom as Date | null | undefined) ?? null,
});

const toChange = (row: Record<string, unknown>): ChangeRow => ({
  ...(row as unknown as ChangeRow),
  items: list<StoredChangeItem>(row.items),
  scope: row.scope === "agent" || row.scope === "group" ? row.scope : "space",
  scopeBotIds: list<unknown>(row.scopeBotIds).filter((id): id is string => typeof id === "string"),
});

/** Columns a brief update may set, with how each is cast. */
const BRIEF_COLUMNS: Record<string, "text" | "jsonb" | "int" | "bool" | "time"> = {
  messageId: "text",
  title: "text",
  goal: "text",
  audience: "text",
  mustHaves: "jsonb",
  mustNot: "jsonb",
  references: "jsonb",
  acceptance: "jsonb",
  budget: "jsonb",
  budgetExtra: "jsonb",
  questions: "jsonb",
  state: "text",
  stage: "text",
  gate: "text",
  version: "int",
  supersededById: "text",
  skipped: "bool",
  directions: "jsonb",
  recommendedDirection: "text",
  directionsMessageId: "text",
  pickedDirection: "text",
  ownerReference: "text",
  results: "jsonb",
  reliesOn: "jsonb",
  budgetMessageId: "text",
  budgetAskedAt: "time",
  budgetStoppedAt: "time",
  holdChangeId: "text",
  vaultPath: "text",
  workItemId: "text",
  inboxItemId: "text",
  decisionId: "text",
  lockedAt: "time",
  lockedVia: "text",
  draftBuiltAt: "time",
  budgetFrom: "time",
};
const CAST = { text: "text", jsonb: "jsonb", int: "integer", bool: "boolean", time: "timestamp" };

export type BriefInsert = Pick<
  BriefRow,
  | "id"
  | "spaceId"
  | "botId"
  | "userId"
  | "threadId"
  | "runId"
  | "sourceMessageId"
  | "kind"
  | "title"
  | "goal"
  | "audience"
  | "mustHaves"
  | "mustNot"
  | "references"
  | "acceptance"
  | "budget"
  | "questions"
  | "state"
  | "stage"
  | "gate"
  | "version"
  | "revisesId"
  | "reliesOn"
  | "runIds"
  | "lockedVia"
>;

export function createBriefStore(prisma: Sql) {
  const q = <T>(sql: string, ...values: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...values);
  const x = (sql: string, ...values: unknown[]) => prisma.$executeRawUnsafe(sql, ...values);
  const LIVE = `"state" <> 'superseded' AND "stage" <> 'done'`;
  return {
    async get(id: string): Promise<BriefRow | undefined> {
      const rows = await q<Record<string, unknown>>(`SELECT * FROM "briefs" WHERE "id" = $1`, id);
      return rows[0] ? toBrief(rows[0]) : undefined;
    },
    async insert(row: BriefInsert): Promise<void> {
      await x(
        `INSERT INTO "briefs" ("id", "spaceId", "botId", "userId", "threadId", "runId", "sourceMessageId",
           "kind", "title", "goal", "audience", "mustHaves", "mustNot", "references", "acceptance", "budget",
           "questions", "state", "stage", "gate", "version", "revisesId", "reliesOn", "runIds", "lockedVia",
           "lockedAt", "budgetFrom")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb,
           $16::jsonb, $17::jsonb, $18, $19, $20, $21, $22, $23::jsonb, $24::jsonb, $25,
           CASE WHEN $25::text IS NULL THEN NULL ELSE now() END,
           CASE WHEN $25::text IS NULL THEN NULL ELSE now() END)`,
        row.id,
        row.spaceId,
        row.botId,
        row.userId,
        row.threadId,
        row.runId,
        row.sourceMessageId,
        row.kind,
        row.title,
        row.goal,
        row.audience,
        JSON.stringify(row.mustHaves),
        JSON.stringify(row.mustNot),
        JSON.stringify(row.references),
        JSON.stringify(row.acceptance),
        JSON.stringify(row.budget),
        JSON.stringify(row.questions),
        row.state,
        row.stage,
        row.gate,
        row.version,
        row.revisesId,
        JSON.stringify(row.reliesOn),
        JSON.stringify(row.runIds),
        row.lockedVia,
      );
    },
    /** Sets the given columns; with `from`, only while the brief is in one of those states. */
    async update(
      id: string,
      patch: Partial<Record<keyof typeof BRIEF_COLUMNS, unknown>>,
      from?: BriefState[],
    ): Promise<boolean> {
      const sets: string[] = [];
      const values: unknown[] = [id];
      for (const [column, value] of Object.entries(patch)) {
        const type = BRIEF_COLUMNS[column];
        if (!type || value === undefined) continue;
        values.push(type === "jsonb" ? JSON.stringify(value) : value);
        sets.push(`"${column}" = $${values.length}::${CAST[type]}`);
      }
      if (!sets.length) return false;
      let where = `"id" = $1`;
      if (from) {
        values.push(from);
        where += ` AND "state" = ANY($${values.length}::text[])`;
      }
      const changed = await x(
        `UPDATE "briefs" SET ${sets.join(", ")}, "updatedAt" = now() WHERE ${where}`,
        ...values,
      );
      return changed > 0;
    },
    /** Records a run done under the brief (once). */
    async addRun(id: string, runId: string): Promise<void> {
      await x(
        `UPDATE "briefs" SET "runIds" = "runIds" || to_jsonb($2::text), "updatedAt" = now()
         WHERE "id" = $1 AND NOT ("runIds" @> to_jsonb($2::text))`,
        id,
        runId,
      );
    },
    /** Briefs this run works under, newest first. */
    async boundTo(runId: string): Promise<BriefRow[]> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "briefs" WHERE "runIds" @> to_jsonb($1::text)
           AND ("state" <> 'superseded' OR "holdChangeId" IS NOT NULL)
         ORDER BY "updatedAt" DESC LIMIT 3`,
        runId,
      );
      return rows.map(toBrief);
    },
    /** Briefs of this chat and agent still in play (not done, not superseded), newest first. */
    async liveInChat(threadId: string, botId: string, since: Date): Promise<BriefRow[]> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "briefs" WHERE "threadId" = $1 AND "botId" = $2 AND ${LIVE} AND "updatedAt" > $3
         ORDER BY "updatedAt" DESC LIMIT 5`,
        threadId,
        botId,
        since,
      );
      return rows.map(toBrief);
    },
    /** Every brief of the Space still in play, for the direction-change judge. */
    async openInSpace(spaceId: string, since: Date, limit = 12): Promise<BriefRow[]> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "briefs" WHERE "spaceId" = $1 AND ${LIVE} AND "updatedAt" > $2
         ORDER BY "updatedAt" DESC LIMIT ${Math.floor(limit)}`,
        spaceId,
        since,
      );
      return rows.map(toBrief);
    },
    /** What can cover later work: briefs the owner locked, brand kits first, newest first. */
    async covers(spaceId: string, limit = 8): Promise<BriefRow[]> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "briefs" WHERE "spaceId" = $1 AND "state" = 'locked_by_owner' AND NOT "skipped"
         ORDER BY ("kind" = 'brand') DESC, "updatedAt" DESC LIMIT ${Math.floor(limit)}`,
        spaceId,
      );
      return rows.map(toBrief);
    },
    async listForSpace(
      spaceId: string,
      filter: "open" | "locked" | "superseded" | "all",
      botId?: string,
    ): Promise<Array<BriefRow & { botName: string | null }>> {
      const where =
        filter === "open"
          ? `AND b."state" = 'draft'`
          : filter === "locked"
            ? `AND b."state" IN ('locked_by_agent', 'locked_by_owner')`
            : filter === "superseded"
              ? `AND b."state" = 'superseded'`
              : "";
      const rows = await q<Record<string, unknown>>(
        `SELECT b.*, bot."name" AS "botName" FROM "briefs" b LEFT JOIN "bots" bot ON bot."id" = b."botId"
         WHERE b."spaceId" = $1 ${where} ${botId ? `AND b."botId" = $2` : ""}
         ORDER BY b."updatedAt" DESC LIMIT 200`,
        ...(botId ? [spaceId, botId] : [spaceId]),
      );
      return rows.map((row) => ({ ...toBrief(row), botName: (row.botName as string) ?? null }));
    },
    /** Briefs held by a change of direction (their expensive and outward steps wait). */
    async heldBy(changeId: string): Promise<BriefRow[]> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "briefs" WHERE "holdChangeId" = $1`,
        changeId,
      );
      return rows.map(toBrief);
    },

    // --- gate verdicts
    async gateOf(runId: string, seam: string): Promise<GateRow | undefined> {
      const rows = await q<GateRow>(
        `SELECT * FROM "brief_gates" WHERE "runId" = $1 AND "seam" = $2`,
        runId,
        seam,
      );
      return rows[0];
    },
    async gateOfMessage(sourceMessageId: string): Promise<GateRow | undefined> {
      const rows = await q<GateRow>(
        `SELECT * FROM "brief_gates" WHERE "sourceMessageId" = $1 AND "seam" = 'run_start'
         ORDER BY "createdAt" ASC LIMIT 1`,
        sourceMessageId,
      );
      return rows[0];
    },
    async insertGate(row: Omit<GateRow, "createdAt">): Promise<void> {
      await x(
        `INSERT INTO "brief_gates" ("id", "spaceId", "botId", "threadId", "runId", "seam", "sourceMessageId",
           "verdict", "basis", "soft", "effort", "taste", "outward", "confidence", "coveredByBriefId",
           "coveredByKey", "briefId", "ms")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         ON CONFLICT ("runId", "seam") DO NOTHING`,
        row.id,
        row.spaceId,
        row.botId,
        row.threadId,
        row.runId,
        row.seam,
        row.sourceMessageId,
        row.verdict,
        row.basis,
        row.soft,
        row.effort,
        row.taste,
        row.outward,
        row.confidence,
        row.coveredByBriefId,
        row.coveredByKey,
        row.briefId,
        row.ms,
      );
    },
    async setGateBrief(runId: string, briefId: string): Promise<void> {
      await x(
        `UPDATE "brief_gates" SET "briefId" = $2 WHERE "runId" = $1 AND "briefId" IS NULL`,
        runId,
        briefId,
      );
    },

    // --- direction changes
    async change(id: string): Promise<ChangeRow | undefined> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "direction_changes" WHERE "id" = $1`,
        id,
      );
      return rows[0] ? toChange(rows[0]) : undefined;
    },
    async changeOfMessage(sourceMessageId: string): Promise<ChangeRow | undefined> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "direction_changes" WHERE "sourceMessageId" = $1`,
        sourceMessageId,
      );
      return rows[0] ? toChange(rows[0]) : undefined;
    },
    /** false = this message's change is already recorded (another attempt of the same run). */
    async insertChange(
      row: Omit<
        ChangeRow,
        "createdAt" | "decidedAt" | "messageId" | "vaultPath" | "inboxItemId" | "decisionId"
      >,
    ): Promise<boolean> {
      const changed = await x(
        `INSERT INTO "direction_changes" ("id", "spaceId", "botId", "userId", "threadId", "runId",
           "sourceMessageId", "key", "statement", "previous", "replacedKey", "confidence", "items", "status",
           "scope", "scopeBotIds")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16::jsonb)
         ON CONFLICT ("sourceMessageId") DO NOTHING`,
        row.id,
        row.spaceId,
        row.botId,
        row.userId,
        row.threadId,
        row.runId,
        row.sourceMessageId,
        row.key,
        row.statement,
        row.previous,
        row.replacedKey,
        row.confidence,
        JSON.stringify(row.items),
        row.status,
        row.scope ?? "space",
        JSON.stringify(row.scopeBotIds ?? []),
      );
      return changed > 0;
    },
    async updateChange(
      id: string,
      patch: {
        messageId?: string;
        items?: StoredChangeItem[];
        status?: ChangeRow["status"];
        vaultPath?: string;
      },
      from?: ChangeRow["status"][],
    ): Promise<boolean> {
      const changed = await x(
        `UPDATE "direction_changes" SET
           "messageId" = COALESCE($2, "messageId"),
           "items" = COALESCE($3::jsonb, "items"),
           "status" = COALESCE($4, "status"),
           "vaultPath" = COALESCE($5, "vaultPath"),
           "decidedAt" = CASE WHEN $4::text IS NULL OR $4::text = 'pending' THEN "decidedAt" ELSE now() END,
           "updatedAt" = now()
         WHERE "id" = $1 AND ($6::text[] IS NULL OR "status" = ANY($6::text[]))`,
        id,
        patch.messageId ?? null,
        patch.items ? JSON.stringify(patch.items) : null,
        patch.status ?? null,
        patch.vaultPath ?? null,
        from ?? null,
      );
      return changed > 0;
    },
    /** The undecided (or dropped) change that lists this run among its affected work. */
    async changeHoldingRun(spaceId: string, runId: string): Promise<ChangeRow | undefined> {
      const rows = await q<Record<string, unknown>>(
        `SELECT * FROM "direction_changes" WHERE "spaceId" = $1 AND "status" <> 'undone'
           AND "items" @> $2::jsonb ORDER BY "createdAt" DESC LIMIT 1`,
        spaceId,
        JSON.stringify([{ type: "run", refId: runId }]),
      );
      return rows[0] ? toChange(rows[0]) : undefined;
    },

    /**
     * What the runs of a brief (and the helpers they started) have cost so far. With `since`
     * (live fix 1129d, D3) only what ran from then on: runs that started at or after it, their
     * minutes after it, the cost of runs still active after it.
     */
    async spent(runIds: readonly string[], since?: Date | null): Promise<BriefSpent> {
      if (!runIds.length) return { runs: 0, minutes: 0, costUsd: 0 };
      const rows = await q<{ runs: number; minutes: number; cost: number }>(
        `WITH r0 AS (
           SELECT "id", "startedAt", "completedAt", "status" FROM "runs"
           WHERE "id" = ANY($1::text[]) OR "delegatedFromRunId" = ANY($1::text[])
         ), r AS (
           SELECT "id", "completedAt", "status",
             CASE WHEN $2::timestamp IS NULL OR "startedAt" IS NULL THEN "startedAt"
                  ELSE GREATEST("startedAt", $2::timestamp) END AS "from",
             ($2::timestamp IS NULL OR "startedAt" >= $2::timestamp) AS "counts"
           FROM r0
           WHERE $2::timestamp IS NULL OR "completedAt" IS NULL OR "completedAt" > $2::timestamp
         )
         SELECT (SELECT count(*) FROM r WHERE "from" IS NOT NULL AND "counts")::int AS "runs",
           COALESCE((SELECT sum(EXTRACT(EPOCH FROM (COALESCE("completedAt", now()) - "from")) / 60.0)
                     FROM r WHERE "from" IS NOT NULL), 0)::float8 AS "minutes",
           COALESCE((SELECT sum(u."costUsd") FROM "usage_records" u WHERE u."runId" IN (SELECT "id" FROM r)), 0)::float8 AS "cost"`,
        [...runIds],
        since ?? null,
      );
      const row = rows[0];
      return {
        runs: Number(row?.runs ?? 0),
        minutes: Math.max(0, Math.round(Number(row?.minutes ?? 0) * 10) / 10),
        costUsd: Math.round(Number(row?.cost ?? 0) * 100) / 100,
      };
    },
  };
}
export type BriefStore = ReturnType<typeof createBriefStore>;
