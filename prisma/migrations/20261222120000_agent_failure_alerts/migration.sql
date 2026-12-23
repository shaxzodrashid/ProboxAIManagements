BEGIN;

-- A sibling may still be running when a failed step is resumed. The run
-- status alone cannot tell a connected owner to withdraw the old alert.
CREATE TRIGGER notification_failure_resolved
  AFTER UPDATE OF state, result ON "EmployeeWork"
  FOR EACH ROW WHEN (
    (OLD.state IN ('blocked','denied') AND NEW.state IS DISTINCT FROM OLD.state)
    OR (OLD.state IN ('queued','leased') AND OLD.result IS NOT NULL
      AND (NEW.state NOT IN ('queued','leased') OR NEW.result IS NULL))
  ) EXECUTE FUNCTION agent_notification_changed();

CREATE FUNCTION agent_schedule_notification_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('probox_notifications', "ownerId") FROM "ProjectEmployee" WHERE id=OLD."employeeId";
  RETURN NULL;
END $$;
CREATE TRIGGER notification_schedule_recovered
  AFTER UPDATE OF enabled, "failureCount", "nextAt" ON "EmployeeSchedule"
  FOR EACH ROW WHEN (OLD."failureCount" > 0 AND
    (NOT NEW.enabled OR NEW."failureCount" = 0 OR OLD."nextAt" IS DISTINCT FROM NEW."nextAt"))
  EXECUTE FUNCTION agent_schedule_notification_changed();

COMMIT;
