BEGIN;

CREATE TABLE "EmployeeSocketTicket" (
  digest text PRIMARY KEY, "browserId" text NOT NULL, "projectId" text NOT NULL,
  view text NOT NULL, origin text NOT NULL, "expiresAt" timestamptz(3) NOT NULL
);
CREATE INDEX "EmployeeSocketTicket_expiresAt_idx" ON "EmployeeSocketTicket" ("expiresAt");

-- Serializing increments on the owner's row gives a commit-ordered cursor.
-- A sequence alone can skip a writer that commits after a higher number.
CREATE TABLE "EmployeeInboxClock" (
  "employeeId" text PRIMARY KEY REFERENCES "ProjectEmployee"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  revision bigint NOT NULL DEFAULT 0,
  "conversationRevision" bigint NOT NULL DEFAULT 0,
  "settingsRevision" bigint NOT NULL DEFAULT 0,
  history text[] NOT NULL DEFAULT '{}'
);
CREATE FUNCTION employee_inbox_changed(e text, change_key text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "EmployeeInboxClock" AS c ("employeeId",revision,history,"conversationRevision","settingsRevision")
    SELECT id,1,ARRAY[change_key],(change_key<>'schedules')::int,
      (change_key IN ('settings','reset','schedules'))::int
    FROM "ProjectEmployee" WHERE id=e
  ON CONFLICT ("employeeId") DO UPDATE SET
    revision=c.revision+1, history=array_prepend(change_key,c.history[1:127]),
    "conversationRevision"=CASE WHEN change_key='schedules' THEN c."conversationRevision" ELSE c.revision+1 END,
    "settingsRevision"=CASE WHEN change_key IN ('settings','reset','schedules') THEN c.revision+1 ELSE c."settingsRevision" END;
  IF FOUND THEN
    PERFORM pg_notify('probox_employee_inbox',
      CASE WHEN change_key='schedules' THEN 'settings:'||e
           WHEN change_key IN ('settings','reset') THEN e
           ELSE 'conversation:'||e END);
  END IF;
END $$;

-- No text, tokens, files or work results in the journal or in NOTIFY.
CREATE FUNCTION employee_inbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e text; topic text; work text; run text; msg text; k text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ProjectEmployee' THEN
      IF TG_OP <> 'UPDATE' THEN
        PERFORM pg_notify('probox_employee_inbox','user:'||coalesce(NEW."ownerId",OLD."ownerId"));
        RETURN NULL;
      END IF;
      e:=NEW.id; k:='settings';
      IF OLD.paused<>NEW.paused OR OLD.capabilities IS DISTINCT FROM NEW.capabilities THEN k:='reset'; END IF;
    WHEN 'EmployeeSchedule' THEN
      e:=coalesce(NEW."employeeId",OLD."employeeId"); k:='schedules';
    WHEN 'EmployeeMemory','EmployeeTopic' THEN
      e:=coalesce(NEW."employeeId",OLD."employeeId"); k:='sources';
    WHEN 'EmployeeMessage' THEN
      topic:=coalesce(NEW."topicId",OLD."topicId");
      k:=CASE WHEN TG_OP='INSERT' THEN 'm:'||NEW.id ELSE 'sources' END;
    WHEN 'EmployeeAttachment' THEN
      msg:=coalesce(NEW."messageId",OLD."messageId");
      SELECT "topicId" INTO topic FROM "EmployeeMessage" WHERE id=msg;
      k:=CASE WHEN TG_OP='INSERT' THEN 'm:'||msg ELSE 'sources' END;
    WHEN 'EmployeeRun' THEN
      topic:=coalesce(NEW."topicId",OLD."topicId");
      -- Ordered IDs also convey removals. A window that grows to include
      -- a previously unseen row is reconciled by a fresh client snapshot.
      k:=CASE WHEN TG_OP='DELETE' THEN 'runs' ELSE 'r:'||NEW.id END;
    WHEN 'EmployeeWork' THEN
      run:=coalesce(NEW."runId",OLD."runId");
      IF TG_OP='UPDATE' AND
         (NEW.result,NEW."sourceRefs",NEW.instruction,NEW.target,NEW.kind)
           IS DISTINCT FROM (OLD.result,OLD."sourceRefs",OLD.instruction,OLD.target,OLD.kind)
         AND EXISTS (SELECT 1 FROM "EmployeeMessage" WHERE "resultWorkId"=NEW.id)
      THEN k:='sources'; END IF;
    WHEN 'EmployeeActionReview' THEN
      run:=coalesce(NEW."runId",OLD."runId");
    WHEN 'EmployeeInteraction' THEN
      work:=coalesce(NEW."workId",OLD."workId");
      SELECT "runId" INTO run FROM "EmployeeWork" WHERE id=work;
  END CASE;
  IF run IS NOT NULL THEN
    SELECT "topicId" INTO topic FROM "EmployeeRun" WHERE id=run;
    k:=coalesce(k,'r:'||run);
  END IF;
  IF topic IS NOT NULL THEN
    SELECT "employeeId" INTO e FROM "EmployeeTopic" WHERE id=topic;
  END IF;
  IF e IS NOT NULL THEN PERFORM employee_inbox_changed(e,k); END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER inbox_settings AFTER INSERT OR DELETE OR UPDATE OF name,avatar,mandate,
  "plannerModel","workerModel",capabilities,"maxCalls","dailyCalls",autonomous,"autoReview",paused,revision
  ON "ProjectEmployee" FOR EACH ROW EXECUTE FUNCTION employee_inbox_event();
-- Extending a lease alone does not change the visible work.
CREATE TRIGGER inbox_work AFTER INSERT OR DELETE OR UPDATE OF state,fence,attempts,"dueAt",
  kind,key,title,instruction,dependencies,model,result,"sourceRefs","artifactId",digest,
  decision,"reviewedAt",target ON "EmployeeWork" FOR EACH ROW EXECUTE FUNCTION employee_inbox_event();
CREATE TRIGGER inbox_topic AFTER DELETE OR UPDATE OF title ON "EmployeeTopic"
  FOR EACH ROW EXECUTE FUNCTION employee_inbox_event();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['EmployeeMessage','EmployeeAttachment','EmployeeRun',
    'EmployeeSchedule','EmployeeInteraction','EmployeeActionReview','EmployeeMemory'] LOOP
    EXECUTE format('CREATE TRIGGER inbox_change AFTER INSERT OR DELETE OR UPDATE ON %I
      FOR EACH ROW EXECUTE FUNCTION employee_inbox_event()',t);
  END LOOP;
END $$;

-- Revalidate visibility of projected material when its authoritative source changes.
CREATE FUNCTION employee_source_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p text; prior_project text; e text; owner_id text; task_id text; sess text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'Project' THEN p:=coalesce(NEW.id,OLD.id);
    WHEN 'Task','TaskHumanState' THEN
      IF TG_TABLE_NAME='Task' THEN task_id:=coalesce(NEW.id,OLD.id);
      ELSE task_id:=coalesce(NEW."taskId",OLD."taskId"); END IF;
      SELECT b."projectId" INTO p FROM "TaskBoardEntry" t JOIN "TaskBoard" b ON b.id=t."boardId" WHERE t."taskId"=task_id;
    WHEN 'TaskBoardEntry' THEN
      task_id:=coalesce(NEW."taskId",OLD."taskId");
      SELECT "projectId" INTO p FROM "TaskBoard" WHERE id=coalesce(NEW."boardId",OLD."boardId");
      IF TG_OP='UPDATE' THEN
        SELECT "projectId" INTO prior_project FROM "TaskBoard" WHERE id=OLD."boardId";
      END IF;
    WHEN 'ProboxAiSession' THEN
      sess:=coalesce(NEW.id,OLD.id);
      -- The task manager and session creator can be different. Both the old
      -- and new project must drop inaccessible session evidence.
      p:=coalesce(NEW."selectedProjectId",OLD."selectedProjectId");
      SELECT b."projectId" INTO prior_project FROM "TaskBoardEntry" t JOIN "TaskBoard" b ON b.id=t."boardId"
        WHERE t."taskId"=OLD."taskId";
      prior_project:=coalesce(OLD."selectedProjectId",prior_project);
    ELSE
      p:=coalesce(NEW."projectId",OLD."projectId");
      IF TG_TABLE_NAME='ArticleDraftSpace' THEN owner_id:=coalesce(NEW."ownerId",OLD."ownerId"); END IF;
  END CASE;
  FOR e IN SELECT a.id FROM "ProjectEmployee" a WHERE a."projectId" IN (p,prior_project)
    AND (owner_id IS NULL OR a."ownerId"=owner_id)
    AND ((TG_TABLE_NAME='ProjectPlugin' AND 'session'=ANY(a.capabilities)) OR EXISTS (
      SELECT 1 FROM "EmployeeTopic" t JOIN "EmployeeRun" r ON r."topicId"=t.id
        JOIN "EmployeeWork" w ON w."runId"=r.id
      WHERE t."employeeId"=a.id AND CASE
        WHEN TG_TABLE_NAME='ArticleDraftSpace' THEN w."sourceRefs" @> '[{"type":"draft"}]'
        WHEN TG_TABLE_NAME IN ('ArticleDocument','ArticlePublicationSpace')
          THEN w."sourceRefs" @> '[{"type":"article"}]'
        WHEN TG_TABLE_NAME='ProjectPlugin' THEN false
        WHEN task_id IS NOT NULL OR sess IS NOT NULL THEN
          (task_id IS NOT NULL AND w."sourceRefs" @> jsonb_build_array(jsonb_build_object('type','task','id',task_id)))
          OR w."sourceRefs" @> '[{"type":"turn"}]' OR w."sourceRefs" @> '[{"type":"response"}]'
          OR (w.kind='session' AND w."artifactId" IS NOT NULL AND (sess IS NULL OR w."artifactId"=sess))
        ELSE w."sourceRefs" @> '[{"type":"file"}]' OR w."sourceRefs" @> '[{"type":"job"}]'
          OR w."sourceRefs" @> '[{"type":"attachment"}]' OR (w.kind='session' AND w."artifactId" IS NOT NULL)
        END)
      OR (TG_TABLE_NAME IN ('LibraryEntry','LibraryBinding','LibraryInput','Project') AND EXISTS (
        SELECT 1 FROM "EmployeeTopic" t JOIN "EmployeeMessage" m ON m."topicId"=t.id
        JOIN "EmployeeAttachment" f ON f."messageId"=m.id
        WHERE t."employeeId"=a.id AND f."libraryRevisionId" IS NOT NULL)))
    ORDER BY a.id LOOP
    PERFORM employee_inbox_changed(e, CASE WHEN TG_TABLE_NAME='ProjectPlugin' THEN 'settings' ELSE 'sources' END);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER inbox_session AFTER DELETE OR UPDATE OF status,"selectedProjectId","creatorId","taskId","managedWorkspaceId","employeeWorkId"
  ON "ProboxAiSession" FOR EACH ROW EXECUTE FUNCTION employee_source_event();
CREATE TRIGGER inbox_project AFTER UPDATE OF status,"archivedAt" ON "Project"
  FOR EACH ROW EXECUTE FUNCTION employee_source_event();
CREATE TRIGGER inbox_task AFTER UPDATE OF title,description,"managerId" ON "Task"
  FOR EACH ROW EXECUTE FUNCTION employee_source_event();
CREATE TRIGGER inbox_board AFTER INSERT OR DELETE OR UPDATE OF "boardId" ON "TaskBoardEntry"
  FOR EACH ROW EXECUTE FUNCTION employee_source_event();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ProjectPlugin','ArticleDraftSpace','ArticlePublicationSpace',
    'ArticleDocument','LibraryEntry','LibraryBinding','LibraryInput','TaskHumanState'] LOOP
    EXECUTE format('CREATE TRIGGER inbox_source AFTER INSERT OR DELETE OR UPDATE ON %I
      FOR EACH ROW EXECUTE FUNCTION employee_source_event()',t);
  END LOOP;
END $$;

-- Only wake listeners. The socket checks the actual session, grants and owner
-- again before publishing any cursor, including after a listener reconnect.
CREATE FUNCTION employee_scope_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ManagedModel','RolePermission' THEN
      PERFORM pg_notify('probox_employee_inbox','scope');
      RETURN NULL;
    WHEN 'User' THEN owner_id:=coalesce(OLD.id,NEW.id);
    ELSE
      owner_id:=coalesce(OLD."userId",NEW."userId");
      IF TG_OP='UPDATE' AND NEW."userId" IS DISTINCT FROM owner_id AND NEW."userId" IS NOT NULL THEN
        PERFORM pg_notify('probox_employee_inbox','user:'||NEW."userId");
      END IF;
  END CASE;
  IF owner_id IS NOT NULL THEN
    PERFORM pg_notify('probox_employee_inbox','user:'||owner_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inbox_user AFTER DELETE OR UPDATE OF status,"authRevokedAt","workspaceId" ON "User"
  FOR EACH ROW EXECUTE FUNCTION employee_scope_event();
CREATE TRIGGER inbox_browser AFTER DELETE OR UPDATE OF "revokedAt","refreshId","userId" ON "BrowserSession"
  FOR EACH ROW EXECUTE FUNCTION employee_scope_event();
CREATE TRIGGER inbox_refresh AFTER DELETE OR UPDATE OF "revokedAt","consumedAt" ON "SessionToken"
  FOR EACH ROW EXECUTE FUNCTION employee_scope_event();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ProjectMember','UserRoleAssignment','RolePermission','ManagedModel'] LOOP
    EXECUTE format('CREATE TRIGGER inbox_access AFTER INSERT OR DELETE OR UPDATE ON %I
      FOR EACH ROW EXECUTE FUNCTION employee_scope_event()',t);
  END LOOP;
END $$;
COMMIT;
