-- Live fix 1129d (D3): a brief's budget counts the runs that started from this mark on (its lock, the
-- owner's skip, his pick of a direction). The run that wrote the brief is not the brief's work.
-- Additive and idempotent. Rows from before keep NULL: their lock time is used, or every run counts.
ALTER TABLE "briefs" ADD COLUMN IF NOT EXISTS "budgetFrom" TIMESTAMP(3);
