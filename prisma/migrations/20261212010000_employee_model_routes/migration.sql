-- Existing installations can continue using their operator-managed gateway.
-- Native selections are catalog references only. Credentials stay on the server.
ALTER TABLE "ProjectEmployee"
  ADD COLUMN "plannerModel" TEXT,
  ADD COLUMN "workerModel" TEXT;
