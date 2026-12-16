CREATE TABLE "EmployeeAttachment" (
  "id" TEXT PRIMARY KEY,
  "messageId" TEXT NOT NULL REFERENCES "EmployeeMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "position" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "mime" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" BETWEEN 1 AND 12582912),
  "sha256" CHAR(64) NOT NULL,
  "bytes" BYTEA,
  "libraryRevisionId" TEXT REFERENCES "LibraryRevision"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "excerpt" TEXT,
  "preview" BYTEA,
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "EmployeeAttachment_byte_count" CHECK (
    ("libraryRevisionId" IS NULL AND "bytes" IS NOT NULL AND octet_length("bytes") = "size") OR
    ("libraryRevisionId" IS NOT NULL AND "bytes" IS NULL)
  )
);
CREATE UNIQUE INDEX "EmployeeAttachment_messageId_position_key" ON "EmployeeAttachment"("messageId", "position");
CREATE INDEX "EmployeeAttachment_libraryRevisionId_idx" ON "EmployeeAttachment"("libraryRevisionId");

ALTER TABLE "EmployeeSchedule"
  ADD COLUMN "weekdays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "localTime" TEXT,
  ADD COLUMN "until" TIMESTAMPTZ(3),
  ADD COLUMN "remaining" INTEGER,
  ADD COLUMN "lastRunId" TEXT,
  ADD COLUMN "lastAt" TIMESTAMPTZ(3);
