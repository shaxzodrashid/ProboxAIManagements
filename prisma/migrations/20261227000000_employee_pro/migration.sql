-- Persist the intake choice so a flag change or restart never routes a
-- pending turn to another engine. Existing work drains on its original path.
ALTER TABLE "EmployeeRun" ADD COLUMN "pro" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "EmployeeMemory" ADD COLUMN "expiresAt" TIMESTAMPTZ(3);

-- These two source kinds can be present without a legacy file, attachment,
-- task or delegated Session. Invalidate the corresponding owner's cursor
-- even when a client reuses its previous snapshot. On the frequent Session
-- event path use the existing sourceRefs GIN index with an exact ID.
CREATE FUNCTION employee_pro_reference_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e text; ids text[]; task_id text; ref_kind text := 'session_history';
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'LibraryRevision' THEN ref_kind := 'revision'; ids := ARRAY[OLD.id];
    WHEN 'ProboxAiSession' THEN ids := ARRAY[OLD.id];
    WHEN 'LibraryBinding','LibraryInput' THEN ids := ARRAY[coalesce(NEW."sessionId",OLD."sessionId")];
    WHEN 'Task' THEN task_id := OLD.id;
    ELSE task_id := OLD."taskId";
  END CASE;
  IF task_id IS NOT NULL THEN
    SELECT array_agg(id) INTO ids FROM "ProboxAiSession" WHERE "taskId"=task_id;
  END IF;
  IF ids IS NULL THEN RETURN NULL; END IF;
  FOR e IN
    SELECT DISTINCT t."employeeId" FROM unnest(ids) ref(id)
    JOIN "EmployeeWork" w ON w."sourceRefs" @> jsonb_build_array(jsonb_build_object('type',ref_kind,'id',ref.id))
    JOIN "EmployeeRun" r ON r.id=w."runId" JOIN "EmployeeTopic" t ON t.id=r."topicId"
    ORDER BY t."employeeId"
  LOOP
    PERFORM employee_inbox_changed(e,'sources');
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER inbox_pro_session AFTER DELETE OR UPDATE OF "lastSequence",status,"stopConfirmation",
  "selectedProjectId","creatorId","taskId","managedWorkspaceId","employeeWorkId" ON "ProboxAiSession"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_task AFTER UPDATE OF title,"managerId" ON "Task"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_board AFTER DELETE OR UPDATE OF "boardId" ON "TaskBoardEntry"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_task_state AFTER DELETE OR UPDATE OF "archivedAt","deletedAt" ON "TaskHumanState"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_revision AFTER DELETE ON "LibraryRevision"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_binding AFTER DELETE OR UPDATE OF "jobId","projectId" ON "LibraryBinding"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();
CREATE TRIGGER inbox_pro_input AFTER INSERT OR DELETE OR UPDATE OF "revisionId" ON "LibraryInput"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_reference_event();

-- An ancestor's removal or archive can revoke both a revision and the
-- managed Session that used it. Ignore ordinary file metadata changes.
CREATE FUNCTION employee_pro_visibility_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e text; project_id text; department_id text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'Department' THEN department_id := OLD.id;
    WHEN 'Project' THEN project_id := OLD.id;
    ELSE project_id := OLD."projectId";
  END CASE;
  FOR e IN
    SELECT a.id FROM "ProjectEmployee" a JOIN "Project" p ON p.id=a."projectId"
    WHERE (p.id=project_id OR p."departmentId"=department_id)
    AND EXISTS (
      SELECT 1 FROM "EmployeeTopic" t JOIN "EmployeeRun" r ON r."topicId"=t.id
        JOIN "EmployeeWork" w ON w."runId"=r.id
      WHERE t."employeeId"=a.id AND (w."sourceRefs" @> '[{"type":"session_history"}]'
        OR (project_id IS NOT NULL AND w."sourceRefs" @> '[{"type":"revision"}]')))
    ORDER BY a.id
  LOOP
    PERFORM employee_inbox_changed(e,'sources');
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER inbox_pro_entry AFTER UPDATE OF archived,"trashedAt","trashDepth",ancestors ON "LibraryEntry"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_visibility_event();
CREATE TRIGGER inbox_pro_project AFTER UPDATE OF status,"archivedAt","departmentId" ON "Project"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_visibility_event();
CREATE TRIGGER inbox_pro_department AFTER UPDATE OF status ON "Department"
  FOR EACH ROW EXECUTE FUNCTION employee_pro_visibility_event();
