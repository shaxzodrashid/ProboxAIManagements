CREATE TABLE "video_records" (
  "project" text NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "key" text NOT NULL,
  "payload" text NOT NULL,
  PRIMARY KEY ("project","kind","key")
);
