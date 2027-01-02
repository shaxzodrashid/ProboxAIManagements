BEGIN;

-- Immediate claims must never be rounded up into the future. Explicit
-- retry/lease timestamps retain their normal millisecond precision.
ALTER TABLE "EmployeeIssueReport" ALTER COLUMN "dueAt"
  SET DEFAULT date_trunc('milliseconds', statement_timestamp());

CREATE INDEX "EmployeeIssueReport_messageId_idx" ON "EmployeeIssueReport"("messageId");

-- The message itself is immutable. Its link to a currently blocked step
-- expires as soon as that step changes, even when the next explanation is
-- still waiting on a provider. Notify delta readers about the previous row.
CREATE FUNCTION employee_issue_link_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mid text; eid text;
BEGIN
  IF TG_TABLE_NAME = 'EmployeeIssueReport' THEN
    mid := OLD."messageId";
  ELSE
    SELECT "messageId" INTO mid FROM "EmployeeIssueReport" WHERE "workId"=NEW.id;
  END IF;
  IF mid IS NULL THEN RETURN NULL; END IF;
  SELECT t."employeeId" INTO eid FROM "EmployeeMessage" m
    JOIN "EmployeeTopic" t ON t.id=m."topicId" WHERE m.id=mid;
  IF eid IS NOT NULL THEN PERFORM employee_inbox_changed(eid,'m:'||mid); END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER employee_issue_work_link
  AFTER UPDATE OF state,result ON "EmployeeWork" FOR EACH ROW
  WHEN ((OLD.state IN ('blocked','queued') OR NEW.state IN ('blocked','queued'))
    AND (OLD.state,OLD.result) IS DISTINCT FROM (NEW.state,NEW.result))
  EXECUTE FUNCTION employee_issue_link_changed();
CREATE TRIGGER employee_issue_report_link
  AFTER UPDATE OF generation,"messageId" ON "EmployeeIssueReport" FOR EACH ROW
  WHEN (OLD."messageId" IS NOT NULL AND
    (OLD.generation,OLD."messageId") IS DISTINCT FROM (NEW.generation,NEW."messageId"))
  EXECUTE FUNCTION employee_issue_link_changed();

-- One recovery per reported incident, even if a completed step enters and
-- leaves another state without any new failure.
CREATE OR REPLACE FUNCTION employee_issue_recovered() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "EmployeeIssueReport" SET phase='recovered', generation=generation+1,
    attempts=0, "dueAt"=CASE WHEN "messageId" IS NOT NULL
      THEN date_trunc('milliseconds', statement_timestamp()) END
    WHERE "workId"=NEW.id AND phase <> 'recovered';
  RETURN NEW;
END $$;
COMMIT;
