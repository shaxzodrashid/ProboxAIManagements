-- AlterTable
ALTER TABLE "ProboxAiSession" ADD COLUMN     "managedWorkspaceId" TEXT;

-- CreateTable
CREATE TABLE "LibraryEntry" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "parentId" TEXT,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "ancestors" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "trashedAt" TIMESTAMP(3),
    "trashDepth" INTEGER NOT NULL DEFAULT 0,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "ownerId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "language" TEXT NOT NULL DEFAULT '',
    "channel" TEXT NOT NULL DEFAULT '',
    "assetType" TEXT NOT NULL DEFAULT '',
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "brief" TEXT NOT NULL DEFAULT '',
    "originalPath" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LibraryEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LibraryRevision" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "jobId" TEXT,
    "sessionId" TEXT,
    "requestedName" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "size" INTEGER NOT NULL,
    "objectKey" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LibraryRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LibraryBinding" (
    "sessionId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "checkpoint" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LibraryBinding_pkey" PRIMARY KEY ("sessionId")
);

-- CreateTable
CREATE TABLE "LibraryInput" (
    "projectId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,

    CONSTRAINT "LibraryInput_pkey" PRIMARY KEY ("sessionId","revisionId")
);

-- CreateTable
CREATE TABLE "LibraryIntent" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "folderId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "fileId" TEXT,
    "sessionId" TEXT,
    "generation" INTEGER,
    "relativePath" TEXT,
    "name" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LibraryIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LibrarySlot" (
    "projectId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "slot" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "revisionId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LibrarySlot_pkey" PRIMARY KEY ("projectId","jobId","slot")
);

-- CreateTable
CREATE TABLE "LibraryApproval" (
    "projectId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "slot" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LibraryApproval_pkey" PRIMARY KEY ("projectId","actorId","requestId")
);

-- CreateTable
CREATE TABLE "LibraryEvent" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LibraryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LibraryPreview" (
    "revisionId" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "objectKey" TEXT,

    CONSTRAINT "LibraryPreview_pkey" PRIMARY KEY ("revisionId")
);

-- CreateIndex
CREATE INDEX "LibraryEntry_projectId_parentId_trashDepth_nameKey_id_idx" ON "LibraryEntry"("projectId", "parentId", "trashDepth", "nameKey", "id");

-- CreateIndex
CREATE INDEX "LibraryEntry_projectId_kind_trashDepth_status_updatedAt_id_idx" ON "LibraryEntry"("projectId", "kind", "trashDepth", "status", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "LibraryEntry_ancestors_idx" ON "LibraryEntry" USING GIN ("ancestors");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryEntry_projectId_id_key" ON "LibraryEntry"("projectId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryRevision_objectKey_key" ON "LibraryRevision"("objectKey");

-- CreateIndex
CREATE INDEX "LibraryRevision_projectId_entryId_createdAt_id_idx" ON "LibraryRevision"("projectId", "entryId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "LibraryRevision_projectId_jobId_createdAt_id_idx" ON "LibraryRevision"("projectId", "jobId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryRevision_projectId_id_key" ON "LibraryRevision"("projectId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryRevision_projectId_jobId_id_key" ON "LibraryRevision"("projectId", "jobId", "id");

-- CreateIndex
CREATE INDEX "LibraryBinding_projectId_jobId_idx" ON "LibraryBinding"("projectId", "jobId");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryBinding_projectId_sessionId_key" ON "LibraryBinding"("projectId", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryBinding_projectId_jobId_sessionId_key" ON "LibraryBinding"("projectId", "jobId", "sessionId");

-- CreateIndex
CREATE INDEX "LibraryIntent_state_expiresAt_idx" ON "LibraryIntent"("state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryIntent_projectId_actorId_requestId_key" ON "LibraryIntent"("projectId", "actorId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "LibraryApproval_projectId_jobId_slot_version_key" ON "LibraryApproval"("projectId", "jobId", "slot", "version");

-- CreateIndex
CREATE INDEX "LibraryEvent_processedAt_retryAt_createdAt_idx" ON "LibraryEvent"("processedAt", "retryAt", "createdAt");

-- CreateIndex
CREATE INDEX "LibraryEvent_projectId_entryId_createdAt_idx" ON "LibraryEvent"("projectId", "entryId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProboxAiSession_managedWorkspaceId_key" ON "ProboxAiSession"("managedWorkspaceId");

-- AddForeignKey
ALTER TABLE "LibraryEntry" ADD CONSTRAINT "LibraryEntry_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryEntry" ADD CONSTRAINT "LibraryEntry_projectId_parentId_fkey" FOREIGN KEY ("projectId", "parentId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryRevision" ADD CONSTRAINT "LibraryRevision_projectId_entryId_fkey" FOREIGN KEY ("projectId", "entryId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryRevision" ADD CONSTRAINT "LibraryRevision_projectId_jobId_fkey" FOREIGN KEY ("projectId", "jobId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryBinding" ADD CONSTRAINT "LibraryBinding_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ProboxAiSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryBinding" ADD CONSTRAINT "LibraryBinding_projectId_jobId_fkey" FOREIGN KEY ("projectId", "jobId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryInput" ADD CONSTRAINT "LibraryInput_projectId_sessionId_fkey" FOREIGN KEY ("projectId", "sessionId") REFERENCES "LibraryBinding"("projectId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryInput" ADD CONSTRAINT "LibraryInput_projectId_revisionId_fkey" FOREIGN KEY ("projectId", "revisionId") REFERENCES "LibraryRevision"("projectId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryIntent" ADD CONSTRAINT "LibraryIntent_projectId_folderId_fkey" FOREIGN KEY ("projectId", "folderId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibrarySlot" ADD CONSTRAINT "LibrarySlot_projectId_jobId_fkey" FOREIGN KEY ("projectId", "jobId") REFERENCES "LibraryEntry"("projectId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibrarySlot" ADD CONSTRAINT "LibrarySlot_projectId_jobId_revisionId_fkey" FOREIGN KEY ("projectId", "jobId", "revisionId") REFERENCES "LibraryRevision"("projectId", "jobId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LibraryApproval" ADD CONSTRAINT "LibraryApproval_projectId_jobId_revisionId_fkey" FOREIGN KEY ("projectId", "jobId", "revisionId") REFERENCES "LibraryRevision"("projectId", "jobId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- These invariants also apply to imports and background workers.
CREATE UNIQUE INDEX "LibraryEntry_live_name" ON "LibraryEntry" ("projectId","parentId","nameKey") WHERE "trashedAt" IS NULL;
ALTER TABLE "LibraryEntry" ADD CHECK (kind IN ('root','folder','campaign','job','file') AND ("parentId" IS NULL) = (kind = 'root') AND (kind <> 'root' OR (id = "projectId" AND "trashedAt" IS NULL)) AND "trashDepth" >= 0);
ALTER TABLE "LibraryRevision" ADD CHECK (size >= 0 AND sha256 ~ '^[a-f0-9]{64}$');
ALTER TABLE "LibraryIntent" ADD CHECK (size >= 0 AND sha256 ~ '^[a-f0-9]{64}$' AND state IN ('pending','verified','held','saved','expired'));
ALTER TABLE "LibraryIntent" ADD FOREIGN KEY ("projectId","fileId") REFERENCES "LibraryEntry" ("projectId",id);
ALTER TABLE "LibraryIntent" ADD FOREIGN KEY ("projectId","folderId","sessionId") REFERENCES "LibraryBinding" ("projectId","jobId","sessionId");
ALTER TABLE "LibraryRevision" ADD FOREIGN KEY ("projectId","jobId","sessionId") REFERENCES "LibraryBinding" ("projectId","jobId","sessionId");
ALTER TABLE "LibraryPreview" ADD FOREIGN KEY ("revisionId") REFERENCES "LibraryRevision"(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX "library_session_execution_project" ON "ProboxAiSession" ("selectedProjectId",id);
ALTER TABLE "LibraryBinding" ADD FOREIGN KEY ("projectId","sessionId") REFERENCES "ProboxAiSession" ("selectedProjectId",id) ON DELETE CASCADE;
CREATE INDEX "library_search_lexical" ON "LibraryEntry" USING gin(to_tsvector('simple',name || ' ' || language || ' ' || channel || ' ' || "assetType")) WHERE "trashDepth" = 0;
CREATE FUNCTION library_revision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Published library revisions are immutable'; END $$;
CREATE TRIGGER library_revision_no_update BEFORE UPDATE ON "LibraryRevision" FOR EACH ROW EXECUTE FUNCTION library_revision_immutable();


ALTER TABLE "LibraryInput" ADD COLUMN notes JSONB NOT NULL DEFAULT '[]';
CREATE TABLE "LibraryNote"(id TEXT PRIMARY KEY, "projectId" TEXT NOT NULL,"revisionId" TEXT NOT NULL,"layerId" TEXT NOT NULL,note TEXT NOT NULL,"actorId" TEXT NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY("projectId","revisionId") REFERENCES "LibraryRevision"("projectId",id) ON DELETE CASCADE);
CREATE INDEX "LibraryNote_projectId_revisionId_createdAt_idx" ON "LibraryNote"("projectId","revisionId","createdAt");
CREATE TABLE "LibraryReference"("projectId" TEXT NOT NULL,"jobId" TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('task','article','revision')),"resourceId" TEXT NOT NULL,"actorId" TEXT NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY("projectId","jobId",kind,"resourceId"),FOREIGN KEY("projectId","jobId") REFERENCES "LibraryEntry"("projectId",id) ON DELETE CASCADE);
CREATE UNIQUE INDEX "library_original_path" ON "LibraryEntry" ("projectId","originalPath") WHERE "originalPath" IS NOT NULL;

ALTER TABLE "LibraryIntent" ADD COLUMN "originalPath" TEXT;

CREATE TABLE "LibraryInspection" ("revisionId" TEXT PRIMARY KEY, "projectId" TEXT NOT NULL, "manifestId" TEXT NOT NULL, "previewId" TEXT NOT NULL, "mapId" TEXT NOT NULL, "manifestSha" TEXT NOT NULL, layers JSONB NOT NULL,
 UNIQUE ("projectId","revisionId"),
 FOREIGN KEY ("projectId","revisionId") REFERENCES "LibraryRevision"("projectId",id),
 FOREIGN KEY ("projectId","manifestId") REFERENCES "LibraryRevision"("projectId",id),
 FOREIGN KEY ("projectId","previewId") REFERENCES "LibraryRevision"("projectId",id),
 FOREIGN KEY ("projectId","mapId") REFERENCES "LibraryRevision"("projectId",id));
ALTER TABLE "LibraryInput" ADD COLUMN "inspectionRevisionId" TEXT, ADD CHECK ("inspectionRevisionId" IS NULL OR "inspectionRevisionId"="revisionId"),
 ADD FOREIGN KEY ("projectId","inspectionRevisionId") REFERENCES "LibraryInspection"("projectId","revisionId");
CREATE TRIGGER library_inspection_no_update BEFORE UPDATE ON "LibraryInspection" FOR EACH ROW EXECUTE FUNCTION library_revision_immutable();
