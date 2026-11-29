-- Fork (FORK.md 1.45): the work ledger. One row per piece of work the owner gave ("work_items"),
-- grouped into topics ("workstreams"), plus the stall watch's per-Space pass state
-- ("work_ledger_state"). Additive and idempotent: the previous release never reads these tables,
-- so it can be rolled back by redeploying the previous image. Needs pgvector (memory ledger).
--
-- Links to other 1129 tables are plain nullable TEXT columns with no constraint (decisionId,
-- inboxItemId, briefId), so the branches merge in any order. Agents, chats and messages are plain
-- ids too: a work item outlives a cleared chat or a deleted agent, it is the record he reads.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS "workstreams" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    -- now | next | parked | done | dropped
    "state" TEXT NOT NULL DEFAULT 'now',
    "stateReason" TEXT,
    "ownerBotId" TEXT,
    "nextStep" TEXT,
    -- nothing | owner | agent | outside
    "waitingOn" TEXT NOT NULL DEFAULT 'nothing',
    "lastProgressAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastProgressNote" TEXT,
    -- Of the title (bge-m3), for the shortlist the attach judge reads; and the hash of what was embedded.
    "embedding" vector(1024),
    "embeddingHash" TEXT,
    "briefId" TEXT,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workstreams_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "workstreams_spaceId_userId_state_idx" ON "workstreams"("spaceId", "userId", "state");

CREATE TABLE IF NOT EXISTS "work_items" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    -- The person who gave the work.
    "userId" TEXT NOT NULL,
    "threadId" TEXT,
    -- His message that gave it. Null for an item kept from an agent's own parked note.
    "sourceMessageId" TEXT,
    -- message | scratchpad | backfill
    "sourceKind" TEXT NOT NULL DEFAULT 'message',
    -- The agent's own item this one mirrors (an addition's open item, or a parked note).
    "scratchpadItemId" TEXT,
    "ownerBotId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    -- open | working | waiting_on_owner | waiting_on_agent | stalled | done_told | done_untold | dropped
    "state" TEXT NOT NULL DEFAULT 'open',
    "stateReason" TEXT,
    -- new_task | addition | replace
    "kind" TEXT NOT NULL DEFAULT 'new_task',
    -- How it was read as work: judge | route | unjudged (the judge did not answer; kept, asked again).
    "judgeBasis" TEXT NOT NULL DEFAULT 'judge',
    "judgeAttempts" INTEGER NOT NULL DEFAULT 0,
    -- The run that carries it now (the run his message started or was attached to, or its continuation).
    "runId" TEXT,
    -- [{ botId, runId, kind: agent|helper, title, state, at }]
    "delegations" JSONB NOT NULL DEFAULT '[]',
    "lastProgressAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastProgressNote" TEXT,
    "resultMessageId" TEXT,
    "resultArtifactIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "workstreamId" TEXT,
    "nudges" INTEGER NOT NULL DEFAULT 0,
    "lastNudgeAt" TIMESTAMP(3),
    "stalledAt" TIMESTAMP(3),
    -- When he was told about the stall (the digest line); null = still to tell.
    "stallToldAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "decisionId" TEXT,
    "inboxItemId" TEXT,
    "briefId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_items_pkey" PRIMARY KEY ("id")
);

-- One item per message of his, and one per mirrored agent note.
CREATE UNIQUE INDEX IF NOT EXISTS "work_items_sourceMessageId_key" ON "work_items"("sourceMessageId");
CREATE UNIQUE INDEX IF NOT EXISTS "work_items_scratchpadItemId_key" ON "work_items"("scratchpadItemId");
CREATE INDEX IF NOT EXISTS "work_items_spaceId_userId_state_idx" ON "work_items"("spaceId", "userId", "state");
CREATE INDEX IF NOT EXISTS "work_items_spaceId_ownerBotId_state_idx" ON "work_items"("spaceId", "ownerBotId", "state");
CREATE INDEX IF NOT EXISTS "work_items_threadId_state_idx" ON "work_items"("threadId", "state");
CREATE INDEX IF NOT EXISTS "work_items_runId_idx" ON "work_items"("runId");
CREATE INDEX IF NOT EXISTS "work_items_workstreamId_idx" ON "work_items"("workstreamId");
CREATE INDEX IF NOT EXISTS "work_items_state_lastProgressAt_idx" ON "work_items"("state", "lastProgressAt");

-- The stall watch's pass, one row per Space: a lease so one worker does it at a time.
CREATE TABLE IF NOT EXISTS "work_ledger_state" (
    "spaceId" TEXT NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "leaseHolder" TEXT,
    "lastPassAt" TIMESTAMP(3),
    "lastDigestAt" TIMESTAMP(3),
    "lastDigestMessageId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_ledger_state_pkey" PRIMARY KEY ("spaceId")
);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['workstreams', 'work_items', 'work_ledger_state'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_spaceId_fkey') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE', t, t || '_spaceId_fkey');
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_system') THEN
      EXECUTE format('CREATE POLICY %I ON %I USING ((SELECT app_rls_bypass()))', t || '_system', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_tenant') THEN
      EXECUTE format('CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))', t || '_tenant', t);
    END IF;
  END LOOP;
END $$;
