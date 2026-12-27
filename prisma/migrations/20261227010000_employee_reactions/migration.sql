BEGIN;

-- Acknowledgments belong to the owner's message, even after the chat run
-- leaves the active window. Only the employee can supply a reaction.
ALTER TABLE "EmployeeMessage" ADD COLUMN reaction VARCHAR(32),
  ADD CONSTRAINT employee_reaction_owner CHECK (
    reaction IS NULL OR (role = 'owner' AND length(reaction) > 0)
  );

-- A reaction alone cannot change the quoted text or source permissions.
-- Send the original message ID in the journal without reloading the inbox.
CREATE FUNCTION employee_message_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE employee_id text; change_key text := 'sources';
BEGIN
  IF OLD.reaction IS DISTINCT FROM NEW.reaction AND
     (to_jsonb(OLD) - 'reaction') = (to_jsonb(NEW) - 'reaction') THEN
    change_key := 'm:' || NEW.id;
  END IF;
  SELECT "employeeId" INTO employee_id FROM "EmployeeTopic" WHERE id=NEW."topicId";
  IF employee_id IS NOT NULL THEN
    PERFORM employee_inbox_changed(employee_id, change_key);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER inbox_change ON "EmployeeMessage";
CREATE TRIGGER inbox_change AFTER INSERT OR DELETE ON "EmployeeMessage"
  FOR EACH ROW EXECUTE FUNCTION employee_inbox_event();
CREATE TRIGGER inbox_message_update AFTER UPDATE ON "EmployeeMessage"
  FOR EACH ROW EXECUTE FUNCTION employee_message_update();

COMMIT;
