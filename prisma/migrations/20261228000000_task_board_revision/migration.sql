-- Workflow configuration has its own independent optimistic-lock revision.
-- This counter covers card content, including writes outside the Tasks module.
CREATE TABLE "TaskBoardRevision" (
    "boardId" TEXT PRIMARY KEY REFERENCES "TaskBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "revision" BIGINT NOT NULL,
    "writer" BIGINT NOT NULL
);

-- Counter and notification commit with the data. Consolidate hundreds of item
-- changes or position renumbers in one transaction into one bump per board.
CREATE FUNCTION probox_touch_boards(boards text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE changed record;
BEGIN
  FOR changed IN
    WITH updates AS (
      INSERT INTO "TaskBoardRevision" AS r ("boardId", revision, writer)
      SELECT id, 1, txid_current() FROM "TaskBoard" WHERE id = ANY(boards)
      ORDER BY id
      ON CONFLICT ("boardId") DO UPDATE SET
        revision = r.revision + 1, writer = EXCLUDED.writer
      WHERE r.writer <> EXCLUDED.writer
      RETURNING "boardId"
    )
    SELECT b."projectId" FROM updates u JOIN "TaskBoard" b ON b.id = u."boardId"
  LOOP
    PERFORM pg_notify('probox_task_board', changed."projectId");
  END LOOP;
END $$;

CREATE FUNCTION probox_task_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE task_ids text[]; extras text[] := '{}';
BEGIN
  IF TG_TABLE_NAME = 'Task' THEN
    task_ids := ARRAY[NEW.id];
  ELSE
    task_ids := ARRAY[OLD."taskId", NEW."taskId"];
  END IF;
  IF TG_TABLE_NAME IN ('TaskBoardEntry','TaskSharedBoardEntry') THEN
    -- The departing side is no longer present in the post-write join.
    extras := ARRAY[OLD."boardId", NEW."boardId"];
  END IF;
  PERFORM probox_touch_boards(extras || ARRAY(
    SELECT "boardId" FROM "TaskBoardEntry" WHERE "taskId" = ANY(task_ids)
    UNION SELECT "boardId" FROM "TaskSharedBoardEntry" WHERE "taskId" = ANY(task_ids)
  ));
  RETURN NULL;
END $$;

CREATE TRIGGER board_task_text AFTER UPDATE OF title, description, "creatorId", "createdAt", "employeeAuthorId", "employeeAuthorName", "workspaceId"
ON "Task" FOR EACH ROW EXECUTE FUNCTION probox_task_changed();

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['TaskBoardEntry','TaskSharedBoardEntry','TaskHumanState',
      'TaskAssignee','TaskDeadline','TaskChecklistItem','TaskComment']
  LOOP
    EXECUTE format('CREATE TRIGGER board_task_change AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION probox_task_changed()', relation);
  END LOOP;
END $$;

CREATE FUNCTION probox_task_board_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'Project' THEN
    PERFORM probox_touch_boards(ARRAY(
      SELECT id FROM "TaskBoard" WHERE "projectId" = NEW.id
      UNION SELECT s."boardId" FROM "TaskBoard" b
        JOIN "TaskBoardEntry" e ON e."boardId" = b.id
        JOIN "TaskSharedBoardEntry" s ON s."taskId" = e."taskId"
        WHERE b."projectId" = NEW.id
    ));
  ELSIF TG_TABLE_NAME = 'TaskBoard' THEN
    PERFORM probox_touch_boards(ARRAY[NEW.id]);
  ELSE
    PERFORM probox_touch_boards(ARRAY[OLD."boardId", NEW."boardId"]);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER board_project_change AFTER UPDATE OF "archivedAt", status ON "Project"
FOR EACH ROW WHEN (OLD."archivedAt" IS DISTINCT FROM NEW."archivedAt" OR OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION probox_task_board_changed();
CREATE TRIGGER board_workflow_change AFTER UPDATE OF revision ON "TaskBoard"
FOR EACH ROW EXECUTE FUNCTION probox_task_board_changed();
CREATE TRIGGER board_status_change AFTER INSERT OR UPDATE OR DELETE ON "TaskBoardStatus"
FOR EACH ROW EXECUTE FUNCTION probox_task_board_changed();
