-- Fork (FORK.md 1.54): "Waiting on you" items follow what they wait for. Additive and idempotent:
-- the previous release never reads the new columns and the trigger only closes inbox items that
-- the previous release would also show as closed.
--
-- owner_inbox_items."decisionBasis"  Why the decision judge left the question to him
--                                     (resolveDecision's basis: judge_timeout, flag, policy ...).
--                                     NULL = not read by the decision judge / filed before 1.54.
-- owner_inbox_items."recheckedAt"    When the re-check sweep last read the item against the newer
--                                     activity of its chats and work (NULL = never).
-- owner_inbox_items."recheckCount"   How often it was read (the sweep stops after a few readings).
ALTER TABLE "owner_inbox_items" ADD COLUMN IF NOT EXISTS "decisionBasis" TEXT;
ALTER TABLE "owner_inbox_items" ADD COLUMN IF NOT EXISTS "recheckedAt" TIMESTAMP(3);
ALTER TABLE "owner_inbox_items" ADD COLUMN IF NOT EXISTS "recheckCount" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "owner_inbox_items_work_item_idx" ON "owner_inbox_items"("workItemId") WHERE "state" = 'open';

-- An open inbox item linked to a work item is retired in the SAME transaction as the change that
-- takes the work out of the states that need him, whatever path changed it (a run's ending judge,
-- the agent's work_update, the pass following the agent's note, his own action on the Work page,
-- a queue removal or merge). No chat line and no push: only the row changes.
--   - kind 'work' (a stalled or "needs you" card about that very item): retired when the item
--     leaves 'stalled' / 'waiting_on_owner' for any other state (done, dropped, merged, working
--     again, open again);
--   - any other kind that names the work (a question or a prose ask whose run carried it):
--     retired when the work ends (done_told, done_untold, dropped), unless the run that asked is
--     the run that just ended the work (its question is a new one, judged by the re-check sweep)
--     or a run still waits on that question (its card is answered or retired by its own path);
--   - 'brief' and 'direction' items are left to their own feature (they wait on the brief).
-- Kill switch: `ALTER DATABASE <db> SET rakazo.inbox_work_retire = 'off'` (new connections).
CREATE OR REPLACE FUNCTION "work_items_retire_inbox"() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  ended boolean;
  reason text;
  wid text;
  wspace text;
  wstate text;
  wrun text;
BEGIN
  IF current_setting('rakazo.inbox_work_retire', true) = 'off' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    wid := OLD."id"; wspace := OLD."spaceId"; wstate := 'removed'; wrun := NULL;
    ended := true;
    reason := 'No longer waiting: the tracked work was removed.';
  ELSE
    IF NEW."state" IS NOT DISTINCT FROM OLD."state" THEN
      RETURN NULL;
    END IF;
    wid := NEW."id"; wspace := NEW."spaceId"; wstate := NEW."state"; wrun := NEW."runId";
    ended := NEW."state" IN ('done_told', 'done_untold', 'dropped');
    reason := CASE
      WHEN NEW."state" = 'done_told' THEN 'No longer waiting: the work is done and he was told.'
      WHEN NEW."state" = 'done_untold' THEN 'No longer waiting: the work is done.'
      WHEN NEW."state" = 'dropped' AND COALESCE(NEW."stateReason", '') LIKE 'merged into: %'
        THEN 'No longer waiting: the work was merged into another item.'
      WHEN NEW."state" = 'dropped' THEN 'No longer waiting: the work was dropped.'
      WHEN NEW."state" = 'waiting_on_agent' THEN 'No longer waiting on you: someone else holds the work now.'
      ELSE 'No longer waiting on you: the work is moving again.'
    END;
  END IF;
  UPDATE "owner_inbox_items" i
     SET "state" = 'retired',
         "retiredReason" = reason,
         "askers" = COALESCE((
           SELECT jsonb_agg(CASE WHEN a->>'state' = 'waiting'
                                 THEN jsonb_set(a, '{state}', '"retired"') ELSE a END)
             FROM jsonb_array_elements(i."askers") a), '[]'::jsonb),
         "updatedAt" = now()
   WHERE i."spaceId" = wspace
     AND i."state" = 'open'
     AND i."workItemId" = wid
     AND i."kind" NOT IN ('brief', 'direction')
     AND (
       (i."kind" = 'work' AND wstate NOT IN ('stalled', 'waiting_on_owner'))
       OR (i."kind" <> 'work' AND ended
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(i."askers") a
              WHERE a->>'state' = 'waiting'
                AND a->>'runId' IS NOT NULL
                AND (a->>'runId' = wrun
                     OR EXISTS (SELECT 1 FROM "runs" r
                                 WHERE r."id" = a->>'runId'
                                   AND r."status" IN ('waiting_input', 'waiting_takeover')))))
     );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "work_items_retire_inbox_update" ON "work_items";
CREATE TRIGGER "work_items_retire_inbox_update"
  AFTER UPDATE OF "state" ON "work_items"
  FOR EACH ROW EXECUTE FUNCTION "work_items_retire_inbox"();
DROP TRIGGER IF EXISTS "work_items_retire_inbox_delete" ON "work_items";
CREATE TRIGGER "work_items_retire_inbox_delete"
  AFTER DELETE ON "work_items"
  FOR EACH ROW EXECUTE FUNCTION "work_items_retire_inbox"();
