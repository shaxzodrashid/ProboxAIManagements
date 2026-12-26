import { HttpException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { operationError } from "../openapi/operation-errors";
import { assertCurrentManagement } from "../prisma/current-management";
import { lockWorkspace } from "../prisma/workspace-lock";

export function articleScope(missing: () => HttpException, action: string) {
  return async (
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    projectId: string,
    write: boolean | "removePublication" = false,
    capability = "projects.read",
  ) => {
    if (actor.type !== undefined && actor.type !== "access") throw missing();
    // Readers can overlap while blocking the same lifecycle and authority
    // changes as the exclusive write lock. Recheck grants after acquiring it.
    if (write) await lockWorkspace(tx, actor.workspaceId);
    else
      await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${actor.workspaceId} FOR SHARE`;
    await assertCurrentManagement(tx, actor.workspaceId, actor.id, capability);
    const project = await tx.project.findFirst({
      where: {
        id: projectId,
        workspaceId: actor.workspaceId,
        OR: [
          { creatorId: actor.id },
          { members: { some: { userId: actor.id } } },
        ],
      },
      select: { creatorId: true, archivedAt: true, status: true },
    });
    if (!project) throw missing();
    if (write === "removePublication") {
      if (project.creatorId !== actor.id) throw missing();
      await assertCurrentManagement(
        tx,
        actor.workspaceId,
        actor.id,
        "articles.edit",
      );
    }
    if (write && (project.archivedAt || project.status === "DELETING"))
      throw operationError(
        409,
        "ARTICLE_PROJECT_INACTIVE",
        action === "articleResolution"
          ? "Project lifecycle blocks article review changes"
          : "Project lifecycle blocks article changes",
        action,
      );
    return project;
  };
}
