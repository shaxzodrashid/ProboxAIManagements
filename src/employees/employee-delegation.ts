import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import {
  audit,
  availableRevision,
  entry,
  libraryAccess,
  nameKey,
} from "../library/library-policy";
import type { Tx } from "./employee-access";
import { createEmployeeTask, reviewTask } from "./employee-effects";
import {
  assignedSessionTask,
  canDelegateSession,
  sessionTarget,
  employeeInputs,
} from "./employee-session-policy";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import { validateSelection } from "./employee-session-options";
import { assignmentDigest, delegatedTool } from "./employee-tools";
import { fingerprint } from "./employee-contract";
import { sourceRefs } from "./employee-search";
import { employeeProjectRoot } from "./employee-project-sources";
import { captureDeletionVersions } from "./employee-deletion-guard";

// A fresh, isolated job can only deliver its own generated PNG. Existing
// destinations, private inputs and edits keep their separate checkpoints.
export function isNewImage(step: EmployeeWork) {
  if (step.kind !== "session" || step.artifactId || step.replacesWorkId)
    return false;
  const target = sessionTarget(step.target, true);
  return (
    target.plugin === "image-editor" &&
    target.taskId === "new" &&
    target.jobId === "new" &&
    target.sandbox === "workspace-write" &&
    !target.inputRevisionIds.length &&
    !target.attachmentIds?.length &&
    !sourceRefs(step.sourceRefs).some((r) =>
      [
        "attachment",
        "upload_handle",
        "revision",
        "project_path",
        "session_history",
        "session_status",
        "draft",
      ].includes(r.type),
    )
  );
}

// Bind the reviewed export to the *resolved* assignment, including the IDs
// allocated by the server, model, permissions, tool installation and inputs.
export function imageApprovalHash(
  e: ProjectEmployee,
  step: EmployeeWork,
  digest: string,
) {
  return fingerprint([
    "image-export-v1",
    e.id,
    e.ownerId,
    e.projectId,
    e.revision,
    step.runId,
    step.id,
    step.title,
    step.dependencies,
    step.sourceRefs,
    digest,
  ]);
}

export async function sessionProposal(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  grants: Set<string>,
) {
  const target = sessionTarget(step.target, true);
  await employeeInputs(tx, e, step, target);
  const tool = await delegatedTool(tx, e.projectId, e.ownerId, target.plugin);
  let task;
  if (
    !canDelegateSession(grants, target.jobId) ||
    (target.deletePaths && !grants.has("projects.files.delete")) ||
    (tool && !grants.has("sessions.manage"))
  )
    throw new ForbiddenException();
  if (target.taskId === "new") {
    if (!e.capabilities.includes("task") || !grants.has("tasks.create"))
      throw new ForbiddenException();
    task = await reviewTask(tx, e, step.title, step.instruction);
  }
  const deletionVersions = target.deletePaths
    ? await captureDeletionVersions(
        await employeeProjectRoot(tx, e, grants),
        target.deletePaths,
      )
    : [];
  return {
    target,
    tool,
    task,
    deletionVersions,
    digest: assignmentDigest(
      target,
      step.instruction,
      tool,
      task?.digest,
      deletionVersions,
    ),
  };
}

// Provision exactly the reviewed assignment, atomically with its decision.
// Only media needs a dedicated output folder.
export async function approveAssignment(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  grants: Set<string>,
  catalog: ModelCatalogService,
  includeImageExport = false,
  privateContext = false,
) {
  if (includeImageExport && (!e.autoReview || !isNewImage(step)))
    throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
  const { target, task, tool, digest, deletionVersions } =
    await sessionProposal(tx, e, step, grants);
  if (step.digest !== digest)
    throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
  validateSelection(catalog, target);
  const p = e.projectId;
  if (
    target.jobId &&
    !(await libraryAccess(tx, e.ownerId, p, "projects.files.write", true))
      .canStartSession
  )
    throw new ForbiddenException();
  for (const id of target.inputRevisionIds) await availableRevision(tx, p, id);
  if (!task) {
    const assigned = await assignedSessionTask(tx, e, target.taskId);
    if (
      !assigned ||
      (target.jobId && (await entry(tx, p, target.jobId)).kind !== "job")
    )
      throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
    return { deletionVersions };
  }
  // The planner may have read private evidence even without selecting a
  // file for the runner. Its title and prompt must not become a shared card.
  const title = privateContext
    ? "AI Session " + step.id.slice(0, 8)
    : step.title;
  const body = privateContext ? "Delegated project work" : step.instruction;
  const card = privateContext ? await reviewTask(tx, e, title, body) : task;
  const taskId = await createEmployeeTask(
    tx,
    e,
    {
      ...step,
      title,
      reviewerId: step.reviewerId ?? e.ownerId,
      digest: card.digest,
    },
    body,
  );
  const resolved = { ...target, taskId };
  if (target.jobId) {
    const root = await tx.libraryEntry.findFirst({
      where: { id: p, projectId: p, kind: "root", trashDepth: 0 },
    });
    if (!root) {
      await tx.libraryEntry.create({
        data: {
          id: p,
          projectId: p,
          kind: "root",
          name: "Library",
          nameKey: "library",
          icon: "library",
          ownerId: e.ownerId,
        },
      });
      await audit(tx, p, p, e.ownerId, "library.created");
    }
    const name = (target.plugin === "video" ? "Video " : "Image ") + step.id;
    const job = await tx.libraryEntry.create({
      data: {
        projectId: p,
        parentId: p,
        ancestors: [p],
        kind: "job",
        name,
        nameKey: nameKey(name),
        ownerId: e.ownerId,
      },
    });
    await audit(tx, p, job.id, e.ownerId, "entry.created", {
      parentId: p,
      employeeWorkId: step.id,
    });
    resolved.jobId = job.id;
  }
  const resolvedDigest = assignmentDigest(
    resolved,
    step.instruction,
    tool,
    undefined,
    deletionVersions,
  );
  return {
    target: resolved,
    deletionVersions,
    digest: resolvedDigest,
    imageApprovalHash: includeImageExport
      ? imageApprovalHash(e, step, resolvedDigest)
      : null,
  };
}
