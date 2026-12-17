import { Prisma } from "@prisma/client";
import { employeeSessionAuthority } from "../../employees/employee-session-policy";
import type { LibrarySessions } from "../../library/library-sessions.service";
import { groupMessageLowerBoundary } from "../../groups/group-message-visibility";
import { lockWorkspace } from "../../prisma/workspace-lock";
import { historyText } from "../../sessions/session-history";
import { profileId, contextSelector, type Install } from "../plugin-types";
import {
  contextPolicy,
  groupSelection,
  unavailable,
  type Binding,
  type Request,
} from "./contract";

export type Tx = Prisma.TransactionClient;
export type Access = Awaited<ReturnType<typeof authorize>>;
type Admission = {
  workspaceId: string;
  name: string;
  description: string | null;
  creatorId: string;
  member: boolean;
  boardId: string | null;
  taskId: string;
  managed: boolean;
  employeeWorkId: string | null;
  grants: string[];
  permission: string;
  prompt: string;
  version: string;
  inventory: Install["inventory"];
  approvals: Install["approvals"];
};

// The project and identity come exclusively from the runner. Recheck the
// lease, account, project, current installation and authority on every call.
export async function authorize(
  tx: Tx,
  b: Binding,
  request: Request,
  approved: boolean,
  library: LibrarySessions,
) {
  const [a] = await tx.$queryRaw<Admission[]>`
  SELECT p."workspaceId",p.name,p.description,p."creatorId",b.id AS "boardId",t.id AS "taskId",
    s."managedWorkspaceId" IS NOT NULL AS managed,s."employeeWorkId",v.prompt,
    coalesce(v."executionPermission",'sessions.manage') AS permission,
    i.version,i.inventory,i.approvals,m."userId" IS NOT NULL AS member,
    ARRAY(SELECT DISTINCT rp."permissionKey" FROM "UserRoleAssignment" a
      JOIN "Role" r ON r.id=a."roleId" AND r."workspaceId"=p."workspaceId"
      JOIN "RolePermission" rp ON rp."roleId"=r.id
      WHERE a."workspaceId"=p."workspaceId" AND a."userId"=u.id) AS grants
  FROM "ProboxAiTurn" v JOIN "ProboxAiSession" s ON s.id=v."sessionId"
  JOIN "User" u ON u.id=v."requestedById" AND u."workspaceId"=s."workspaceId" AND u.status='OPEN'
  JOIN "Task" t ON t.id=s."taskId" AND t."managerId"=u.id AND t."workspaceId"=s."workspaceId"
  JOIN "Project" p ON p.id=s."selectedProjectId" AND p."workspaceId"=s."workspaceId"
  JOIN "Department" d ON d.id=p."departmentId" AND d."workspaceId"=p."workspaceId" AND d.status='ACTIVE'
  JOIN "ProjectPlugin" i ON i."projectId"=p.id AND i.id=${b.installationId} AND i.selector=${contextSelector}
  LEFT JOIN "ProjectMember" m ON m."projectId"=p.id AND m."userId"=u.id
  LEFT JOIN "TaskBoard" b ON b."projectId"=p.id
  WHERE s.id=${b.sessionId} AND v.id=${b.turnId} AND u.id=${b.userId} AND p.id=${b.projectId}
    AND p.status='READY' AND p."archivedAt" IS NULL AND v.status='RUNNING' AND s.status='RUNNING'
    AND s."interruptRequestedAt" IS NULL
    AND s."runOwner"=${b.runOwner} AND s."runLeaseExpiresAt">clock_timestamp() AT TIME ZONE 'UTC'
    AND s."pluginProfile"=${profileId(b)}
  `;
  if (!a) throw unavailable();
  const grants = new Set(a.grants);
  if (
    !grants.has("projects.read") ||
    !["sessions.create", "sessions.manage"].includes(a.permission) ||
    !grants.has(a.permission) ||
    (!a.member && !grants.has("projects.manage-all"))
  )
    throw unavailable();
  if (a.employeeWorkId) {
    const { e, target } = await employeeSessionAuthority(
      tx,
      a.employeeWorkId,
      b.sessionId,
    );
    if (
      !target.model ||
      e.ownerId !== b.userId ||
      e.projectId !== b.projectId ||
      target.taskId !== a.taskId
    )
      throw unavailable();
  }
  const mode = contextPolicy(
    {
      id: b.installationId,
      selector: contextSelector,
      version: a.version,
      inventory: a.inventory,
      approvals: a.approvals,
    },
    request.name,
  );
  if (mode === "deny" || (mode === "prompt" && !approved)) throw unavailable();
  if (a.managed)
    await library.check(tx, b.userId, b.projectId, b.sessionId, true);
  const employee =
    a.member && grants.has("employees.manage-own")
      ? await tx.projectEmployee.findFirst({
          where: {
            workspaceId: a.workspaceId,
            projectId: b.projectId,
            ownerId: b.userId,
          },
          select: {
            id: true,
            projectId: true,
            workspaceId: true,
            name: true,
            capabilities: true,
            paused: true,
          },
        })
      : null;
  const group = groupSelection(a.prompt);
  const boardId = a.member ? a.boardId : null;
  const spaces = a.member || a.creatorId === b.userId;
  const sources = [
    ...(spaces ? ["article", "draft"] : []),
    ...(boardId ? ["task", "comment", "checklist"] : []),
    ...(boardId && grants.has("sessions.read")
      ? ["thread", "turn", "response"]
      : []),
    ...(employee ? ["topic", "message", "memory"] : []),
    ...(grants.has("projects.files.read") ? ["file", "job"] : []),
    ...(spaces || grants.has("projects.read-all") ? ["person"] : []),
    ...(group ? ["group_message"] : []),
  ];
  return {
    projectId: b.projectId,
    ownerId: b.userId,
    workspaceId: a.workspaceId,
    creatorId: a.creatorId,
    project: {
      id: b.projectId,
      name: historyText(a.name),
      description: a.description
        ? historyText(a.description).slice(0, 1500)
        : null,
    },
    taskId: a.taskId,
    sessionId: b.sessionId,
    boardId,
    employee,
    grants,
    sources,
    group,
  };
}

export async function admittedGroup(tx: Tx, a: Access) {
  const g = a.group;
  if (!g) throw unavailable();
  // Same lock order and frozen topic boundary as the group history reader.
  await lockWorkspace(tx, a.workspaceId);
  await tx.$queryRaw`SELECT id FROM "ChatGroup" WHERE id=${g.id} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${a.ownerId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "accountId" FROM "ChatGroupMembership" WHERE "groupId"=${g.id} AND "accountId"=${a.ownerId} FOR UPDATE`;
  const member = await tx.chatGroupMembership.findUnique({
    where: { groupId_accountId: { groupId: g.id, accountId: a.ownerId } },
  });
  const group = await tx.chatGroup.findUnique({
    where: { id: g.id },
    select: { lastMessageSequence: true },
  });
  if (!member || !group) throw unavailable();
  const upper = group.lastMessageSequence;
  const lower = await groupMessageLowerBoundary(
    tx,
    member,
    g.topicId,
    upper,
    "readGroupHistory",
  );
  return { ...g, lower, upper };
}
