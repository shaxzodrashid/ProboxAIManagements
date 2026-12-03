import { hasPermission, Permissions } from "./permission.catalog";

export function projectReadAccess(
  actor: { id: string; permissions: readonly string[] },
  project: { readAccessEnabled: boolean; members: { userId: string }[] },
) {
  const sensitive =
    hasPermission(actor, Permissions.PROJECTS_READ_ALL) ||
    project.members.some((member) => member.userId === actor.id);
  return { sensitive, allowed: sensitive || project.readAccessEnabled };
}
