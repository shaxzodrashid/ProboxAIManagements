-- A failure can survive an unavailable model. Queue metadata never contains
-- prompts, provider responses, paths, or native error text.
CREATE TABLE "EmployeeIssueReport" (
  "workId" TEXT PRIMARY KEY REFERENCES "EmployeeWork"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "phase" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "reportedGeneration" INTEGER NOT NULL DEFAULT 0,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "dueAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,
  "messageId" TEXT,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "EmployeeIssueReport_dueAt_idx" ON "EmployeeIssueReport"("dueAt");

-- Catch all native completion paths, including ones outside the model worker.
CREATE FUNCTION employee_issue_recovered() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "EmployeeIssueReport" SET phase='recovered', generation=generation+1,
    attempts=0, "dueAt"=CASE WHEN "messageId" IS NOT NULL THEN statement_timestamp() END
    WHERE "workId"=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_issue_recovered AFTER UPDATE OF state ON "EmployeeWork"
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='done')
  EXECUTE FUNCTION employee_issue_recovered();

ALTER TABLE "EmployeeMessage" ADD COLUMN "editRevision" INTEGER NOT NULL DEFAULT 0;
