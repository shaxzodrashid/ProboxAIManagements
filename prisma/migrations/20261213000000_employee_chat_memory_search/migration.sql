-- Keep apostrophe variants within one word, including o‘ and g‘. Explicit
-- Cyrillic folding also works on clusters created with the C locale.
CREATE FUNCTION employee_lexical_key(value TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT trim(regexp_replace(translate(lower(normalize(value, NFKC)),
    '’‘ʻʼ‛`´ʹАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯЎҚҒҲ',
    repeat(chr(39),8)||'абвгдеёжзийклмнопрстуфхцчшщъыьэюяўқғҳ'), '\s+', ' ', 'g'))
$$;
ALTER TABLE "EmployeeRun" ADD COLUMN "lane" TEXT NOT NULL DEFAULT 'work' CHECK ("lane" IN ('work', 'chat'));
CREATE TABLE "EmployeeMemory" (
  "id" TEXT PRIMARY KEY,
  "employeeId" TEXT NOT NULL REFERENCES "ProjectEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "category" TEXT NOT NULL CHECK ("category" IN ('preference','decision','fact','procedure')),
  "title" VARCHAR(120) NOT NULL,
  "text" TEXT NOT NULL,
  "pinned" BOOLEAN NOT NULL DEFAULT false,
  "sourceMessageId" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "EmployeeMemory_employeeId_pinned_updatedAt_idx" ON "EmployeeMemory"("employeeId","pinned","updatedAt");

CREATE TABLE "EmployeeSearchChunk" (
  "employeeId" TEXT NOT NULL REFERENCES "ProjectEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "workspaceId" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "generation" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "parentId" TEXT,
  "ordinal" INTEGER NOT NULL CHECK (ordinal >= 0),
  "start" INTEGER NOT NULL CHECK ("start" >= 0),
  "end" INTEGER NOT NULL CHECK ("end" > "start"),
  "contentHash" TEXT NOT NULL,
  "embedding" REAL[] NOT NULL CHECK (cardinality("embedding") = 768),
  "indexedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("employeeId","generation","type","sourceId","ordinal")
);
CREATE INDEX "EmployeeSearchChunk_employeeId_type_sourceId_idx" ON "EmployeeSearchChunk"("employeeId","type","sourceId");
CREATE INDEX "EmployeeWork_chat_ready_idx" ON "EmployeeWork" ("dueAt","leaseUntil") WHERE "kind"='chat' AND state IN ('queued','leased');
