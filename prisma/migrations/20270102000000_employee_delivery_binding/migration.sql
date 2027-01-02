BEGIN;

-- Null means app only. A historical request with no durable evidence of a
-- particular destination must never inherit a new or reconnected account.
-- An unlinked owner may still want routine alerts. Persist an explicit
-- inbox-only boundary separately and carry it across scheduled occurrences.
ALTER TABLE "EmployeeRun"
  ADD COLUMN "deliveryBindingId" TEXT,
  ADD COLUMN "inboxOnly" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "EmployeeRun_inboxOnly_check" CHECK (
    NOT "inboxOnly" OR ("deliveryBindingId" IS NULL AND "deliveryChannel"='app')
  );
ALTER TABLE "EmployeeSchedule"
  ADD COLUMN "deliveryBindingId" TEXT,
  ADD COLUMN "inboxOnly" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "EmployeeSchedule_inboxOnly_check" CHECK (
    NOT "inboxOnly" OR "deliveryBindingId" IS NULL
  );

UPDATE "EmployeeRun" AS r SET "deliveryBindingId" = d.binding
FROM (
  SELECT "runId", min("channelId") AS binding
  FROM "TelegramAgentDelivery"
  GROUP BY "runId"
  HAVING count(DISTINCT "channelId") = 1
) AS d
WHERE d."runId" = r.id AND EXISTS (
  SELECT 1 FROM "EmployeeTopic" t JOIN "TelegramAgentChannel" c
    ON c."employeeId"=t."employeeId" WHERE t.id=r."topicId" AND c.id=d.binding
);

-- Preserve ordinary alert preferences for unlinked app work, but route
-- any prior external delivery without a unique destination to the app.
UPDATE "EmployeeRun" r SET "inboxOnly"=true, "deliveryChannel"='app'
  WHERE "deliveryBindingId" IS NULL AND (
    "deliveryChannel"='telegram' OR EXISTS (
      SELECT 1 FROM "TelegramAgentDelivery" d WHERE d."runId"=r.id
    )
  );

ALTER TABLE "EmployeeMessage" ADD COLUMN "telegramStatus" TEXT
  CHECK ("telegramStatus" IN ('queued','sent','partial','failed','unknown'));

-- A send receipt and the corresponding inbox change must commit together,
-- including lease expiry, cancellations and uncertain network outcomes.
CREATE FUNCTION employee_telegram_outcome(TEXT,BIGINT[]) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN $1 IN ('sending','queued') THEN 'queued'
    WHEN $1 IN ('sent','unknown','partial') THEN $1
    WHEN cardinality($2) > 0 THEN 'partial'
    ELSE 'failed' END
$$;

CREATE FUNCTION employee_telegram_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE outcome text;
BEGIN
  IF NEW.kind NOT IN ('message','result','progress','reaction') THEN RETURN NULL; END IF;
  outcome := employee_telegram_outcome(NEW.status,NEW."telegramIds");
  UPDATE "EmployeeMessage" m SET "telegramStatus" = outcome
    FROM "EmployeeRun" r
    WHERE r.id=NEW."runId" AND r.revision=NEW.revision
      AND r."deliveryBindingId"=NEW."channelId"
      AND m.id=NEW."targetId" AND m."topicId"=r."topicId"
      AND m."telegramStatus" IS DISTINCT FROM outcome
      AND ((NEW.kind='reaction' AND m.id=r."messageId" AND m.role='owner') OR
           (NEW.kind<>'reaction' AND m."replyToId"=r."messageId" AND m.role='employee'));
  RETURN NULL;
END $$;

CREATE TRIGGER employee_telegram_receipt
  AFTER INSERT OR UPDATE OF status,"telegramIds" ON "TelegramAgentDelivery"
  FOR EACH ROW EXECUTE FUNCTION employee_telegram_status();

CREATE OR REPLACE FUNCTION employee_message_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE employee_id text; change_key text := 'sources';
BEGIN
  IF (to_jsonb(OLD) - ARRAY['reaction','ownerReaction','reactionRevision','telegramStatus']) =
     (to_jsonb(NEW) - ARRAY['reaction','ownerReaction','reactionRevision','telegramStatus']) THEN
    change_key := 'm:' || NEW.id;
  END IF;
  SELECT "employeeId" INTO employee_id FROM "EmployeeTopic" WHERE id=NEW."topicId";
  IF employee_id IS NOT NULL THEN
    PERFORM employee_inbox_changed(employee_id, change_key);
  END IF;
  RETURN NULL;
END $$;

-- Historical messages are immutable. Copy the status from the latest
-- matching private receipt, never by topic or owner alone.
WITH matched AS (
  SELECT DISTINCT ON (m.id) m.id,
    employee_telegram_outcome(d.status,d."telegramIds") AS outcome
  FROM "TelegramAgentDelivery" d
  JOIN "EmployeeRun" r ON r.id=d."runId" AND r.revision=d.revision
    AND r."deliveryBindingId"=d."channelId"
  JOIN "EmployeeMessage" m ON m.id=d."targetId" AND m."topicId"=r."topicId"
  WHERE (d.kind='reaction' AND m.id=r."messageId" AND m.role='owner')
    OR (d.kind IN ('message','result','progress') AND m."replyToId"=r."messageId" AND m.role='employee')
  ORDER BY m.id,d.sequence DESC
)
UPDATE "EmployeeMessage" m SET "telegramStatus"=matched.outcome
FROM matched WHERE matched.id=m.id;

COMMIT;
