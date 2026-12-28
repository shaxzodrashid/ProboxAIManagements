BEGIN;

ALTER TABLE "ProjectEmployee"
  ADD COLUMN "priorities" TEXT[] NOT NULL DEFAULT ARRAY['quality','speed']::text[],
  ADD CONSTRAINT "employee_priority_pair" CHECK (
    "priorities" IN (ARRAY['quality','speed'], ARRAY['quality','cost'], ARRAY['speed','cost'])
  );

-- Preserve historical counters. Attempts on open work are informational.
UPDATE "EmployeeRun" SET "limit" = 0
WHERE "limit" <> 0 AND status NOT IN ('completed','cancelled','superseded');

ALTER TABLE "EmployeeRun" ALTER COLUMN "pro" SET DEFAULT true,
  ALTER COLUMN "limit" SET DEFAULT 0;

-- Upgrade unprocessed messages. Do not reinterpret plans that already
-- dispatched work or replay completed, cancelled or blocked effects.
UPDATE "EmployeeRun" r SET "pro" = true
WHERE NOT r."pro" AND r.status IN ('queued', 'running', 'waiting')
  AND EXISTS (SELECT 1 FROM "EmployeeWork" w
    WHERE w."runId" = r.id AND w.kind IN ('route', 'plan')
      AND w.state = 'queued' AND w."artifactId" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM "EmployeeWork" w
    WHERE w."runId" = r.id AND (w.kind NOT IN ('route', 'plan')
      OR w.state <> 'queued' OR w."artifactId" IS NOT NULL));

COMMIT;
