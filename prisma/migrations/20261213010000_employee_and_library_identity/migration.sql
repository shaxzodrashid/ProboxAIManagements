ALTER TABLE "ProjectEmployee" ADD COLUMN avatar VARCHAR(72) NOT NULL DEFAULT 'orbit';
CREATE TABLE "EmployeePortrait" (
  "employeeId" TEXT PRIMARY KEY REFERENCES "ProjectEmployee" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  bytes BYTEA NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 262144)
);
ALTER TABLE "LibraryEntry" ADD COLUMN icon VARCHAR(24);
ALTER TABLE "LibraryEntry" ADD CONSTRAINT "LibraryEntry_root_icon" CHECK (
  icon IS NULL OR (kind = 'root' AND icon IN ('library','folder','megaphone','palette','camera','briefcase','layers','book','globe','code','chart','star'))
);
-- Preserve the label and icon of libraries created by the old default.
UPDATE "LibraryEntry" SET icon='megaphone' WHERE kind='root' AND "nameKey"='marketing';
