-- Fork (FORK.md 1.47): the Files library over the existing artifacts table.
-- Additive and idempotent. The table already has row security (ROW_SECURITY_MODELS: Artifact);
-- new columns inherit its policies.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "messageId" TEXT;
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "workItemId" TEXT;
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "sourcePath" TEXT;
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "origin" TEXT;
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "linkOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "previewKey" TEXT;

CREATE INDEX IF NOT EXISTS "artifacts_spaceId_createdAt_idx" ON "artifacts"("spaceId", "createdAt");
CREATE INDEX IF NOT EXISTS "artifacts_messageId_idx" ON "artifacts"("messageId");
CREATE INDEX IF NOT EXISTS "artifacts_spaceId_workItemId_idx" ON "artifacts"("spaceId", "workItemId");
