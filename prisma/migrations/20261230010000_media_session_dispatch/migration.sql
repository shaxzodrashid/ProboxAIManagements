-- Only a confirmed failure before the model turn may schedule another start.
-- Existing sessions have no retry scheduled, regardless of recoveryReason.
ALTER TABLE "ProboxAiSession"
  ADD COLUMN "startupRetries" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "startupRetryAt" TIMESTAMP(3);
