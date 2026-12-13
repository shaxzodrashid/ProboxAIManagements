BEGIN;

-- Existing manual and unattended settings retain their exact semantics.
ALTER TABLE "ProjectEmployee" ADD COLUMN "autoReview" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "ProjectEmployee_review_mode_check" CHECK (NOT ("autoReview" AND autonomous));

ALTER TABLE "EmployeeWork" ADD COLUMN "replacesWorkId" TEXT,
  ADD COLUMN "steeringClosed" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "EmployeeActionReview" (
  id TEXT PRIMARY KEY,
  "workId" TEXT NOT NULL REFERENCES "EmployeeWork"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "runId" TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  "policyRevision" INTEGER NOT NULL CHECK ("policyRevision" > 0),
  phase TEXT NOT NULL CHECK (phase IN ('task','assignment','checkpoint')),
  digest TEXT NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  model TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('allow','ask','deny')),
  risk TEXT NOT NULL CHECK (risk IN ('low','medium','high','unknown')),
  reason TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "EmployeeActionReview_workId_createdAt_idx" ON "EmployeeActionReview" ("workId","createdAt");
CREATE INDEX "employee_pending_routes" ON "EmployeeWork" ("runId","dueAt")
  WHERE kind='route' AND state IN ('queued','leased');
CREATE INDEX "employee_current_work" ON "EmployeeRun" ("createdAt" DESC,"topicId")
  WHERE lane='work' AND status IN ('queued','running','waiting','blocked');

COMMIT;
