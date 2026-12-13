import { ConflictException } from "@nestjs/common";
import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import { availableRevision, entry } from "../library/library-policy";
import type { Tx } from "./employee-access";
import { sourceRefs } from "./employee-search";
import { sessionTarget, sessionEvidence } from "./employee-session-policy";

// The planner cannot supply a replacement ID. The only eligible file comes
// from this employee's committed output receipt for this same assignment.
export async function mediaVersion(
  tx: Tx,
  e: ProjectEmployee,
  old: EmployeeWork,
) {
  if (old.kind !== "session" || !old.artifactId || old.state !== "done")
    throw new ConflictException("SOURCE_CHANGED");
  const dest = sessionTarget(old.target);
  const saved = await tx.libraryIntent.findFirst({
    where: {
      projectId: e.projectId,
      actorId: e.ownerId,
      sessionId: old.artifactId,
      requestId: old.id,
      state: "saved",
    },
  });
  const session = await sessionEvidence(tx, e, old.artifactId);
  if (
    !dest.plugin ||
    !saved ||
    !session ||
    session.employeeWorkId !== old.id ||
    session.taskId !== dest.taskId ||
    session.libraryBinding?.jobId !== dest.jobId
  )
    throw new ConflictException("SOURCE_CHANGED");
  const version = await availableRevision(tx, e.projectId, saved.id);
  const file = await entry(tx, e.projectId, version.entryId);
  const latest = await tx.libraryRevision.findFirst({
    where: { projectId: e.projectId, entryId: file.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  const proof = sourceRefs(old.sourceRefs).find(
    (r) => r.type === "file" && r.id === file.id,
  );
  if (
    version.authorId !== e.ownerId ||
    version.sessionId !== old.artifactId ||
    version.sha256 !== saved.sha256 ||
    file.parentId !== dest.jobId ||
    version.jobId !== dest.jobId ||
    latest?.id !== version.id ||
    file.updatedAt.toISOString() !== proof?.version
  )
    throw new ConflictException("SOURCE_CHANGED");
  return {
    fileId: file.id,
    target: { ...dest, inputRevisionIds: [version.id] },
  };
}
export async function replacementFile(
  tx: Tx,
  e: ProjectEmployee,
  s: EmployeeWork,
) {
  if (!s.replacesWorkId) return;
  const run = await tx.employeeRun.findUniqueOrThrow({
    where: { id: s.runId },
  });
  const old = await tx.employeeWork.findFirst({
    where: {
      id: s.replacesWorkId,
      kind: "session",
      state: "done",
      run: {
        initiativeId: run.initiativeId,
        revision: { lt: run.revision },
        topic: { employeeId: e.id },
      },
    },
  });
  if (!old) throw new ConflictException("SOURCE_CHANGED");
  const { fileId, target } = await mediaVersion(tx, e, old);
  const current = sessionTarget(s.target);
  if (
    target.plugin !== current.plugin ||
    current.taskId !== target.taskId ||
    current.jobId !== target.jobId ||
    current.inputRevisionIds.length !== 1 ||
    current.inputRevisionIds[0] !== target.inputRevisionIds[0]
  )
    throw new ConflictException("SOURCE_CHANGED");
  return fileId;
}
