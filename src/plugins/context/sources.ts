import { Prisma } from "@prisma/client";
import {
  allowedSources,
  sessionTextSources,
} from "../../employees/employee-sources";
import { admittedGroup, type Access, type Tx } from "./access";
import { reference, unavailable, type Request } from "./contract";
import { lexicalKey } from "../../employees/employee-terms";

export const children: Record<string, string[]> = {
  task: ["comment", "checklist", "thread"],
  thread: ["turn", "response"],
  topic: ["message"],
  group: ["group_message"],
};
export const parents: Record<string, string> = Object.fromEntries(
  Object.entries(children).flatMap(([key, types]) =>
    types.map((type) => [type, key]),
  ),
);

type Filters = Pick<
  Extract<Request, { name: "search" }>["arguments"],
  "assignee" | "taskState" | "column"
>;
function taskSources(
  a: Access,
  want: (type: string) => boolean,
  filters: Filters,
) {
  const assignee =
    filters.assignee === "me"
      ? a.ownerId
      : filters.assignee
        ? reference(filters.assignee).id
        : null;
  const state = filters.taskState;
  // Shared boards expose the human projection and their own workflow. Never
  // follow a share to the origin project's execution or private associations.
  const tasks = Prisma.sql`
    FROM "Task" t
    JOIN "TaskBoardEntry" origin ON origin."taskId"=t.id
    JOIN "TaskBoard" board ON board.id=origin."boardId"
    JOIN "Project" source ON source.id=board."projectId" AND source."workspaceId"=t."workspaceId"
    LEFT JOIN "TaskHumanState" h ON h."taskId"=t.id
    WHERE t."workspaceId"=${a.workspaceId} AND h."deletedAt" IS NULL
      AND (origin."boardId"=${a.boardId} OR EXISTS (
        SELECT 1 FROM "TaskSharedBoardEntry" se WHERE se."taskId"=t.id AND se."boardId"=${a.boardId}))
      ${assignee ? Prisma.sql`AND EXISTS(SELECT 1 FROM "TaskAssignee" aa WHERE aa."taskId"=t.id AND aa."userId"=${assignee})` : Prisma.empty}
      ${state ? Prisma.sql`AND (h."archivedAt" IS NOT NULL OR source."archivedAt" IS NOT NULL)=${state === "archived"}` : Prisma.empty}
      ${state === "open" || state === "completed" ? Prisma.sql`AND h.completed=${state === "completed"}` : Prisma.empty}
      ${
        filters.column
          ? Prisma.sql`AND EXISTS(
        SELECT 1 FROM "TaskBoardStatus" st WHERE st."boardId"=${a.boardId} AND employee_lexical_key(st.name)=${lexicalKey(filters.column)}
          AND (st.id=origin."statusId" OR EXISTS(SELECT 1 FROM "TaskSharedBoardEntry" se WHERE se."taskId"=t.id AND se."boardId"=st."boardId" AND se."statusId"=st.id)))`
          : Prisma.empty
      }`;
  const result: Prisma.Sql[] = [];
  if (want("task"))
    result.push(Prisma.sql`
    SELECT 'task'::text AS type,t.id,t.title,t.description AS body,
      coalesce(h."updatedAt",t."updatedAt") AT TIME ZONE 'UTC' AS at,coalesce(h.revision,0)::text AS revision,
      NULL::text AS parent,NULL::text AS role ${tasks}`);
  if (want("comment"))
    result.push(Prisma.sql`
    SELECT 'comment'::text AS type,c.id,x.title,c.body,c."createdAt" AT TIME ZONE 'UTC' AS at,c.revision::text AS revision,
      c."taskId" AS parent,c."authorId" AS role
    FROM (SELECT t.id,t.title ${tasks}) x JOIN "TaskComment" c ON c."taskId"=x.id`);
  if (want("checklist"))
    result.push(Prisma.sql`
    SELECT 'checklist'::text AS type,c.id,c.title,CASE WHEN c.completed THEN 'Complete' ELSE 'Open' END AS body,
      c."updatedAt" AT TIME ZONE 'UTC' AS at,c."updatedAt"::text AS revision,c."taskId" AS parent,c."assigneeId" AS role
    FROM (SELECT t.id ${tasks}) x JOIN "TaskChecklistItem" c ON c."taskId"=x.id`);
  return result;
}
function threadSources(a: Access, want: (type: string) => boolean) {
  const managed =
    a.grants.has("projects.files.read") && a.grants.has("projects.files.write");
  const sessions = Prisma.sql`
    FROM "ProboxAiSession" s JOIN "Task" t ON t.id=s."taskId"
    JOIN "TaskBoardEntry" e ON e."taskId"=t.id
    LEFT JOIN "TaskHumanState" h ON h."taskId"=t.id
    WHERE s."workspaceId"=${a.workspaceId} AND t."workspaceId"=${a.workspaceId} AND t."managerId"=${a.ownerId}
      AND e."boardId"=${a.boardId} AND h."deletedAt" IS NULL
      AND (s."selectedProjectId" IS NULL OR s."selectedProjectId"=${a.projectId})
      AND (s."managedWorkspaceId" IS NULL OR (${managed} AND s."creatorId"=${a.ownerId} AND s."selectedProjectId"=${a.projectId}
        AND EXISTS(SELECT 1 FROM "LibraryBinding" l WHERE l."sessionId"=s.id AND l."projectId"=${a.projectId})))`;
  const result = sessionTextSources(sessions, want);
  if (want("thread"))
    result.push(Prisma.sql`
    SELECT 'thread'::text AS type,s.id,t.title,s.status::text AS body,s."updatedAt" AT TIME ZONE 'UTC' AS at,
    s."updatedAt"::text AS revision,s."taskId" AS parent,NULL::text AS role ${sessions}`);
  return result;
}

// All paths, including exact IDs, time windows, timelines and dense candidates,
// intersect the same live relation before scoring, limiting or projecting.
export async function sourceRows(
  tx: Tx,
  a: Access,
  types: string[] = a.sources,
  within?: string,
  filters: Filters = {},
) {
  const parent = within ? reference(within) : undefined;
  if (
    parent &&
    (!children[parent.type] ||
      (parent.type === "group" && parent.id !== a.group?.id))
  )
    throw unavailable();
  const want = (type: string) =>
    a.sources.includes(type) &&
    types.includes(type) &&
    (!parent || children[parent.type]!.includes(type));
  const shared = [
    "article",
    "draft",
    "file",
    "job",
    "message",
    "memory",
  ].filter(want);
  const queries = [
    await allowedSources(
      tx,
      { ...a, id: a.employee?.id, capabilities: a.employee?.capabilities },
      a.grants,
      new Set(shared),
    ),
    ...taskSources(a, want, filters),
    ...threadSources(a, want),
  ];
  if (want("topic") && a.employee)
    queries.push(Prisma.sql`
    SELECT 'topic'::text AS type,t.id,t.title,''::text AS body,t."createdAt" AS at,t.id AS revision,NULL::text AS parent,NULL::text AS role
    FROM "EmployeeTopic" t WHERE t."employeeId"=${a.employee.id}`);
  if (want("person"))
    queries.push(Prisma.sql`
    SELECT 'person'::text AS type,u.id,coalesce(nullif(concat_ws(' ', nullif(u."firstName", ''), nullif(u."lastName", '')), ''),u."fullName") AS title,
      coalesce('@'||u.username,'') AS body,u."createdAt" AT TIME ZONE 'UTC' AS at,u.id AS revision,NULL::text AS parent,NULL::text AS role
    FROM "User" u WHERE u."workspaceId"=${a.workspaceId} AND u.status='OPEN' AND (u.id=${a.creatorId} OR EXISTS(
      SELECT 1 FROM "ProjectMember" m WHERE m."projectId"=${a.projectId} AND m."userId"=u.id))`);
  if (want("group_message")) {
    const g = await admittedGroup(tx, a);
    queries.push(Prisma.sql`
      SELECT 'group_message'::text AS type,m.id,'Selected group'::text AS title,m.text AS body,m."createdAt" AT TIME ZONE 'UTC' AS at,
        m.sequence::text AS revision,m."groupId" AS parent,m."authorId" AS role
      FROM "ChatGroupMessage" m WHERE m."groupId"=${g.id} AND m."topicId" IS NOT DISTINCT FROM ${g.topicId}::uuid
        AND m.sequence>${g.lower} AND m.sequence<=${g.upper}`);
  }
  const rows = Prisma.join(queries, " UNION ALL ");
  return parent
    ? Prisma.sql`SELECT * FROM (${rows}) d WHERE parent=${parent.id}`
    : rows;
}
