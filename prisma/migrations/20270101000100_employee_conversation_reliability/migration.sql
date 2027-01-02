BEGIN;

-- A waiting step can retain its proposal and decision without repeated
-- lease claims. Resolution is checked by primary key in the claim query.
ALTER TABLE "EmployeeWork" ADD COLUMN "heldForReplyId" TEXT;

-- The queue trigger compares against clock_timestamp() before commit.
-- Rounding an immediate insert up to the next millisecond can suppress
-- its NOTIFY until the periodic sweep. Only truncate the database default,
-- leaving explicit wait steps and provider retry deadlines untouched.
ALTER TABLE "EmployeeWork" ALTER COLUMN "dueAt"
  SET DEFAULT date_trunc('milliseconds', CURRENT_TIMESTAMP);

-- Cancelling an unresolved instruction may release a parked proposal.
-- Dispatch rechecks the original instruction, approvals and all other holds.
CREATE TRIGGER employee_pending_reply_released
  AFTER UPDATE OF state,kind ON "EmployeeWork"
  FOR EACH ROW WHEN (OLD.kind='route' AND OLD.state IN ('queued','leased','blocked')
    AND (NEW.state IN ('cancelled','superseded') OR (NEW.kind<>'route' AND NEW.state='blocked')))
  EXECUTE FUNCTION notify_employee_ready();

CREATE TABLE "EmployeeModelCooldown" (
  "employeeId" TEXT NOT NULL REFERENCES "ProjectEmployee"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  model TEXT NOT NULL,
  "until" TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY ("employeeId", model)
);

CREATE OR REPLACE FUNCTION employee_work_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  milestone text;
  failure text;
BEGIN
  -- Ignore lease renewal, routine Session polling and repeated configuration
  -- checks. Attempts are recorded at reservation, never inferred from a lease.
  IF TG_OP='UPDATE' AND NEW."runId"<>OLD."runId" THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event)
      VALUES (NEW."runId",NEW.id,'carried');
    RETURN NULL;
  END IF;
  IF TG_OP='UPDATE' AND NEW.attempts>OLD.attempts THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event,attempt,model)
      VALUES (NEW."runId",NEW.id,'attempt',NEW.attempts,NEW.model);
  END IF;
  IF NEW."reviewedAt" IS NOT NULL AND
     (TG_OP='INSERT' OR (OLD.decision,OLD."reviewedAt") IS DISTINCT FROM (NEW.decision,NEW."reviewedAt"))
     AND NEW.decision IN ('answer','approve','deny','auto_review','auto_denied','delegated') THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event)
      VALUES (NEW."runId",NEW.id,NEW.decision);
  END IF;
  IF TG_OP='UPDATE' AND NEW.kind='session' AND NEW."artifactId" IS NOT NULL AND OLD."artifactId" IS NULL THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event)
      VALUES (NEW."runId",NEW.id,'session_linked');
  END IF;
  IF TG_OP='UPDATE' AND NEW.state=OLD.state THEN RETURN NULL; END IF;
  IF NEW.state IN ('blocked','denied','queued') AND NEW.result IN (
    'GOAL_CHANGED','MODEL_UNCONFIGURED','MODEL_UNAVAILABLE','MODEL_RESPONSE_INVALID','MODEL_JSON_INVALID',
    'MODEL_PLAN_INVALID','MODEL_OUTPUT_TRUNCATED','MODEL_OUTPUT_TOO_LONG','MODEL_AUTH_FAILED',
    'MODEL_RATE_LIMITED','MODEL_REQUEST_REJECTED','MODEL_REFUSED','SESSION_NEEDS_VERIFICATION',
    'SESSION_SELECTION_UNAVAILABLE','SESSION_OUTPUT_MISSING','AUTHORITY_CHANGED','SOURCE_CHANGED',
    'DEPENDENCY_UNAVAILABLE','DEPENDENCY_CHANGED','CAPABILITY_NOT_DELEGATED','MANDATE_CHANGED',
    'BROWSER_UNAVAILABLE','BROWSER_PAGE_UNAVAILABLE','OWNER_BROWSER_LINK_REQUIRED',
    'CALL_BUDGET_EXHAUSTED','DAILY_BUDGET_EXHAUSTED','SESSION_ASSIGNMENT_CHANGED',
    'OWNER_DESIGN_LINK_REQUIRED','EMPLOYEE_EXECUTOR_UNAVAILABLE','TASK_BOARD_UNAVAILABLE',
    'TASK_TARGET_CHANGED','DELIVERABLE_NOT_PLANNED','REPEATED_PLAN','INVALID_DOCUMENT',
    'ATTACHMENT_INPUT_REJECTED','ATTACHMENT_STORAGE_FULL','SCHEDULE_EXPIRED','SCHEDULE_REQUIRES_OWNER',
    'PRIOR_EFFECT_REQUIRES_RECONCILIATION','TASK_CHECK_UNAVAILABLE'
  ) THEN failure:=NEW.result; END IF;
  -- Prose is evidence-gated. Only the validated category may enter activity.
  IF NEW.state='blocked' AND NEW.target->>'blockReason' IN
    ('RESOURCE_NOT_FOUND','PREREQUISITE_MISSING','DELIVERY_UNVERIFIED') THEN
    failure:=NEW.target->>'blockReason';
  END IF;
  IF TG_OP='UPDATE' AND NEW.state='queued' AND OLD.state='blocked' THEN
    milestone:='resumed';
  ELSIF TG_OP='UPDATE' AND NEW.state='queued' AND failure IS NOT NULL AND NEW.result IS DISTINCT FROM OLD.result THEN
    milestone:='retry';
  ELSIF NEW.state IN ('review','blocked','done','denied','cancelled','superseded')
    AND NOT (NEW.kind='route' AND NEW.state='done')
    AND NOT (NEW.state='denied' AND NEW.decision IS NOT DISTINCT FROM 'deny')
    AND NOT (NEW.state='denied' AND NEW.decision IS NOT DISTINCT FROM 'auto_denied')
    AND NOT (NEW.state='done' AND NEW.kind='question') THEN
    milestone:=NEW.state;
  END IF;
  IF milestone IS NOT NULL THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event,reason,"retryAt")
      VALUES (NEW."runId",NEW.id,milestone,failure,
        CASE WHEN milestone='retry' THEN NEW."dueAt" END);
  END IF;
  RETURN NULL;
END $$;

COMMIT;
