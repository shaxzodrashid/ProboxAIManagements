BEGIN;

-- The first check is eligible after two hours. Subsequent checks use the
-- primary model's chosen time. Claiming a check never leases the assignment.
ALTER TABLE "EmployeeRun" ADD COLUMN "progressDueAt" TIMESTAMPTZ(3);
CREATE INDEX "EmployeeRun_lane_status_progressDueAt_createdAt_idx"
  ON "EmployeeRun"("lane", "status", "progressDueAt", "createdAt");

COMMIT;
