import { ConflictException } from "@nestjs/common";
import {
  Prisma,
  type EmployeeWork,
  type ProjectEmployee,
} from "@prisma/client";
import { availableRevision, entry } from "../library/library-policy";
import type { Tx } from "./employee-access";
import type { AttachmentMeta } from "./employee-attachments";
import { sourceRefs } from "./employee-search";
import { sessionTarget, sessionEvidence } from "./employee-session-policy";
import { liveRevisions } from "./employee-sources";
import { mediaFile } from "./employee-tools";

// A file notice links to the exact verified export without copying the bytes.
// Unchanged steps can move to a later revision of the same assignment. Match
// the notice to its original brief and keep checking the live work's sources.
export async function mediaReceipts(
  tx: Tx,
  e: ProjectEmployee,
  work: ReadonlyMap<string, Pick<EmployeeWork, "sourceRefs">>,
) {
  const receipts = new Map<string, AttachmentMeta>();
  if (!work.size) return receipts;
  type Output = Pick<
    AttachmentMeta,
    "messageId" | "id" | "name" | "size" | "sha256"
  > & {
    workId: string;
    plugin: string;
    entryId: string;
    sessionId: string;
    modelLed: boolean;
  };
  const rows = await tx.$queryRaw<Output[]>(Prisma.sql`
    SELECT m.id AS "messageId", w.id AS "workId", w.target->>'plugin' AS plugin,
      b.pro AS "modelLed", r.id, r."requestedName" AS name, r.size, r.sha256, r."entryId", r."sessionId"
    FROM "EmployeeWork" w
    JOIN "EmployeeRun" c ON c.id=w."runId"
    JOIN "EmployeeTopic" t ON t.id=c."topicId" AND t."employeeId"=${e.id}
    JOIN "EmployeeRun" b ON b."topicId"=t.id AND b."initiativeId"=c."initiativeId" AND b.revision<=c.revision
    JOIN "EmployeeMessage" m ON m."requestKey"=b.id||':file:'||w.id AND m."resultWorkId"=w.id
      AND m."topicId"=t.id AND m."replyToId"=b."messageId" AND m.role='employee'
    JOIN "LibraryIntent" i ON i."projectId"=${e.projectId} AND i."actorId"=${e.ownerId}
      AND i."requestId"=w.id AND i."sessionId"=w."artifactId" AND i.state='saved'
    JOIN (${liveRevisions(e.projectId)}) r ON r.id=i.id AND r."authorId"=i."actorId"
      AND r."sessionId"=i."sessionId" AND r."jobId"=w.target->>'jobId'
      AND r.sha256=i.sha256 AND r.size=i.size
    WHERE w.id=ANY(${[...work.keys()]}::text[]) AND w.kind='session' AND w.state='done'
      AND w.result=CASE WHEN b.pro THEN r.id ELSE r."requestedName" END`);
  for (const {
    workId,
    plugin,
    entryId,
    sessionId,
    modelLed,
    ...file
  } of rows) {
    const refs = sourceRefs(work.get(workId)?.sourceRefs);
    if (
      (plugin !== "image-editor" && plugin !== "video") ||
      file.name !== mediaFile(plugin, workId) ||
      !refs.some((r) => r.type === "file" && r.id === entryId) ||
      !refs.some((r) => r.type === "session" && r.id === sessionId) ||
      (modelLed &&
        !refs.some(
          (r) =>
            r.type === "revision" &&
            r.id === file.id &&
            r.version === file.sha256,
        ))
    )
      continue;
    receipts.set(workId, {
      ...file,
      libraryRevisionId: file.id,
      truncated: false,
      mime: plugin === "image-editor" ? "image/png" : "video/mp4",
    });
  }
  return receipts;
}

// Runs accepted before automatic PNG delivery may have no notice. Those
// outputs still need an explicit, inspected attachment in the final reply.
export async function deliveredImages(
  tx: Tx,
  e: ProjectEmployee,
  deps: EmployeeWork[],
) {
  const images = deps.filter(
    (d) =>
      d.kind === "session" && sessionTarget(d.target).plugin === "image-editor",
  );
  const receipts = await mediaReceipts(
    tx,
    e,
    new Map(images.map((d) => [d.id, d])),
  );
  const attached = new Map<string, string>();
  for (const d of images)
    if (d.result && receipts.get(d.id)?.libraryRevisionId === d.result)
      attached.set(d.id, d.result);
  return attached;
}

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
