BEGIN;

-- Keep historical counters and legacy client fields. Zero means unmetered.
ALTER TABLE "ProjectEmployee" DROP CONSTRAINT "ProjectEmployee_check",
  ADD COLUMN autonomous BOOLEAN NOT NULL DEFAULT false,
  ALTER COLUMN "maxCalls" SET DEFAULT 0, ALTER COLUMN "dailyCalls" SET DEFAULT 0,
  ADD CHECK ("maxCalls" >= 0 AND "dailyCalls" >= 0 AND "spentToday" >= 0 AND revision > 0);
ALTER TABLE "EmployeeRun" DROP CONSTRAINT "EmployeeRun_check",
  ADD CHECK (revision > 0 AND calls >= 0 AND "limit" >= 0 AND status IN
    ('queued','running','waiting','blocked','completed','cancelled','superseded','stopping','needs_verification'));
ALTER TABLE "EmployeeSchedule" DROP CONSTRAINT "EmployeeSchedule_intervalMinutes_check",
  ADD CHECK ("intervalMinutes" IS NULL OR "intervalMinutes" >= 1);

UPDATE "ProjectEmployee" SET "maxCalls"=0, "dailyCalls"=0;
UPDATE "EmployeeRun" SET "limit"=0 WHERE status IN ('queued','running','waiting','blocked');

-- Release old waits only for current, unapplied work. Never replay shared
-- effects, refused actions or jobs stopped by a sponsor or a policy change.
WITH resumed AS (
  UPDATE "EmployeeWork" w SET state='queued', "dueAt"=now(), "updatedAt"=now(),
    fence=fence+1, result=NULL
  FROM "EmployeeRun" r JOIN "EmployeeTopic" t ON t.id=r."topicId"
    JOIN "ProjectEmployee" e ON e.id=t."employeeId"
  WHERE r.id=w."runId" AND r."policyRevision"=e.revision
    AND r.status IN ('queued','running','waiting','blocked')
    AND w.state IN ('blocked','queued') AND w."artifactId" IS NULL
    AND w.decision IS NULL AND w.result IN ('CALL_BUDGET_EXHAUSTED','DAILY_BUDGET_EXHAUSTED',
      'MODEL_UNAVAILABLE','MODEL_RATE_LIMITED','MODEL_RESPONSE_INVALID','MODEL_UNCONFIGURED')
  RETURNING w."runId"
)
UPDATE "EmployeeRun" SET status='queued',"updatedAt"=now()
WHERE status='blocked' AND id IN (SELECT "runId" FROM resumed);

CREATE INDEX employee_ready ON "EmployeeWork" ("dueAt","createdAt",id) WHERE state='queued';
CREATE INDEX employee_expired ON "EmployeeWork" ("leaseUntil") WHERE state='leased';
CREATE INDEX employee_stopping ON "EmployeeRun" ("updatedAt") WHERE status='stopping';
CREATE INDEX employee_schedule_occurrence ON "EmployeeMessage" (split_part("requestKey",':',3)) WHERE role='schedule';

-- Identical notifications in the same transaction are coalesced by Postgres.
-- Notifications carry no customer data. The queue is the source of truth.
CREATE FUNCTION notify_employee_ready() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('probox_employee_ready', '');
  RETURN NULL;
END $$;
CREATE TRIGGER employee_work_ready AFTER INSERT OR UPDATE OF state,"dueAt" ON "EmployeeWork"
  FOR EACH ROW WHEN (NEW.state='done' OR (NEW.state='queued' AND NEW."dueAt"<=clock_timestamp()))
  EXECUTE FUNCTION notify_employee_ready();
CREATE TRIGGER employee_resumed AFTER UPDATE OF paused ON "ProjectEmployee"
  FOR EACH ROW WHEN (OLD.paused AND NOT NEW.paused)
  EXECUTE FUNCTION notify_employee_ready();
COMMIT;
