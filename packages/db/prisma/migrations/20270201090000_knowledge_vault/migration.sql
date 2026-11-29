-- Fork (1.44): the semantic index of the owner's knowledge vault (a folder of markdown notes mounted
-- at KNOWLEDGE_VAULT_PATH). Additive and idempotent: the previous release never reads these tables, so
-- it can be rolled back by redeploying the previous image. The files stay the source of truth; these
-- rows are rebuilt from them by the worker's index pass. Needs pgvector (memory ledger) and pg_trgm.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- One row per note per Space that gets the vault.
CREATE TABLE IF NOT EXISTS "knowledge_notes" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    -- Relative to the vault root, '/' separated, with the .md suffix.
    "path" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- [[wikilink]] targets as written (without alias or heading).
    "links" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "headings" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "size" INTEGER NOT NULL DEFAULT 0,
    "mtime" TIMESTAMP(3) NOT NULL,
    "contentHash" TEXT NOT NULL,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    -- Chunks still without a vector (embedding service down or slow); retried on the next pass.
    "missingEmbeddings" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    -- The note as a whole (title + opening text), so a long note's many sections cannot outrank a
    -- note that is about the question; and the hash of that text, so it is embedded once.
    "embedding" vector(1024),
    "embeddingHash" TEXT,
    "indexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_notes_pkey" PRIMARY KEY ("id")
);

-- A table made by an earlier build of this migration gets the two columns too.
ALTER TABLE "knowledge_notes" ADD COLUMN IF NOT EXISTS "embedding" vector(1024);
ALTER TABLE "knowledge_notes" ADD COLUMN IF NOT EXISTS "embeddingHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "knowledge_notes_spaceId_path_key" ON "knowledge_notes"("spaceId", "path");

-- One row per section (markdown heading) of a note, cut to a size cap.
CREATE TABLE IF NOT EXISTS "knowledge_chunks" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    -- The note's title again, so a chunk is found by it too.
    "title" TEXT NOT NULL DEFAULT '',
    -- The heading path, e.g. "Setup > Ports" (empty for text before the first heading).
    "heading" TEXT NOT NULL DEFAULT '',
    "text" TEXT NOT NULL,
    -- Hash of what was embedded (title, heading, text): an unchanged chunk keeps its vector.
    "contentHash" TEXT NOT NULL,
    "embedding" vector(1024),
    -- English stemming; words of other languages pass through unstemmed.
    "fts" tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english'::regconfig, coalesce("title", '') || ' ' || coalesce("heading", '')), 'A') ||
        setweight(to_tsvector('english'::regconfig, "text"), 'B')
    ) STORED,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_chunks_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "knowledge_chunks_noteId_idx" ON "knowledge_chunks"("noteId");
CREATE INDEX IF NOT EXISTS "knowledge_chunks_spaceId_idx" ON "knowledge_chunks"("spaceId");
CREATE INDEX IF NOT EXISTS "knowledge_chunks_contentHash_idx" ON "knowledge_chunks"("contentHash");
CREATE INDEX IF NOT EXISTS "knowledge_chunks_fts_idx" ON "knowledge_chunks" USING GIN ("fts");
CREATE INDEX IF NOT EXISTS "knowledge_chunks_heading_trgm_idx" ON "knowledge_chunks" USING GIN (("title" || ' ' || "heading") gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "knowledge_chunks_embedding_idx" ON "knowledge_chunks" USING hnsw ("embedding" vector_cosine_ops);

-- One row per Space: the last index pass, for the owner's page, and the pass lease (one indexer at a time).
CREATE TABLE IF NOT EXISTS "knowledge_index_state" (
    "spaceId" TEXT NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "leaseHolder" TEXT,
    "lastPassAt" TIMESTAMP(3),
    "lastPassMs" INTEGER,
    "filesSeen" INTEGER NOT NULL DEFAULT 0,
    "filesChanged" INTEGER NOT NULL DEFAULT 0,
    "filesRemoved" INTEGER NOT NULL DEFAULT 0,
    "chunks" INTEGER NOT NULL DEFAULT 0,
    -- A pass-level failure (vault folder missing, database error); per-note errors live on the note.
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_index_state_pkey" PRIMARY KEY ("spaceId")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_notes_spaceId_fkey') THEN
    ALTER TABLE "knowledge_notes" ADD CONSTRAINT "knowledge_notes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_chunks_spaceId_fkey') THEN
    ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_chunks_noteId_fkey') THEN
    ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "knowledge_notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_index_state_spaceId_fkey') THEN
    ALTER TABLE "knowledge_index_state" ADD CONSTRAINT "knowledge_index_state_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "knowledge_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "knowledge_chunks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "knowledge_index_state" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['knowledge_notes', 'knowledge_chunks', 'knowledge_index_state'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_system') THEN
      EXECUTE format('CREATE POLICY %I ON %I USING ((SELECT app_rls_bypass()))', t || '_system', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_tenant') THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))',
        t || '_tenant',
        t
      );
    END IF;
  END LOOP;
END $$;
