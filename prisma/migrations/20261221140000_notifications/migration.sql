BEGIN;

-- Older schema-only rows have no recipient scope or due date. Never replay them.
ALTER TABLE "NotificationDelivery"
  ADD COLUMN "workspaceId" text,
  ADD COLUMN "dedupeKey" text,
  ADD COLUMN "channel" text,
  ADD COLUMN "dueAt" timestamptz(3),
  ADD COLUMN "readAt" timestamptz(3),
  ADD COLUMN "failureCode" text;
CREATE UNIQUE INDEX "NotificationDelivery_userId_eventType_dedupeKey_key"
  ON "NotificationDelivery" ("userId","eventType","dedupeKey");
CREATE INDEX "NotificationDelivery_userId_workspaceId_createdAt_id_idx"
  ON "NotificationDelivery" ("userId","workspaceId","createdAt",id);
CREATE INDEX "NotificationDelivery_status_dueAt_idx" ON "NotificationDelivery" (status,"dueAt");

-- Reuse the authenticated browser transport. Account subscriptions have no project.
ALTER TABLE "EmployeeSocketTicket" ALTER COLUMN "projectId" DROP NOT NULL,
  ADD CONSTRAINT "ticket_scope" CHECK (("projectId" IS NULL) = (view = 'notifications'));

CREATE FUNCTION notification_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('probox_notifications', coalesce(NEW."userId",OLD."userId"));
  RETURN NULL;
END $$;
CREATE TRIGGER notification_event AFTER INSERT OR DELETE OR UPDATE OF "readAt", status
  ON "NotificationDelivery" FOR EACH ROW EXECUTE FUNCTION notification_changed();

-- Withdraw stale decisions and blockers from connected clients even when the
-- same transaction has no new alert. HTTP reads always recheck the source.
CREATE FUNCTION agent_notification_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_id text; recipient text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ProjectEmployee' THEN
      PERFORM pg_notify('probox_notifications', NEW."ownerId");
      RETURN NULL;
    WHEN 'Project' THEN
      PERFORM pg_notify('probox_notifications', "ownerId")
        FROM "ProjectEmployee" WHERE "projectId"=NEW.id;
      RETURN NULL;
    WHEN 'EmployeeRun' THEN run_id := OLD.id;
    WHEN 'EmployeeWork' THEN run_id := OLD."runId";
    WHEN 'EmployeeInteraction' THEN
      SELECT "runId" INTO run_id FROM "EmployeeWork" WHERE id=OLD."workId";
  END CASE;
  SELECT e."ownerId" INTO recipient FROM "EmployeeRun" r
    JOIN "EmployeeTopic" t ON t.id=r."topicId"
    JOIN "ProjectEmployee" e ON e.id=t."employeeId" WHERE r.id=run_id;
  IF recipient IS NOT NULL THEN PERFORM pg_notify('probox_notifications',recipient); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER notification_agent AFTER UPDATE OF name,paused,revision ON "ProjectEmployee"
  FOR EACH ROW EXECUTE FUNCTION agent_notification_changed();
CREATE TRIGGER notification_project AFTER UPDATE OF name,status,"archivedAt" ON "Project"
  FOR EACH ROW EXECUTE FUNCTION agent_notification_changed();
CREATE TRIGGER notification_review AFTER UPDATE OF state,fence,"runId" ON "EmployeeWork"
  FOR EACH ROW WHEN (OLD.state='review') EXECUTE FUNCTION agent_notification_changed();
CREATE TRIGGER notification_blocker AFTER UPDATE OF status ON "EmployeeRun"
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND
    (OLD.status='blocked' OR NEW.status IN ('cancelled','superseded','stopping')))
  EXECUTE FUNCTION agent_notification_changed();
CREATE TRIGGER notification_interaction AFTER UPDATE OF state ON "EmployeeInteraction"
  FOR EACH ROW WHEN (OLD.state='pending') EXECUTE FUNCTION agent_notification_changed();
COMMIT;
