import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, ProjectEmployee } from "@prisma/client";
import { lockWorkspace } from "../prisma/workspace-lock";
export type Tx = Prisma.TransactionClient;
export type Scope = { id: string; workspaceId: string };
export const unavailable = () =>
  new NotFoundException("Project agent unavailable");
export async function employeeAccess(
  tx: Tx,
  actor: Scope,
  projectId: string,
  write = false,
) {
  if (write) await lockWorkspace(tx, actor.workspaceId);
  // One consistent permission read per fence. Keep membership distinct from
  // an empty role set, and never reuse a cached grant after provider I/O.
  const [project] = await tx.$queryRaw<
    {
      status: string;
      archivedAt: Date | null;
      permissions: string[];
    }[]
  >`
    SELECT p.status::text, p."archivedAt", ARRAY(
      SELECT DISTINCT rp."permissionKey"
      FROM "UserRoleAssignment" a
      JOIN "Role" r ON r.id=a."roleId" AND r."workspaceId"=a."workspaceId"
      JOIN "RolePermission" rp ON rp."roleId"=r.id
      WHERE a."workspaceId"=p."workspaceId" AND a."userId"=u.id
    ) AS permissions
    FROM "Project" p
    JOIN "ProjectMember" m ON m."projectId"=p.id AND m."userId"=${actor.id}
    JOIN "User" u ON u.id=m."userId" AND u."workspaceId"=p."workspaceId" AND u.status='OPEN'
    WHERE p.id=${projectId} AND p."workspaceId"=${actor.workspaceId}
  `;
  if (!project) throw unavailable();
  const grants = new Set(project.permissions);
  if (!grants.has("projects.read") || !grants.has("employees.manage-own"))
    throw new ForbiddenException("Project agent access required");
  if (write && (project.status !== "READY" || project.archivedAt))
    throw new ConflictException("Project is inactive");
  return grants;
}
export function ownerOf(
  e: Pick<ProjectEmployee, "ownerId" | "workspaceId">,
): Scope {
  return { id: e.ownerId, workspaceId: e.workspaceId };
}
export async function ownedEmployee(
  tx: Tx,
  actor: Scope,
  projectId: string,
  write = false,
) {
  const grants = await employeeAccess(tx, actor, projectId, write);
  const employee = await tx.projectEmployee.findUnique({
    where: { projectId_ownerId: { projectId, ownerId: actor.id } },
  });
  if (!employee) throw unavailable();
  return { employee, grants };
}
export function employeeSettings(e: ProjectEmployee) {
  return {
    id: e.id,
    projectId: e.projectId,
    name: e.name,
    avatar: e.avatar,
    mandate: e.mandate,
    plannerModel: e.plannerModel,
    workerModel: e.workerModel,
    priorities: e.priorities,
    decisionProvider: e.decisionProvider,
    decisionFallback: e.decisionFallback,
    decisionReview: e.decisionReview,
    capabilities: e.capabilities,
    maxCalls: e.maxCalls,
    dailyCalls: e.dailyCalls,
    autonomous: e.autonomous,
    autoReview: e.autoReview,
    paused: e.paused,
    revision: e.revision,
  };
}
