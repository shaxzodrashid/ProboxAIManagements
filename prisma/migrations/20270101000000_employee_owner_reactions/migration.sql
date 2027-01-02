BEGIN;

-- Keep the two actors distinct. The existing employee_reaction_owner
-- constraint still restricts the agent's reaction to an owner message.
ALTER TABLE "EmployeeMessage"
  ADD COLUMN "ownerReaction" VARCHAR(32),
  ADD COLUMN "reactionRevision" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT employee_owner_reaction_target CHECK (
    "reactionRevision" >= 0
    AND ("reactionRevision" = 0 OR role = 'employee')
    AND ("ownerReaction" IS NULL OR
         ("reactionRevision" > 0 AND length("ownerReaction") > 0))
  );

-- Either participant can change feedback without invalidating quoted text
-- or source receipts. All other updates still require the full source check.
CREATE OR REPLACE FUNCTION employee_message_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE employee_id text; change_key text := 'sources';
BEGIN
  IF (OLD.reaction, OLD."ownerReaction", OLD."reactionRevision")
      IS DISTINCT FROM (NEW.reaction, NEW."ownerReaction", NEW."reactionRevision") AND
     (to_jsonb(OLD) - ARRAY['reaction','ownerReaction','reactionRevision']) =
     (to_jsonb(NEW) - ARRAY['reaction','ownerReaction','reactionRevision']) THEN
    change_key := 'm:' || NEW.id;
  END IF;
  SELECT "employeeId" INTO employee_id FROM "EmployeeTopic" WHERE id=NEW."topicId";
  IF employee_id IS NOT NULL THEN
    PERFORM employee_inbox_changed(employee_id, change_key);
  END IF;
  RETURN NULL;
END $$;

COMMIT;
