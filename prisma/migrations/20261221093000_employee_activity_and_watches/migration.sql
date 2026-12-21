BEGIN;

ALTER TABLE "EmployeeMessage" ADD COLUMN language text NOT NULL DEFAULT 'en' CHECK (language IN ('en','ru','uz'));

ALTER TABLE "EmployeeSchedule"
  ADD COLUMN language text NOT NULL DEFAULT 'en' CHECK (language IN ('en','ru','uz')),
  ADD COLUMN watch text CHECK (watch IN ('open','today','overdue','my_open','my_today','my_overdue')),
  ADD COLUMN "watchDigest" text,
  ADD COLUMN "matchCount" integer,
  ADD COLUMN "checkedAt" timestamptz(3),
  ADD COLUMN "quietChecks" integer NOT NULL DEFAULT 0,
  ADD COLUMN "failedAt" timestamptz(3),
  ADD COLUMN "retryAt" timestamptz(3),
  ADD COLUMN "failureCount" integer NOT NULL DEFAULT 0;

-- Let a schedule row show when the last occurrence is holding up the next.
-- Schedule admission, including an immediately completed task check, already
-- updates the row. Later releases must also invalidate the settings window.
CREATE FUNCTION employee_schedule_released() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e text;
BEGIN
  SELECT t."employeeId" INTO e FROM "EmployeeMessage" m
    JOIN "EmployeeTopic" t ON t.id=m."topicId"
    WHERE m.id=NEW."messageId" AND m.role='schedule';
  IF e IS NOT NULL THEN PERFORM employee_inbox_changed(e,'schedules'); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER employee_schedule_release AFTER UPDATE OF status ON "EmployeeRun"
  FOR EACH ROW WHEN (NEW.status IN ('completed','cancelled','superseded') AND
    OLD.status NOT IN ('completed','cancelled','superseded'))
  EXECUTE FUNCTION employee_schedule_released();

-- Use the same transaction as the transition. This covers HTTP decisions,
-- worker replicas, and settings fences. Never journal a prompt, title, URL,
-- arbitrary result, payload, source text or the contents of an approval.
CREATE TABLE "EmployeeRunEvent" (
  id bigserial PRIMARY KEY,
  "runId" text NOT NULL REFERENCES "EmployeeRun"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "workId" text NOT NULL,
  event text NOT NULL,
  at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  reason text,
  "retryAt" timestamptz(3),
  attempt integer,
  model text
);
CREATE INDEX "EmployeeRunEvent_runId_id_idx" ON "EmployeeRunEvent" ("runId",id);

CREATE FUNCTION employee_work_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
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
    'MODEL_UNCONFIGURED','MODEL_UNAVAILABLE','MODEL_RESPONSE_INVALID','MODEL_JSON_INVALID',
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

CREATE TRIGGER employee_milestone AFTER INSERT OR UPDATE OF state,attempts,"runId",
  decision,"reviewedAt","artifactId" ON "EmployeeWork"
  FOR EACH ROW EXECUTE FUNCTION employee_work_milestone();

-- These transitions are separate from work approval. Dispatch is not proof
-- of acknowledgement. Only store the transition, never the payload or answer.
CREATE FUNCTION employee_interaction_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE milestone text;
BEGIN
  IF TG_OP='UPDATE' AND OLD.state=NEW.state THEN RETURN NULL; END IF;
  milestone:=CASE
    WHEN NEW.state='pending' THEN 'interaction_requested'
    WHEN NEW.state='authorized' AND NEW.kind='steer' THEN 'interaction_steer'
    WHEN NEW.state='authorized' AND NEW.disposition='accept' THEN 'interaction_accepted'
    WHEN NEW.state='authorized' AND NEW.disposition='decline' THEN 'interaction_declined'
    WHEN NEW.state='authorized' AND NEW.disposition='answer' THEN 'interaction_answer'
    WHEN NEW.state IN ('acknowledged','sent','expired','needs_verification','answered') THEN 'interaction_'||NEW.state
    ELSE NULL END;
  IF milestone IS NOT NULL THEN
    INSERT INTO "EmployeeRunEvent" ("runId","workId",event)
      SELECT "runId",id,milestone FROM "EmployeeWork" WHERE id=NEW."workId" AND kind='session';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER employee_interaction_event AFTER INSERT OR UPDATE OF state ON "EmployeeInteraction"
  FOR EACH ROW EXECUTE FUNCTION employee_interaction_milestone();

CREATE FUNCTION employee_stop_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "EmployeeRunEvent" ("runId","workId",event)
    SELECT NEW.id,id,CASE NEW.status WHEN 'stopping' THEN 'stop_requested'
      WHEN 'cancelled' THEN 'stop_confirmed' ELSE 'stop_unconfirmed' END
    FROM "EmployeeWork" WHERE "runId"=NEW.id AND kind='session' AND "artifactId" IS NOT NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER employee_stop_event AFTER UPDATE OF status ON "EmployeeRun"
  FOR EACH ROW WHEN (OLD.status<>NEW.status AND (NEW.status='stopping'
    OR (OLD.status='stopping' AND NEW.status IN ('cancelled','needs_verification'))))
  EXECUTE FUNCTION employee_stop_milestone();

-- Deadline revisions are independent of human task revisions. Reproject only
-- inboxes with task-check evidence for this task, including a lost assignment.
CREATE FUNCTION employee_task_check_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE task_id text; e text;
BEGIN
  IF TG_TABLE_NAME='Task' THEN task_id:=coalesce(NEW.id,OLD.id);
  ELSE task_id:=coalesce(NEW."taskId",OLD."taskId"); END IF;
  FOR e IN SELECT DISTINCT t."employeeId" FROM "EmployeeWork" w
    JOIN "EmployeeRun" r ON r.id=w."runId"
    JOIN "EmployeeTopic" t ON t.id=r."topicId"
    WHERE w."sourceRefs" @> jsonb_build_array(jsonb_build_object('type','task_check','id',task_id))
    ORDER BY t."employeeId"
  LOOP
    PERFORM employee_inbox_changed(e,'sources');
  END LOOP;
  RETURN NULL;
END $$;
CREATE INDEX employee_task_check_refs ON "EmployeeWork" USING gin ("sourceRefs" jsonb_path_ops);
CREATE TRIGGER inbox_task_check_title AFTER UPDATE OF title ON "Task"
  FOR EACH ROW EXECUTE FUNCTION employee_task_check_changed();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['TaskHumanState','TaskDeadline','TaskAssignee','TaskBoardEntry'] LOOP
    EXECUTE format('CREATE TRIGGER inbox_task_check AFTER INSERT OR DELETE OR UPDATE ON %I
      FOR EACH ROW EXECUTE FUNCTION employee_task_check_changed()',t);
  END LOOP;
END $$;
COMMIT;
