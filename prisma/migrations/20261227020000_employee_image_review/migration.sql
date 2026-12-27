-- Existing approvals remain single-action decisions.
ALTER TABLE "EmployeeWork"
  ADD COLUMN "imageReviewId" TEXT,
  ADD COLUMN "imageApprovalHash" TEXT;
