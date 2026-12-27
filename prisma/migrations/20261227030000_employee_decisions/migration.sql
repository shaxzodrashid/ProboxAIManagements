ALTER TABLE "ProjectEmployee"
    ADD COLUMN "decisionProvider" TEXT,
    ADD COLUMN "decisionFallback" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "decisionReview" BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT "ProjectEmployee_decisionProvider_check"
        CHECK ("decisionProvider" IN ('off', 'openai', 'deepmind'));

CREATE TABLE "EmployeeDecisionObservation" (
    "workId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "evidenceHash" CHAR(64) NOT NULL,
    "employeeId" TEXT NOT NULL,
    "variant" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "metrics" JSONB,
    "outcome" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmployeeDecisionObservation_pkey" PRIMARY KEY ("workId", "phase", "evidenceHash"),
    CONSTRAINT "EmployeeDecisionObservation_workId_fkey" FOREIGN KEY ("workId")
        REFERENCES "EmployeeWork"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "EmployeeDecisionObservation_employeeId_variant_createdAt_idx"
    ON "EmployeeDecisionObservation"("employeeId", "variant", "createdAt");
