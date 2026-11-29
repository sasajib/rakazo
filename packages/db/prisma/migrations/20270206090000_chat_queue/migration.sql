-- Fork (FORK.md 1.48, the chat work queue). Additive: the previous release ignores the new columns,
-- so it can be rolled back by redeploying the previous image. No new table: a queue item is a read
-- model over runs (waiting chat tasks) and steering_messages (additions not read yet).
--
-- "runs"."queueOrder": where a waiting chat task stands in its chat's line after the person
-- arranged it (reorder, run now). Null = by creation time, which sorts after every arranged one.
-- "runs"."queueHeld": the message was sent as "add to queue": the task starts when no other task of
-- the chat is at work, instead of beside the work in flight.
-- "runs"."queueSourceMessageIds": the person's messages a merged task answers, in order (its
-- replies quote them all). Empty for a task of one message ("sourceMessageId").
-- "messages"."queueState": what the queue did to a person's message that stays in the chat:
-- 'edited' (its waiting task now runs other text), 'removed' (it will not run), 'merged'.
-- "threads"."chatTasksSerial": the person asked for this chat's tasks one at a time, in order.
--
-- Idempotent, like the fork's other migrations, so a rebased branch can re-run it safely.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "queueOrder" DOUBLE PRECISION;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "queueHeld" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "queueSourceMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "queueState" TEXT;
ALTER TABLE "threads" ADD COLUMN IF NOT EXISTS "chatTasksSerial" BOOLEAN NOT NULL DEFAULT false;
