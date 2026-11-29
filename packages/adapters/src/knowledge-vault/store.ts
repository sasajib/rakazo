import { randomUUID } from "node:crypto";

/** The raw-SQL access the index needs; a Prisma client (tenant or system context) or a transaction. */
export interface KnowledgeSql {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $transaction?: unknown;
}

export interface IndexedNoteRow {
  id: string;
  path: string;
  title: string;
  size: number;
  mtime: Date;
  contentHash: string;
  chunkCount: number;
  missingEmbeddings: number;
  error: string | null;
  indexedAt: Date;
  /** Hash of the note-level text whose vector is stored (null = none yet). */
  embeddingHash: string | null;
}

export interface ChunkInput {
  position: number;
  heading: string;
  text: string;
  contentHash: string;
  /** pgvector text form ("[0.1,0.2,…]") or undefined when no vector could be had. */
  embedding: string | undefined;
}

export interface NoteInput {
  path: string;
  title: string;
  tags: string[];
  links: string[];
  headings: string[];
  size: number;
  mtime: Date;
  contentHash: string;
  error: string | null;
  /** The note-level vector (pgvector text form) and the hash of the text it was made from. */
  embedding?: string | undefined;
  embeddingHash?: string | undefined;
}

export interface ChunkHit {
  path: string;
  title: string;
  heading: string;
  text: string;
  score: number;
  /**
   * Word hits only: the share of the query this chunk holds (0-1), each query word weighted by
   * how rare it is in the vault (a word the vault lacks counts in full against the chunk); for a
   * title or heading close in spelling, that closeness.
   */
  coverage?: number;
  /** Word hits only: how rare the rarest query word in this chunk is (1 = in one chunk, 0 = in all). */
  rarity?: number;
}

export interface IndexStateRow {
  spaceId: string;
  lastPassAt: Date | null;
  lastPassMs: number | null;
  filesSeen: number;
  filesChanged: number;
  filesRemoved: number;
  chunks: number;
  lastError: string | null;
}

const WRITE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

export const vectorLiteral = (vector: readonly number[]) => `[${vector.join(",")}]`;

/** Escapes LIKE wildcards in a folder prefix. */
const likePrefix = (folder: string) => `${folder.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Search words as an OR query for to_tsquery: letters and digits only, so input cannot inject operators. */
export function orQuery(query: string): string {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{M}\p{N}]{2,}/gu) ?? [])].slice(
    0,
    24,
  );
  return words.join(" | ");
}

export function createKnowledgeStore(prisma: KnowledgeSql) {
  const sql = prisma;
  const inTransaction = async <T>(fn: (tx: KnowledgeSql) => Promise<T>): Promise<T> => {
    const transaction = prisma.$transaction as
      | ((fn: (tx: KnowledgeSql) => Promise<T>, options: unknown) => Promise<T>)
      | undefined;
    if (typeof transaction !== "function") return fn(prisma);
    return transaction.call(prisma, fn, WRITE_TRANSACTION_OPTIONS);
  };
  return {
    async listNotes(spaceId: string): Promise<IndexedNoteRow[]> {
      return sql.$queryRawUnsafe<IndexedNoteRow[]>(
        `SELECT "id","path","title","size","mtime","contentHash","chunkCount","missingEmbeddings","error","indexedAt",
                CASE WHEN "embedding" IS NULL THEN NULL ELSE "embeddingHash" END AS "embeddingHash"
           FROM "knowledge_notes" WHERE "spaceId" = $1 ORDER BY "path"`,
        spaceId,
      );
    },

    /** Vectors already computed for these chunk texts (any note the caller may read). */
    async embeddingsByHash(hashes: string[]): Promise<Map<string, string>> {
      if (!hashes.length) return new Map();
      const rows = await sql.$queryRawUnsafe<Array<{ contentHash: string; embedding: string }>>(
        `SELECT DISTINCT ON ("contentHash") "contentHash", "embedding"::text AS "embedding"
           FROM "knowledge_chunks" WHERE "contentHash" = ANY($1::text[]) AND "embedding" IS NOT NULL`,
        hashes,
      );
      return new Map(rows.map((row) => [row.contentHash, row.embedding]));
    },

    /** Note-level vectors already computed for these texts (by hash). */
    async noteEmbeddingsByHash(hashes: string[]): Promise<Map<string, string>> {
      if (!hashes.length) return new Map();
      const rows = await sql.$queryRawUnsafe<Array<{ embeddingHash: string; embedding: string }>>(
        `SELECT DISTINCT ON ("embeddingHash") "embeddingHash", "embedding"::text AS "embedding"
           FROM "knowledge_notes" WHERE "embeddingHash" = ANY($1::text[]) AND "embedding" IS NOT NULL`,
        hashes,
      );
      return new Map(rows.map((row) => [row.embeddingHash, row.embedding]));
    },

    /** The note and its chunks, replaced in one transaction. */
    async replaceNote(spaceId: string, note: NoteInput, chunks: ChunkInput[]): Promise<void> {
      const missing = chunks.filter((chunk) => !chunk.embedding).length;
      await inTransaction(async (tx) => {
        const [row] = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `INSERT INTO "knowledge_notes"
             ("id","spaceId","path","title","tags","links","headings","size","mtime","contentHash","chunkCount","missingEmbeddings","error","embedding","embeddingHash","indexedAt")
           VALUES ($1,$2,$3,$4,$5::text[],$6::text[],$7::text[],$8,$9,$10,$11,$12,$13,$14::vector,$15,CURRENT_TIMESTAMP)
           ON CONFLICT ("spaceId","path") DO UPDATE SET
             "title" = EXCLUDED."title", "tags" = EXCLUDED."tags", "links" = EXCLUDED."links",
             "headings" = EXCLUDED."headings", "size" = EXCLUDED."size", "mtime" = EXCLUDED."mtime",
             "contentHash" = EXCLUDED."contentHash", "chunkCount" = EXCLUDED."chunkCount",
             "missingEmbeddings" = EXCLUDED."missingEmbeddings", "error" = EXCLUDED."error",
             "embedding" = EXCLUDED."embedding", "embeddingHash" = EXCLUDED."embeddingHash",
             "indexedAt" = CURRENT_TIMESTAMP
           RETURNING "id"`,
          randomUUID(),
          spaceId,
          note.path,
          note.title,
          note.tags,
          note.links,
          note.headings,
          note.size,
          note.mtime,
          note.contentHash,
          chunks.length,
          missing,
          note.error,
          note.embedding ?? null,
          note.embedding ? (note.embeddingHash ?? null) : null,
        );
        if (!row) throw new Error("knowledge note upsert returned no row");
        await tx.$queryRawUnsafe(`DELETE FROM "knowledge_chunks" WHERE "noteId" = $1`, row.id);
        for (const chunk of chunks) {
          await tx.$queryRawUnsafe(
            `INSERT INTO "knowledge_chunks"
               ("id","spaceId","noteId","path","position","title","heading","text","contentHash","embedding")
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::vector)`,
            randomUUID(),
            spaceId,
            row.id,
            note.path,
            chunk.position,
            note.title,
            chunk.heading,
            chunk.text,
            chunk.contentHash,
            chunk.embedding ?? null,
          );
        }
      });
    },

    /** Same content, new file time: nothing to embed again. */
    async touchNote(spaceId: string, path: string, mtime: Date, size: number): Promise<void> {
      await sql.$queryRawUnsafe(
        `UPDATE "knowledge_notes" SET "mtime" = $3, "size" = $4, "indexedAt" = CURRENT_TIMESTAMP
          WHERE "spaceId" = $1 AND "path" = $2`,
        spaceId,
        path,
        mtime,
        size,
      );
    },

    async removeNotes(spaceId: string, paths: string[]): Promise<number> {
      if (!paths.length) return 0;
      const rows = await sql.$queryRawUnsafe<Array<{ id: string }>>(
        `DELETE FROM "knowledge_notes" WHERE "spaceId" = $1 AND "path" = ANY($2::text[]) RETURNING "id"`,
        spaceId,
        paths,
      );
      return rows.length;
    },

    /** One index pass per Space at a time, across processes: a lease row, taken when free or expired. */
    async claimPass(spaceId: string, holder: string, leaseMs: number): Promise<boolean> {
      const rows = await sql.$queryRawUnsafe<Array<{ spaceId: string }>>(
        `INSERT INTO "knowledge_index_state" ("spaceId","leaseUntil","leaseHolder","updatedAt")
           VALUES ($1, CURRENT_TIMESTAMP + ($3::int * interval '1 millisecond'), $2, CURRENT_TIMESTAMP)
         ON CONFLICT ("spaceId") DO UPDATE SET
           "leaseUntil" = EXCLUDED."leaseUntil", "leaseHolder" = EXCLUDED."leaseHolder", "updatedAt" = CURRENT_TIMESTAMP
         WHERE "knowledge_index_state"."leaseUntil" IS NULL
            OR "knowledge_index_state"."leaseUntil" < CURRENT_TIMESTAMP
            OR "knowledge_index_state"."leaseHolder" = EXCLUDED."leaseHolder"
         RETURNING "spaceId"`,
        spaceId,
        holder,
        leaseMs,
      );
      return rows.length > 0;
    },

    async finishPass(
      spaceId: string,
      holder: string,
      stats: {
        ms: number;
        filesSeen: number;
        filesChanged: number;
        filesRemoved: number;
        chunks: number;
        error: string | null;
      },
    ): Promise<void> {
      await sql.$queryRawUnsafe(
        `UPDATE "knowledge_index_state" SET
           "leaseUntil" = NULL, "leaseHolder" = NULL, "lastPassAt" = CURRENT_TIMESTAMP, "lastPassMs" = $3,
           "filesSeen" = $4, "filesChanged" = $5, "filesRemoved" = $6, "chunks" = $7, "lastError" = $8,
           "updatedAt" = CURRENT_TIMESTAMP
         WHERE "spaceId" = $1 AND ("leaseHolder" = $2 OR "leaseHolder" IS NULL)`,
        spaceId,
        holder,
        stats.ms,
        stats.filesSeen,
        stats.filesChanged,
        stats.filesRemoved,
        stats.chunks,
        stats.error,
      );
    },

    async indexState(spaceId: string): Promise<IndexStateRow | undefined> {
      const [row] = await sql.$queryRawUnsafe<IndexStateRow[]>(
        `SELECT "spaceId","lastPassAt","lastPassMs","filesSeen","filesChanged","filesRemoved","chunks","lastError"
           FROM "knowledge_index_state" WHERE "spaceId" = $1`,
        spaceId,
      );
      return row;
    },

    /** Totals for the owner's page. */
    async counts(
      spaceId: string,
    ): Promise<{ notes: number; chunks: number; missingEmbeddings: number; errors: number }> {
      const [row] = await sql.$queryRawUnsafe<
        Array<{ notes: number; chunks: number; missing: number; errors: number }>
      >(
        `SELECT count(*)::int AS "notes", coalesce(sum("chunkCount"), 0)::int AS "chunks",
                coalesce(sum("missingEmbeddings"), 0)::int AS "missing",
                count(*) FILTER (WHERE "error" IS NOT NULL)::int AS "errors"
           FROM "knowledge_notes" WHERE "spaceId" = $1`,
        spaceId,
      );
      return {
        notes: row?.notes ?? 0,
        chunks: row?.chunks ?? 0,
        missingEmbeddings: row?.missing ?? 0,
        errors: row?.errors ?? 0,
      };
    },

    /** Cosine similarity of the query to the note-level vector of these notes (a note without one is absent). */
    async noteSimilarities(
      spaceId: string,
      vector: string,
      paths: string[],
    ): Promise<Map<string, number>> {
      if (!paths.length) return new Map();
      const rows = await sql.$queryRawUnsafe<Array<{ path: string; score: number }>>(
        `SELECT "path", 1 - ("embedding" <=> $2::vector) AS "score"
           FROM "knowledge_notes"
          WHERE "spaceId" = $1 AND "path" = ANY($3::text[]) AND "embedding" IS NOT NULL`,
        spaceId,
        vector,
        paths,
      );
      return new Map(rows.map((row) => [row.path, Number(row.score)]));
    },

    /** Nearest chunks by cosine similarity (1 = same direction). */
    async vectorSearch(
      spaceId: string,
      vector: string,
      limit: number,
      folder?: string,
    ): Promise<ChunkHit[]> {
      const rows = await sql.$queryRawUnsafe<ChunkHit[]>(
        `SELECT "path","title","heading","text", 1 - ("embedding" <=> $2::vector) AS "score"
           FROM "knowledge_chunks"
          WHERE "spaceId" = $1 AND "embedding" IS NOT NULL AND ($4::text IS NULL OR "path" LIKE $4)
          ORDER BY "embedding" <=> $2::vector
          LIMIT $3`,
        spaceId,
        vector,
        limit,
        folder ? likePrefix(folder) : null,
      );
      return rows.map((row) => ({ ...row, score: Number(row.score) }));
    },

    /**
     * Chunks sharing words with the query (stemmed full text, any word) or close in title/heading
     * spelling. Each comes with its `coverage` of the query and the `rarity` of its rarest query
     * word (see `ChunkHit`), so the ranking can tell one shared common word from a real match.
     */
    async keywordSearch(
      spaceId: string,
      query: string,
      limit: number,
      folder?: string,
    ): Promise<ChunkHit[]> {
      const words = orQuery(query);
      const rows = await sql.$queryRawUnsafe<ChunkHit[]>(
        `WITH q AS (SELECT CASE WHEN $2 = '' THEN NULL ELSE to_tsquery('english', $2) END AS tsq),
         scope AS (
           SELECT count(*)::float8 AS n FROM "knowledge_chunks" k
            WHERE k."spaceId" = $1 AND ($5::text IS NULL OR k."path" LIKE $5)
         ),
         lex AS (
           SELECT to_tsquery('simple', l) AS lq
             FROM unnest(tsvector_to_array(to_tsvector('english', $6))) AS l
         ),
         df AS (
           SELECT lex.lq, (
             SELECT count(*)::float8 FROM "knowledge_chunks" k
              WHERE k."spaceId" = $1 AND ($5::text IS NULL OR k."path" LIKE $5) AND k."fts" @@ lex.lq
           ) AS df FROM lex
         ),
         term AS (
           SELECT df.lq, ln(1 + scope.n / (0.5 + df.df)) AS weight,
                  CASE WHEN df.df < 1 OR scope.n <= 1 THEN 1 ELSE ln(scope.n / df.df) / ln(scope.n) END AS rarity
             FROM df, scope
         ),
         total AS (SELECT coalesce(sum(weight), 0) AS weight FROM term),
         hit AS (
           SELECT c."path", c."title", c."heading", c."text",
                  coalesce(ts_rank_cd(c."fts", q.tsq), 0) AS "rank",
                  word_similarity($3, c."title" || ' ' || c."heading") AS "spelling",
                  (SELECT coalesce(sum(term.weight), 0) FROM term WHERE c."fts" @@ term.lq) AS "matched",
                  (SELECT max(term.rarity) FROM term WHERE c."fts" @@ term.lq) AS "rarity"
             FROM "knowledge_chunks" c, q
            WHERE c."spaceId" = $1 AND ($5::text IS NULL OR c."path" LIKE $5)
              AND ((q.tsq IS NOT NULL AND c."fts" @@ q.tsq) OR word_similarity($3, c."title" || ' ' || c."heading") >= 0.5)
         )
         SELECT hit."path", hit."title", hit."heading", hit."text",
                hit."rank" + 0.5 * hit."spelling" AS "score",
                greatest(
                  CASE WHEN total.weight > 0 THEN hit."matched" / total.weight ELSE 0 END,
                  CASE WHEN hit."spelling" >= 0.5 THEN hit."spelling" ELSE 0 END
                ) AS "coverage",
                CASE WHEN hit."spelling" >= 0.5 THEN 1 ELSE coalesce(hit."rarity", 0) END AS "rarity"
           FROM hit, total
          ORDER BY "coverage" DESC, "score" DESC
          LIMIT $4`,
        spaceId,
        words,
        query.slice(0, 200),
        limit,
        folder ? likePrefix(folder) : null,
        words.replaceAll(" | ", " "),
      );
      return rows.map((row) => ({
        ...row,
        score: Number(row.score),
        coverage: Number(row.coverage),
        rarity: Number(row.rarity),
      }));
    },

    /** The owner's page: notes with their index status, optionally filtered by words in path or title. */
    async browseNotes(
      spaceId: string,
      filter: string | undefined,
      limit: number,
    ): Promise<Array<IndexedNoteRow & { tags: string[]; links: string[] }>> {
      return sql.$queryRawUnsafe(
        `SELECT "id","path","title","size","mtime","contentHash","chunkCount","missingEmbeddings","error","indexedAt","tags","links"
           FROM "knowledge_notes"
          WHERE "spaceId" = $1 AND ($2::text IS NULL OR "path" ILIKE $2 OR "title" ILIKE $2)
          ORDER BY ("error" IS NULL), "path"
          LIMIT $3`,
        spaceId,
        filter ? `%${filter.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null,
        limit,
      );
    },
  };
}

export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>;
