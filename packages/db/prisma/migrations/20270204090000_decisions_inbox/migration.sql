-- Fork (FORK.md 1.46): decision rights, the decision log and the owner's inbox. Additive and
-- idempotent: the previous release never reads these tables, so it can be rolled back by
-- redeploying the previous image.
--
-- decision_policies     One row per Space: the classes whose rule differs from the default
--                       (decide_log / decide_notify / propose_default / must_ask). No row = defaults.
-- decisions             What was decided, by whom (agent / owner / default_on_timeout), with the
--                       alternatives, whether it can be taken back, and its reversal.
-- owner_inbox_items     What waits on the owner: a card in a chat or a question written as prose,
--                       merged across the agents that asked the same thing ("askers").
-- owner_inbox_state     Per Space: how far chats were scanned for cards, the last digest, the
--                       day of the last memory-check batch.
-- owner_digest_entries  Notices kept out of the phone (a relay, an acknowledgement, a decision
--                       made for him) until the next digest.
--
-- "workItemId" / "inboxItemId" / "decisionId" are plain nullable TEXT (no constraint): they name
-- rows of tables other branches own, so the branches merge in any order.
--
-- The vector columns need pgvector. Without the extension they are float arrays and the code that
-- reads them fails soft (no dedupe shortlist, no retrieval): items then stay separate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "decision_policies" (
    "spaceId" TEXT NOT NULL,
    "rows" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_policies_pkey" PRIMARY KEY ("spaceId")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'decisions' AND relkind = 'r') THEN
    EXECUTE format(
      'CREATE TABLE "decisions" (
         "id" TEXT NOT NULL,
         "spaceId" TEXT NOT NULL,
         "userId" TEXT NOT NULL,
         "botId" TEXT,
         "threadId" TEXT,
         "runId" TEXT,
         "messageId" TEXT,
         "decidedBy" TEXT NOT NULL,
         "class" TEXT,
         "rule" TEXT,
         "source" TEXT NOT NULL,
         "question" TEXT NOT NULL,
         "choice" TEXT NOT NULL,
         "reason" TEXT,
         "alternatives" JSONB NOT NULL DEFAULT ''[]''::jsonb,
         "reversible" BOOLEAN NOT NULL DEFAULT true,
         "status" TEXT NOT NULL DEFAULT ''active'',
         "reversedAt" TIMESTAMP(3),
         "reversalNote" TEXT,
         "standingKey" TEXT,
         "inboxItemId" TEXT,
         "workItemId" TEXT,
         "embedding" %s,
         "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         CONSTRAINT "decisions_pkey" PRIMARY KEY ("id"),
         CONSTRAINT "decisions_decided_by_check" CHECK ("decidedBy" IN (''agent'', ''owner'', ''default_on_timeout'')),
         CONSTRAINT "decisions_status_check" CHECK ("status" IN (''active'', ''reversed''))
       )',
      CASE WHEN EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
        THEN 'vector(1024)' ELSE 'DOUBLE PRECISION[]' END
    );
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "decisions_space_created_idx" ON "decisions"("spaceId", "createdAt");
CREATE INDEX IF NOT EXISTS "decisions_thread_bot_idx" ON "decisions"("threadId", "botId", "createdAt");
CREATE INDEX IF NOT EXISTS "decisions_run_idx" ON "decisions"("runId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'owner_inbox_items' AND relkind = 'r') THEN
    EXECUTE format(
      'CREATE TABLE "owner_inbox_items" (
         "id" TEXT NOT NULL,
         "spaceId" TEXT NOT NULL,
         "userId" TEXT NOT NULL,
         "state" TEXT NOT NULL DEFAULT ''open'',
         "kind" TEXT NOT NULL,
         "blockKind" TEXT NOT NULL DEFAULT ''ask'',
         "title" TEXT NOT NULL,
         "question" TEXT NOT NULL,
         "detail" TEXT,
         "options" JSONB NOT NULL DEFAULT ''[]''::jsonb,
         "recommended" TEXT,
         "rule" TEXT NOT NULL DEFAULT ''must_ask'',
         "class" TEXT,
         "deadlineAt" TIMESTAMP(3),
         "snoozedUntil" TIMESTAMP(3),
         "blocked" TEXT,
         "costOfDelay" TEXT NOT NULL DEFAULT ''medium'',
         "askers" JSONB NOT NULL DEFAULT ''[]''::jsonb,
         "answer" TEXT,
         "answeredAt" TIMESTAMP(3),
         "answeredVia" TEXT,
         "retiredReason" TEXT,
         "pushedAt" TIMESTAMP(3),
         "decisionId" TEXT,
         "workItemId" TEXT,
         "embedding" %s,
         "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         CONSTRAINT "owner_inbox_items_pkey" PRIMARY KEY ("id"),
         CONSTRAINT "owner_inbox_items_state_check" CHECK ("state" IN (''open'', ''answered'', ''defaulted'', ''retired''))
       )',
      CASE WHEN EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
        THEN 'vector(1024)' ELSE 'DOUBLE PRECISION[]' END
    );
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "owner_inbox_items_space_state_idx" ON "owner_inbox_items"("spaceId", "state", "createdAt");
CREATE INDEX IF NOT EXISTS "owner_inbox_items_deadline_idx" ON "owner_inbox_items"("state", "deadlineAt");
CREATE INDEX IF NOT EXISTS "owner_inbox_items_askers_idx" ON "owner_inbox_items" USING GIN ("askers" jsonb_path_ops);

CREATE TABLE IF NOT EXISTS "owner_inbox_state" (
    "spaceId" TEXT NOT NULL,
    "scannedThrough" TIMESTAMP(3),
    "lastDigestAt" TIMESTAMP(3),
    "lastDigestSlot" TEXT,
    "lastMemoryBatchDay" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "owner_inbox_state_pkey" PRIMARY KEY ("spaceId")
);

CREATE TABLE IF NOT EXISTS "owner_digest_entries" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT,
    "botId" TEXT,
    "threadId" TEXT,
    "runId" TEXT,
    "title" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "owner_digest_entries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "owner_digest_entries_pending_idx" ON "owner_digest_entries"("spaceId", "sentAt", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'decision_policies_spaceId_fkey') THEN
    ALTER TABLE "decision_policies" ADD CONSTRAINT "decision_policies_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'decisions_spaceId_fkey') THEN
    ALTER TABLE "decisions" ADD CONSTRAINT "decisions_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'owner_inbox_items_spaceId_fkey') THEN
    ALTER TABLE "owner_inbox_items" ADD CONSTRAINT "owner_inbox_items_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'owner_inbox_state_spaceId_fkey') THEN
    ALTER TABLE "owner_inbox_state" ADD CONSTRAINT "owner_inbox_state_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'owner_digest_entries_spaceId_fkey') THEN
    ALTER TABLE "owner_digest_entries" ADD CONSTRAINT "owner_digest_entries_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "decision_policies" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'decision_policies' AND policyname = 'decision_policies_system') THEN
    CREATE POLICY decision_policies_system ON "decision_policies" USING ((SELECT app_rls_bypass()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'decision_policies' AND policyname = 'decision_policies_tenant') THEN
    CREATE POLICY decision_policies_tenant ON "decision_policies"
      USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
  END IF;
END $$;

ALTER TABLE "decisions" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'decisions' AND policyname = 'decisions_system') THEN
    CREATE POLICY decisions_system ON "decisions" USING ((SELECT app_rls_bypass()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'decisions' AND policyname = 'decisions_tenant') THEN
    CREATE POLICY decisions_tenant ON "decisions"
      USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
  END IF;
END $$;

ALTER TABLE "owner_inbox_items" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_inbox_items' AND policyname = 'owner_inbox_items_system') THEN
    CREATE POLICY owner_inbox_items_system ON "owner_inbox_items" USING ((SELECT app_rls_bypass()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_inbox_items' AND policyname = 'owner_inbox_items_tenant') THEN
    CREATE POLICY owner_inbox_items_tenant ON "owner_inbox_items"
      USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
  END IF;
END $$;

ALTER TABLE "owner_inbox_state" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_inbox_state' AND policyname = 'owner_inbox_state_system') THEN
    CREATE POLICY owner_inbox_state_system ON "owner_inbox_state" USING ((SELECT app_rls_bypass()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_inbox_state' AND policyname = 'owner_inbox_state_tenant') THEN
    CREATE POLICY owner_inbox_state_tenant ON "owner_inbox_state"
      USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
  END IF;
END $$;

ALTER TABLE "owner_digest_entries" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_digest_entries' AND policyname = 'owner_digest_entries_system') THEN
    CREATE POLICY owner_digest_entries_system ON "owner_digest_entries" USING ((SELECT app_rls_bypass()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'owner_digest_entries' AND policyname = 'owner_digest_entries_tenant') THEN
    CREATE POLICY owner_digest_entries_tenant ON "owner_digest_entries"
      USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
  END IF;
END $$;
