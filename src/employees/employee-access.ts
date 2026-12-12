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
  new NotFoundException("Project employee unavailable");
export async function employeeAccess(
  tx: Tx,
  actor: Scope,
  projectId: string,
  write = false,
) {
  if (write) await lockWorkspace(tx, actor.workspaceId);
  const project = await tx.project.findFirst({
    where: {
      id: projectId,
      workspaceId: actor.workspaceId,
      members: {
        some: {
          userId: actor.id,
          user: { status: "OPEN", workspaceId: actor.workspaceId },
        },
      },
    },
    select: {
      status: true,
      archivedAt: true,
      members: {
        where: { userId: actor.id },
        select: {
          user: {
            select: {
              roleAssignments: {
                where: { workspaceId: actor.workspaceId },
                select: {
                  role: {
                    select: {
                      permissions: { select: { permissionKey: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!project?.members[0]) throw unavailable();
  const grants = new Set(
    project.members[0].user.roleAssignments.flatMap((a) =>
      a.role.permissions.map((p) => p.permissionKey),
    ),
  );
  if (!grants.has("projects.read") || !grants.has("employees.manage-own"))
    throw new ForbiddenException("Project employee access required");
  if (write && (project.status !== "READY" || project.archivedAt))
    throw new ConflictException("Project is inactive");
  return grants;
}
export function ownerOf(e: ProjectEmployee): Scope {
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
    mandate: e.mandate,
    plannerModel: e.plannerModel,
    workerModel: e.workerModel,
    capabilities: e.capabilities,
    maxCalls: e.maxCalls,
    dailyCalls: e.dailyCalls,
    autonomous: e.autonomous,
    paused: e.paused,
    revision: e.revision,
  };
}
