BEGIN;
-- Board submissions are separate from standalone task creation. A receipt
-- contains no content or current task fields, only the original task ID.
CREATE TABLE "ProjectTaskCreationReceipt" (
  "workspaceId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "taskId" TEXT NOT NULL,
  "inputHash" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProjectTaskCreationReceipt_pkey" PRIMARY KEY ("workspaceId", "creatorId", "requestId"),
  CONSTRAINT "ProjectTaskCreationReceipt_creatorId_workspaceId_fkey" FOREIGN KEY ("creatorId", "workspaceId") REFERENCES "User"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectTaskCreationReceipt_projectId_workspaceId_fkey" FOREIGN KEY ("projectId", "workspaceId") REFERENCES "Project"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectTaskCreationReceipt_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ProjectTaskCreationReceipt_taskId_key" ON "ProjectTaskCreationReceipt"("taskId");
CREATE INDEX "ProjectTaskCreationReceipt_projectId_idx" ON "ProjectTaskCreationReceipt"("projectId");
COMMIT;
