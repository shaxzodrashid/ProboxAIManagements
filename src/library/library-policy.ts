import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
export type Tx = Prisma.TransactionClient;
export const hash = (v: Buffer | string) =>
  createHash("sha256").update(v).digest("hex");
export const missing = () => new NotFoundException("Library item unavailable");
export const conflict = (message: string) => new ConflictException(message);
export function label(value: string) {
  const name = typeof value === "string" ? value.normalize("NFC").trim() : "";
  if (
    !name ||
    [...name].length > 160 ||
    [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
    /[<>:"/\\|?*]/u.test(name) ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
    throw new BadRequestException("Use a valid file or folder name");
  return name;
}
export const nameKey = (n: string) => n.normalize("NFKC").toLowerCase();
export async function libraryAccess(
  tx: Tx,
  actorId: string,
  projectId: string,
  permission = "projects.files.read",
  write = false,
) {
  // Membership/role mutations take the workspace FOR UPDATE. Independent libraries share this read lock.
  if (write) {
    await tx.$queryRaw`SELECT w.id FROM "Workspace" w JOIN "Project" p ON p."workspaceId"=w.id WHERE p.id=${projectId} FOR SHARE OF w`;
    await tx.$queryRaw`SELECT id FROM "Project" WHERE id=${projectId} FOR NO KEY UPDATE`;
  }
  const project = await tx.project.findUnique({
    where: { id: projectId },
    select: {
      workspaceId: true,
      status: true,
      archivedAt: true,
      department: { select: { workspaceId: true, status: true } },
      creatorId: true,
      members: { where: { userId: actorId }, select: { userId: true } },
    },
  });
  if (!project || project.department.workspaceId !== project.workspaceId)
    throw missing();
  const actor = await tx.user.findFirst({
    where: { id: actorId, workspaceId: project.workspaceId, status: "OPEN" },
    select: {
      roleAssignments: {
        select: {
          role: {
            select: { permissions: { select: { permissionKey: true } } },
          },
        },
      },
    },
  });
  if (!actor) throw missing();
  const grants = new Set(
    actor.roleAssignments.flatMap((a) =>
      a.role.permissions.map((p) => p.permissionKey),
    ),
  );
  const member =
    project.members.length > 0 ||
    project.creatorId === actorId ||
    grants.has("projects.manage-all");
  if (!member && (write || !grants.has("projects.read-all"))) throw missing();
  if (!grants.has("projects.files.read") || !grants.has(permission))
    throw new ForbiddenException("Library permission required");
  if (project.status !== "READY" || (write && project.archivedAt))
    throw conflict("Project unavailable for this operation");
  const executionMember =
    project.members.length > 0 || grants.has("projects.manage-all");
  const canExecute =
    executionMember &&
    project.department.status === "ACTIVE" &&
    !project.archivedAt &&
    grants.has("projects.files.write");
  return {
    canExecute,
    canCustomize:
      member &&
      !project.archivedAt &&
      grants.has("projects.files.write") &&
      (project.creatorId === actorId ||
        grants.has("projects.update") ||
        grants.has("projects.manage-all")),
    canManageSessions: canExecute && grants.has("sessions.manage"),
    canStartSession: canExecute && grants.has("sessions.create"),
    canReadSessions: member && grants.has("sessions.read"),
    canWrite:
      member && !project.archivedAt && grants.has("projects.files.write"),
    canTrash:
      member && !project.archivedAt && grants.has("projects.files.delete"),
    canApprove:
      member &&
      !project.archivedAt &&
      grants.has("projects.update") &&
      grants.has("projects.files.write"),
  };
}
export function canSelectOutput(b: {
  expiresAt: Date;
  session: { status: string; stopConfirmation: string };
}) {
  return (
    b.expiresAt > new Date() &&
    b.session.stopConfirmation === "LOCAL_EXIT_OBSERVED" &&
    ["COMPLETED", "FAILED", "INTERRUPTED"].includes(b.session.status)
  );
}
export async function entry(tx: Tx, p: string, id: string, hidden = false) {
  const e = await tx.libraryEntry.findFirst({
    where: { projectId: p, id, ...(!hidden ? { trashDepth: 0 } : {}) },
  });
  if (!e) throw missing();
  return e;
}
export function audit(
  tx: Tx,
  projectId: string,
  entryId: string,
  actorId: string,
  action: string,
  detail: Prisma.InputJsonObject = {},
) {
  return tx.libraryEvent.create({
    data: { projectId, entryId, actorId, action, detail },
  });
}
export const publicRevision = {
  id: true,
  entryId: true,
  jobId: true,
  sessionId: true,
  requestedName: true,
  sha256: true,
  size: true,
  createdAt: true,
  authorId: true,
} as const;
export async function availableRevision(tx: Tx, projectId: string, id: string) {
  const r = await tx.libraryRevision.findFirst({
    where: {
      id,
      projectId,
      file: { trashDepth: 0 },
      OR: [{ jobId: null }, { job: { trashDepth: 0 } }],
    },
  });
  if (!r) throw missing();
  return r;
}
