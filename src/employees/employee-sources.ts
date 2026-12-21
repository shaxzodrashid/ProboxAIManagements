import { HttpException } from "@nestjs/common";
import { Prisma, ProjectEmployee } from "@prisma/client";
import { decodePublishedForest } from "../articles/article-comparison";
import { decodeForest } from "../articles/article-forest";
import { validatePublishedVersion } from "../articles/article-version-validation";
import { libraryAccess } from "../library/library-policy";
import { historyText } from "../sessions/session-history";
import { Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import { taskCheckRows } from "./employee-task-check";

export type SourceRow = {
  type: string;
  id: string;
  title: string;
  body: string;
  at: Date;
  revision: string;
  parent: string | null;
  role: string | null;
};

// A past answer is an example, not a standing instruction. Resolve it from the
// current completed revision each time. Exclude any evidence-dependent answers
// (including private files) rather than lose their access or revision checks.
export function priorAnswers(employeeId: string, ownerId: string) {
  return Prisma.sql`
    SELECT 'experience'::text AS type,w.id,m.text AS title,
      concat_ws(E'\n',w.instruction,w.result) AS body,w."reviewedAt" AS at,
      w."updatedAt"::text AS revision,m.id AS parent,'decision'::text AS role
    FROM "EmployeeWork" w
    JOIN "EmployeeRun" r ON r.id=w."runId"
    JOIN "EmployeeTopic" t ON t.id=r."topicId"
    JOIN "EmployeeMessage" m ON m.id=r."messageId"
    WHERE t."employeeId"=${employeeId} AND r.lane='work' AND r.status='completed'
      AND m.role='owner' AND w.kind='question' AND w.state='done'
      AND w.decision='answer' AND w."reviewerId"=${ownerId} AND w."reviewedAt" IS NOT NULL
      AND w.result IS NOT NULL AND (w."sourceRefs" IS NULL OR w."sourceRefs"='[]'::jsonb)`;
}

export function liveRevisions(projectId: string) {
  return Prisma.sql`SELECT r.id,r."requestedName",r."objectKey",r.sha256,r.size FROM "LibraryRevision" r
    JOIN "LibraryEntry" f ON f.id=r."entryId" AND f."projectId"=r."projectId"
    JOIN "Project" p ON p.id=r."projectId" AND p.status='READY' AND p."archivedAt" IS NULL
    WHERE r."projectId"=${projectId} AND f.kind='file' AND NOT f.archived AND f."trashDepth"=0 AND f."trashedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "LibraryEntry" a WHERE a."projectId"=r."projectId" AND
        (a.id=ANY(f.ancestors) OR a.id=r."jobId") AND (a.archived OR a."trashDepth">0 OR a."trashedAt" IS NOT NULL))`;
}

// All three routes (lexical, indexing and dense) use these live source joins.
// Never derive the allowed set from the shadow index or caller-supplied IDs.
export async function allowedSources(
  tx: Tx,
  e: Pick<ProjectEmployee, "ownerId" | "projectId" | "workspaceId"> & {
    id?: string;
    capabilities?: string[];
  },
  grants: Set<string>,
  types?: Set<string>,
  sessionId?: string,
) {
  const want = (type: string) => !types || types.has(type);
  const queries: Prisma.Sql[] = [];
  if (e.id && types?.has("experience") && e.capabilities?.includes("search"))
    queries.push(priorAnswers(e.id, e.ownerId));
  // Private message files are resolved by their exact references only.
  // Do not index file contents or include them in unrelated project searches.
  if (e.id && types?.has("attachment"))
    queries.push(Prisma.sql`
    SELECT 'attachment'::text AS type,f.id,f.name AS title,f.mime AS body,m."createdAt" AS at,f.sha256::text AS revision,m.id AS parent,m.role
    FROM "EmployeeAttachment" f JOIN "EmployeeMessage" m ON m.id=f."messageId" JOIN "EmployeeTopic" t ON t.id=m."topicId"
    WHERE t."employeeId"=${e.id} AND (f."libraryRevisionId" IS NULL OR
      (${grants.has("projects.files.read")} AND EXISTS (SELECT 1 FROM (${liveRevisions(e.projectId)}) r
        WHERE r.id=f."libraryRevisionId" AND r.sha256=f.sha256)))`);
  if (e.id && (want("message") || want("decision")))
    queries.push(Prisma.sql`
    SELECT 'message'::text AS type,m.id,t.title,m.text AS body,m."createdAt" AS at,m.sequence::text AS revision,m."topicId" AS parent,m.role
    FROM "EmployeeMessage" m JOIN "EmployeeTopic" t ON t.id=m."topicId"
    WHERE t."employeeId"=${e.id} AND (${want("message")} OR m.role='decision')
      AND m."requestKey" NOT LIKE '%:ack' AND m."requestKey" NOT LIKE '%:routing-delay'
      AND m."requestKey" NOT LIKE '%:attention:%'`);
  if (e.id && want("memory"))
    queries.push(Prisma.sql`
    SELECT 'memory'::text AS type,m.id,m.title,m.text AS body,m."updatedAt" AS at,m.revision::text AS revision,m."sourceMessageId" AS parent,m.category AS role
    FROM "EmployeeMemory" m WHERE m."employeeId"=${e.id}`);
  // Human project tasks use current project membership. Execution metadata,
  // private audit entries and cross-project associations are excluded.
  if (types?.has("task_check") && e.capabilities?.includes("search"))
    queries.push(
      Prisma.sql`SELECT type,id,title,body,at,revision,parent,role FROM (${taskCheckRows(e)}) checks`,
    );
  if (want("task"))
    queries.push(Prisma.sql`
    SELECT 'task'::text AS type,t.id,t.title,t.description AS body,h."updatedAt" AT TIME ZONE 'UTC' AS at,h.revision::text AS revision,NULL::text AS parent,NULL::text AS role
    FROM "Task" t JOIN "TaskHumanState" h ON h."taskId"=t.id JOIN "TaskBoardEntry" b ON b."taskId"=t.id JOIN "TaskBoard" p ON p.id=b."boardId"
    WHERE p."projectId"=${e.projectId} AND t."workspaceId"=${e.workspaceId} AND h."deletedAt" IS NULL AND h."archivedAt" IS NULL`);
  if (want("article")) {
    const space = await tx.articlePublicationSpace.findUnique({
      where: { projectId: e.projectId },
    });
    const visible = space
      ? decodePublishedForest(space.forest).readingOrder
      : [];
    if (visible.length)
      queries.push(Prisma.sql`
      SELECT 'article'::text AS type,d.id,v.comparison#>>'{after,article,title}' AS title,v.comparison#>>'{after,article,text}' AS body,
        v."createdAt" AT TIME ZONE 'UTC' AS at,v.id AS revision,NULL::text AS parent,NULL::text AS role
      FROM "ArticleDocument" d JOIN "ArticlePublishedVersion" v ON v."documentId"=d.id AND v.id=d."headVersionId"
      WHERE d."projectId"=${e.projectId} AND d.id=ANY(${visible}::text[])`);
  }
  if (want("draft")) {
    const space = await tx.articleDraftSpace.findUnique({
      where: {
        projectId_ownerId: { projectId: e.projectId, ownerId: e.ownerId },
      },
      include: {
        versions: {
          orderBy: { revision: "desc" },
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    if (space) {
      const drafts = decodeForest(space.forest).articles;
      if (drafts.length)
        queries.push(Prisma.sql`
        SELECT 'draft'::text AS type,d.id,d.title,d.text AS body,${space.versions[0]?.createdAt ?? new Date(0)}::timestamptz AS at,${String(space.revision)}::text AS revision,NULL::text AS parent,NULL::text AS role
        FROM jsonb_to_recordset(${JSON.stringify(drafts)}::jsonb) AS d(id text,title text,text text)`);
    }
  }
  if ((want("file") || want("job")) && grants.has("projects.files.read")) {
    try {
      await libraryAccess(tx, e.ownerId, e.projectId);
      const kinds = ["file", "job"].filter(want);
      queries.push(Prisma.sql`
        SELECT f.kind AS type,f.id,f.name AS title,
          CASE WHEN f.kind='file' THEN f.name ELSE concat_ws(' ',f.brief,f.language,f.channel,f."assetType",array_to_string(f.tags,' ')) END AS body,
          f."updatedAt" AT TIME ZONE 'UTC' AS at,f."updatedAt"::text AS revision,f."parentId" AS parent,NULL::text AS role
        FROM "LibraryEntry" f WHERE f."projectId"=${e.projectId} AND f.kind=ANY(${kinds}::text[])
          AND f."trashDepth"=0 AND f."trashedAt" IS NULL AND NOT f.archived
          AND NOT EXISTS(SELECT 1 FROM "LibraryEntry" a WHERE a."projectId"=f."projectId" AND a.id=ANY(f.ancestors) AND (a.archived OR a."trashDepth">0 OR a."trashedAt" IS NOT NULL))`);
    } catch (err) {
      if (
        !(err instanceof HttpException) ||
        ![403, 404, 409].includes(err.getStatus())
      )
        throw err;
    }
  }
  // Managed workspaces have additional live file bindings. Their verified
  // checkpoints stay on the dedicated sessionEvidence path.
  if (grants.has("sessions.read") && (want("turn") || want("response"))) {
    const sessions = Prisma.sql`
      FROM "ProboxAiSession" s JOIN "Task" t ON t.id=s."taskId"
      JOIN "TaskBoardEntry" b ON b."taskId"=t.id JOIN "TaskBoard" p ON p.id=b."boardId"
      JOIN "TaskHumanState" h ON h."taskId"=t.id
      WHERE s."workspaceId"=${e.workspaceId} AND t."workspaceId"=${e.workspaceId} AND t."managerId"=${e.ownerId}
        AND p."projectId"=${e.projectId} AND (s."selectedProjectId" IS NULL OR s."selectedProjectId"=p."projectId")
        AND s."managedWorkspaceId" IS NULL AND h."deletedAt" IS NULL AND h."archivedAt" IS NULL
        ${sessionId ? Prisma.sql`AND s.id=${sessionId}` : Prisma.empty}`;
    queries.push(...sessionTextSources(sessions, want));
  }
  return queries.length
    ? Prisma.join(queries, " UNION ALL ")
    : Prisma.sql`SELECT NULL::text AS type,NULL::text AS id,NULL::text AS title,NULL::text AS body,NULL::timestamptz AS at,NULL::text AS revision,NULL::text AS parent,NULL::text AS role WHERE false`;
}

// Callers supply the authorized Session relation. Both readers use the same
// public snapshots, never raw tool output, encrypted inputs or partial deltas.
export function sessionTextSources(
  sessions: Prisma.Sql,
  want: (type: string) => boolean,
) {
  const queries: Prisma.Sql[] = [];
  if (want("turn"))
    queries.push(Prisma.sql`
      SELECT 'turn'::text AS type,v.id,a.title,v.prompt AS body,v."startedAt" AT TIME ZONE 'UTC' AS at,
        coalesce(v."inputHash",v.id) AS revision,a.id AS parent,'user'::text AS role
        FROM (SELECT s.id,t.title ${sessions}) a JOIN "ProboxAiTurn" v ON v."sessionId"=a.id`);
  if (want("response"))
    queries.push(Prisma.sql`
      SELECT 'response'::text AS type,v.id,a.title,v."rawPayload"#>>'{item,text}' AS body,v."createdAt" AT TIME ZONE 'UTC' AS at,
        v."payloadHash" AS revision,a.id AS parent,'assistant'::text AS role
        FROM (SELECT s.id,t.title ${sessions}) a JOIN "SessionEvent" v ON v."sessionId"=a.id
        WHERE v.type='item.completed' AND (v."projectionVersion"=2 OR (v."projectionVersion"=4 AND v."rawPayload"->'snapshot'='true'::jsonb)) AND v."rawPayload"#>>'{item,type}'='agent_message'
          AND jsonb_typeof(v."rawPayload"#>'{item,text}')='string'`);
  return queries;
}

export async function validatedRows(
  tx: Tx,
  e: Pick<ProjectEmployee, "projectId">,
  rows: SourceRow[],
) {
  const docs = rows.filter((r) => r.type === "article");
  if (docs.length) {
    const versions = await tx.articlePublishedVersion.findMany({
      where: { id: { in: docs.map((d) => d.revision) } },
    });
    for (const row of docs) {
      const v = versions.find(
        (v) => v.id === row.revision && v.documentId === row.id,
      );
      if (!v) throw new Error("Missing published head");
      const article = (await validatePublishedVersion(tx, v, e.projectId)).after
        .article;
      if (!article || article.title !== row.title || article.text !== row.body)
        throw new Error("Changed published head");
    }
  }
  return rows.map((r) => ({
    ...r,
    title: historyText(r.title),
    body: historyText(r.body),
    version: sourceVersion(r),
  }));
}

function sourceVersion(r: SourceRow) {
  switch (r.type) {
    case "task":
      return fingerprint([r.title, r.body, Number(r.revision)]);
    case "draft":
      return fingerprint([r.title, r.body]);
    case "job":
    case "file":
      return r.at.toISOString();
    case "response":
    case "turn":
      return fingerprint([
        r.parent,
        r.revision,
        historyText(r.title),
        historyText(r.body),
      ]);
    case "memory":
      return fingerprint([r.revision, r.at.toISOString(), r.title, r.body]);
    default:
      return r.revision;
  }
}

export const sourcePaths: Record<string, string> = {
  message: "employee?message=",
  memory: "employee?memory=",
  task: "tasks?task=",
  task_check: "tasks?task=",
  article: "spaces?article=",
  draft: "spaces?draft=",
  file: "library?entry=",
  job: "library?entry=",
  session: "sessions?sessionId=",
};
export function sourceHref(project: string, r: SourceRow) {
  const root = "/projects/" + project + "/";
  if (r.type === "attachment" || r.type === "experience")
    return root + "employee?message=" + r.parent;
  if (r.type === "turn" || r.type === "response")
    return root + "sessions?sessionId=" + r.parent + "&" + r.type + "=" + r.id;
  return root + sourcePaths[r.type] + r.id;
}
