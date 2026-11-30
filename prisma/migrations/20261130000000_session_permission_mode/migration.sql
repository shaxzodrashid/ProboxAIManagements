ALTER TABLE "ProboxAiSession"
  ADD COLUMN "permissionMode" VARCHAR(32),
  ADD CONSTRAINT "ProboxAiSession_permissionMode_check"
    CHECK ("permissionMode" IN ('ask-for-approval', 'approve-for-me', 'full-access'));
