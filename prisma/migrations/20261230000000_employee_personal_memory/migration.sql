-- Existing notes belong to their owners and cannot be rewritten automatically.
ALTER TABLE "EmployeeMemory"
  ADD COLUMN "agentAuthored" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "sourceRefs" JSONB,
  DROP CONSTRAINT "EmployeeMemory_category_check",
  ADD CONSTRAINT "EmployeeMemory_category_check" CHECK (
    "category" IN ('preference','decision','fact','procedure','finding','lesson','pending','rule')
  ),
  ADD CONSTRAINT "EmployeeMemory_sourceRefs_check" CHECK (
    "sourceRefs" IS NULL OR (jsonb_typeof("sourceRefs")='array' AND jsonb_array_length("sourceRefs") > 0)
  );

CREATE INDEX "EmployeeMemory_evidence_idx" ON "EmployeeMemory" ("employeeId")
  WHERE "sourceRefs" IS NOT NULL;
