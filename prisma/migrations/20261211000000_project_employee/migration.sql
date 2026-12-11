-- Availability is explicit. Existing workspace role assignments are preserved.
INSERT INTO "Permission" ("key","name","description","category","updatedAt")
VALUES ('employees.manage-own','Manage personal project employees','Delegate eligible work in a joined project and manage only your own employee.','Agents',CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- AlterTable
ALTER TABLE "ArticleDraftRevision" ADD COLUMN     "employeeAuthorId" TEXT,
ADD COLUMN     "employeeAuthorName" TEXT;

-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "employeeAuthorId" TEXT,
ADD COLUMN     "employeeAuthorName" TEXT;

-- CreateTable
CREATE TABLE "ProjectEmployee" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "mandate" TEXT NOT NULL,
    "capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxCalls" INTEGER NOT NULL DEFAULT 12,
    "dailyCalls" INTEGER NOT NULL DEFAULT 50,
    "budgetDay" TEXT NOT NULL DEFAULT '',
    "spentToday" INTEGER NOT NULL DEFAULT 0,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectEmployee_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeTopic" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeTopic_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeMessage" (
    "resultWorkId" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "sequence" SERIAL NOT NULL,
    "role" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "replyToId" TEXT,
    "requestKey" TEXT NOT NULL,
    "inputHash" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeRun" (
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "initiativeId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "policyRevision" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "calls" INTEGER NOT NULL DEFAULT 0,
    "limit" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmployeeRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeWork" (
    "contextMessageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "id" TEXT NOT NULL,
    "target" JSONB,
    "runId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "instruction" TEXT NOT NULL,
    "dependencies" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "state" TEXT NOT NULL DEFAULT 'queued',
    "fence" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(3),
    "dueAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "result" TEXT,
    "sourceRefs" JSONB,
    "artifactId" TEXT,
    "digest" TEXT,
    "decision" TEXT,
    "reviewerId" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmployeeWork_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeSchedule" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "brief" TEXT NOT NULL,
    "nextAt" TIMESTAMPTZ(3) NOT NULL,
    "intervalMinutes" INTEGER,
    "timezone" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "inputHash" TEXT NOT NULL,

    CONSTRAINT "EmployeeSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProjectEmployee_projectId_ownerId_key" ON "ProjectEmployee"("projectId", "ownerId");

-- CreateIndex
CREATE INDEX "EmployeeTopic_employeeId_createdAt_idx" ON "EmployeeTopic"("employeeId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeMessage_sequence_key" ON "EmployeeMessage"("sequence");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeMessage_requestKey_key" ON "EmployeeMessage"("requestKey");

-- CreateIndex
CREATE INDEX "EmployeeMessage_topicId_sequence_idx" ON "EmployeeMessage"("topicId", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeRun_messageId_key" ON "EmployeeRun"("messageId");

-- CreateIndex
CREATE INDEX "EmployeeRun_topicId_createdAt_idx" ON "EmployeeRun"("topicId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeRun_initiativeId_revision_key" ON "EmployeeRun"("initiativeId", "revision");

ALTER TABLE "ProboxAiSession" ADD COLUMN "employeeWorkId" TEXT, ADD COLUMN "employeeAuthorName" TEXT;
CREATE UNIQUE INDEX "ProboxAiSession_employeeWorkId_key" ON "ProboxAiSession"("employeeWorkId");

CREATE TABLE "EmployeeInteraction" (
  "id" TEXT PRIMARY KEY, "workId" TEXT NOT NULL REFERENCES "EmployeeWork"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "sessionId" TEXT NOT NULL, "turnId" TEXT NOT NULL, "nativeTurnId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL, "version" INTEGER NOT NULL DEFAULT 1,
  "kind" TEXT NOT NULL, "questions" JSONB NOT NULL, "summary" TEXT, "fingerprint" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL, "state" TEXT NOT NULL, "disposition" TEXT, "answers" JSONB, "actorId" TEXT
);
CREATE INDEX "EmployeeInteraction_workId_state_expiresAt_idx" ON "EmployeeInteraction"("workId","state","expiresAt");
CREATE TABLE "EmployeeWorkspaceBudget" (
  "workspaceId" TEXT NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "day" VARCHAR(10) NOT NULL,"reserved" INTEGER NOT NULL DEFAULT 0 CHECK ("reserved">=0),
  PRIMARY KEY ("workspaceId","day")
);

-- CreateIndex
CREATE INDEX "EmployeeWork_state_dueAt_leaseUntil_idx" ON "EmployeeWork"("state", "dueAt", "leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeWork_runId_key_key" ON "EmployeeWork"("runId", "key");
ALTER TABLE "EmployeeMessage" ADD CONSTRAINT "EmployeeMessage_resultWorkId_fkey" FOREIGN KEY ("resultWorkId") REFERENCES "EmployeeWork"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "EmployeeSchedule_enabled_nextAt_idx" ON "EmployeeSchedule"("enabled", "nextAt");

-- AddForeignKey
CREATE UNIQUE INDEX "Project_id_workspaceId_key" ON "Project"("id","workspaceId");
ALTER TABLE "ProjectEmployee" ADD CONSTRAINT "ProjectEmployee_projectId_workspaceId_fkey" FOREIGN KEY ("projectId","workspaceId") REFERENCES "Project"("id","workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProjectEmployee" ADD CHECK ("maxCalls" BETWEEN 1 AND 100 AND "dailyCalls" BETWEEN 1 AND 1000 AND "spentToday">=0 AND revision>0);
ALTER TABLE "EmployeeRun" ADD CHECK (revision>0 AND calls>=0 AND "limit">0 AND status IN ('queued','running','waiting','blocked','completed','cancelled','superseded','stopping','needs_verification'));
ALTER TABLE "EmployeeWork" ADD CHECK (fence>=0 AND attempts>=0 AND (state='leased')=("leaseUntil" IS NOT NULL));
ALTER TABLE "EmployeeSchedule" ADD CHECK ("intervalMinutes" IS NULL OR "intervalMinutes" BETWEEN 15 AND 525600);

-- AddForeignKey
ALTER TABLE "ProjectEmployee" ADD CONSTRAINT "ProjectEmployee_ownerId_workspaceId_fkey" FOREIGN KEY ("ownerId", "workspaceId") REFERENCES "User"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeTopic" ADD CONSTRAINT "EmployeeTopic_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "ProjectEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeMessage" ADD CONSTRAINT "EmployeeMessage_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "EmployeeTopic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeRun" ADD CONSTRAINT "EmployeeRun_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "EmployeeTopic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeRun" ADD CONSTRAINT "EmployeeRun_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "EmployeeMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeWork" ADD CONSTRAINT "EmployeeWork_runId_fkey" FOREIGN KEY ("runId") REFERENCES "EmployeeRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeSchedule" ADD CONSTRAINT "EmployeeSchedule_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "ProjectEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
