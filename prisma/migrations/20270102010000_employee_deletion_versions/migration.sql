-- Empty on legacy approvals. They cannot authorize a filesystem mutation
-- until a fresh owner review binds the current versions of all named files.
ALTER TABLE "EmployeeWork"
  ADD COLUMN "deletionVersions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
