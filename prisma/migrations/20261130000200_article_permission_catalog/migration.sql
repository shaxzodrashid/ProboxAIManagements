-- Make the existing, explicitly assigned article permissions available on upgrades.
INSERT INTO "Permission" ("key", "name", "description", "category", "updatedAt")
VALUES
  ('articles.create', 'Create private article drafts', 'Create individual private drafts in currently owned or joined projects.', 'Articles', CURRENT_TIMESTAMP),
  ('articles.edit', 'Edit private article drafts', 'Edit and arrange only the caller''s individual private drafts in currently owned or joined projects.', 'Articles', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
