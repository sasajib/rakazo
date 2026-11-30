-- Fork (FORK.md 1.62, live 1130c N1): a change of direction with no affected work that his words
-- make one agent's (or a few named agents') own decision is written to those agents' own standing
-- orders, not to the Space's STANDING.md or the vault. The row says where it went, so a resumed run
-- and "not a change of direction" act on the same place. Additive and idempotent; rows from before
-- keep 'space' (where they were written).
ALTER TABLE "direction_changes" ADD COLUMN IF NOT EXISTS "scope" TEXT NOT NULL DEFAULT 'space';
ALTER TABLE "direction_changes" ADD COLUMN IF NOT EXISTS "scopeBotIds" JSONB NOT NULL DEFAULT '[]'::jsonb;
