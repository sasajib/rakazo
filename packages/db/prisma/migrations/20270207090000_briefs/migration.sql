-- Fork (FORK.md 1.49): brief lock. Additive and idempotent: the previous release never reads these
-- tables, so it can be rolled back by redeploying the previous image.
--
-- briefs             One row per brief version: the locked statement of what a larger piece of work
--                    must be (goal, audience, must-haves, must-not, references, acceptance points,
--                    budget, open taste questions), its state and stage, the cheap directions shown
--                    first and the owner's pick. kind 'brand' = a brand kit that covers later work.
-- brief_gates        One row per brief-gate verdict (none / self_brief / owner_brief), per run and
--                    seam, so a resumed run is not judged twice and gates can be counted.
-- direction_changes  One row per change of direction read from the owner's words: the standing
--                    decision written, what it replaced, the affected work and his choice per item.
--
-- workItemId / inboxItemId / decisionId are plain nullable TEXT (no foreign key): they are wired to
-- the work ledger, the owner inbox and the decision log when those branches are integrated.

CREATE TABLE IF NOT EXISTS "briefs" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "runId" TEXT,
    "sourceMessageId" TEXT,
    "messageId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'work',
    "title" TEXT NOT NULL,
    "goal" TEXT NOT NULL DEFAULT '',
    "audience" TEXT NOT NULL DEFAULT '',
    "mustHaves" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "mustNot" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "references" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "acceptance" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "budget" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "budgetExtra" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "questions" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "state" TEXT NOT NULL DEFAULT 'draft',
    "stage" TEXT NOT NULL DEFAULT 'brief',
    "gate" TEXT NOT NULL DEFAULT 'manual',
    "version" INTEGER NOT NULL DEFAULT 1,
    "revisesId" TEXT,
    "supersededById" TEXT,
    "skipped" BOOLEAN NOT NULL DEFAULT false,
    "directions" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "recommendedDirection" TEXT,
    "directionsMessageId" TEXT,
    "pickedDirection" TEXT,
    "ownerReference" TEXT,
    "results" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "reliesOn" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "runIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "budgetMessageId" TEXT,
    "budgetAskedAt" TIMESTAMP(3),
    "budgetStoppedAt" TIMESTAMP(3),
    "holdChangeId" TEXT,
    "vaultPath" TEXT,
    "workItemId" TEXT,
    "inboxItemId" TEXT,
    "decisionId" TEXT,
    "lockedAt" TIMESTAMP(3),
    "lockedVia" TEXT,
    "draftBuiltAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "briefs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "briefs_kind_check" CHECK ("kind" IN ('work', 'brand')),
    CONSTRAINT "briefs_state_check" CHECK ("state" IN ('draft', 'locked_by_agent', 'locked_by_owner', 'superseded')),
    CONSTRAINT "briefs_stage_check" CHECK ("stage" IN ('brief', 'options', 'production', 'done'))
);
-- Integration 1129: set when the work was built in the same turn, before the owner locked the brief
-- (the result is then shown to him as a draft, with the brief card).
ALTER TABLE "briefs" ADD COLUMN IF NOT EXISTS "draftBuiltAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "briefs_thread_idx" ON "briefs"("threadId", "botId", "createdAt");
CREATE INDEX IF NOT EXISTS "briefs_space_state_idx" ON "briefs"("spaceId", "state", "updatedAt");

CREATE TABLE IF NOT EXISTS "brief_gates" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "seam" TEXT NOT NULL,
    "sourceMessageId" TEXT,
    "verdict" TEXT NOT NULL,
    "basis" TEXT NOT NULL,
    "soft" BOOLEAN NOT NULL DEFAULT false,
    "effort" TEXT,
    "taste" TEXT,
    "outward" BOOLEAN,
    "confidence" DOUBLE PRECISION,
    "coveredByBriefId" TEXT,
    "coveredByKey" TEXT,
    "briefId" TEXT,
    "ms" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brief_gates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "brief_gates_verdict_check" CHECK ("verdict" IN ('none', 'self_brief', 'owner_brief'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "brief_gates_run_seam_key" ON "brief_gates"("runId", "seam");
CREATE INDEX IF NOT EXISTS "brief_gates_source_idx" ON "brief_gates"("sourceMessageId");
CREATE INDEX IF NOT EXISTS "brief_gates_space_idx" ON "brief_gates"("spaceId", "createdAt");

CREATE TABLE IF NOT EXISTS "direction_changes" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "runId" TEXT,
    "sourceMessageId" TEXT,
    "messageId" TEXT,
    "key" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "previous" TEXT,
    "replacedKey" TEXT,
    "confidence" DOUBLE PRECISION,
    "items" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "vaultPath" TEXT,
    "inboxItemId" TEXT,
    "decisionId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "direction_changes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "direction_changes_status_check" CHECK ("status" IN ('pending', 'decided', 'undone'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "direction_changes_source_key" ON "direction_changes"("sourceMessageId");
CREATE INDEX IF NOT EXISTS "direction_changes_space_idx" ON "direction_changes"("spaceId", "createdAt");

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['briefs', 'brief_gates', 'direction_changes']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_spaceId_fkey') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE', t, t || '_spaceId_fkey');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_botId_fkey') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE', t, t || '_botId_fkey');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_threadId_fkey') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE', t, t || '_threadId_fkey');
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_tenant') THEN
      EXECUTE format('CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))', t || '_tenant', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = t || '_system') THEN
      EXECUTE format('CREATE POLICY %I ON %I USING ((SELECT app_rls_bypass()))', t || '_system', t);
    END IF;
  END LOOP;
END $$;
