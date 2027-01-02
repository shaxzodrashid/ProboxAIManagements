BEGIN;

-- Wake only agents with a project-directory receipt. The employee id in
-- each private receipt lets the existing employee_task_check_refs GIN index
-- answer this test without walking every run in the project. The inbox
-- subsequently checks the actual path, version, membership and grants.
CREATE FUNCTION employee_project_path_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE employee_id text; project_ids text[];
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ProjectLifecycleExecution' THEN project_ids := ARRAY[NEW."projectId"];
    WHEN 'ProboxAiSession' THEN project_ids := ARRAY[NEW."selectedProjectId"];
    WHEN 'Project' THEN project_ids := ARRAY[NEW.id];
    WHEN 'Department' THEN
      SELECT array_agg(id) INTO project_ids FROM "Project" WHERE "departmentId"=NEW.id;
  END CASE;
  FOR employee_id IN
    SELECT a.id FROM "ProjectEmployee" a
    WHERE a."projectId" = ANY(project_ids) AND EXISTS (
      SELECT 1 FROM "EmployeeWork" w
      WHERE w."sourceRefs" @> jsonb_build_array(jsonb_build_object(
        'type','project_path','projectPath',jsonb_build_object('employeeId',a.id))))
    ORDER BY a.id
  LOOP
    PERFORM employee_inbox_changed(employee_id,'sources');
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER inbox_project_path_operation AFTER UPDATE OF "finishedAt" ON "ProjectLifecycleExecution"
  FOR EACH ROW WHEN (OLD."finishedAt" IS NULL AND NEW."finishedAt" IS NOT NULL)
  EXECUTE FUNCTION employee_project_path_event();
CREATE TRIGGER inbox_project_path_session AFTER UPDATE OF status ON "ProboxAiSession"
  FOR EACH ROW WHEN (
    OLD.status IS DISTINCT FROM NEW.status AND NEW."managedWorkspaceId" IS NULL AND
    NEW."selectedProjectId" IS NOT NULL AND NEW.sandbox <> 'read-only' AND
    NEW.status IN ('PAUSED','COMPLETED','FAILED','INTERRUPTED'))
  EXECUTE FUNCTION employee_project_path_event();
CREATE TRIGGER inbox_project_path_root AFTER UPDATE OF status,"archivedAt","directoryName","departmentId" ON "Project"
  FOR EACH ROW WHEN (
    (OLD.status,OLD."archivedAt",OLD."directoryName",OLD."departmentId") IS DISTINCT FROM
    (NEW.status,NEW."archivedAt",NEW."directoryName",NEW."departmentId"))
  EXECUTE FUNCTION employee_project_path_event();
CREATE TRIGGER inbox_project_path_home AFTER UPDATE OF status,"homePath" ON "Department"
  FOR EACH ROW WHEN ((OLD.status,OLD."homePath") IS DISTINCT FROM (NEW.status,NEW."homePath"))
  EXECUTE FUNCTION employee_project_path_event();

COMMIT;
