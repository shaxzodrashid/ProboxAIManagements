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
  canDelegateSession,
  sessionTarget,
  employeeInputs,
} from "./employee-session-policy";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import { validateSelection } from "./employee-session-options";
import { assignmentDigest, delegatedTool } from "./employee-tools";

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
    (tool && !grants.has("sessions.manage"))
  )
    throw new ForbiddenException();
  if (target.taskId === "new") {
    if (!e.capabilities.includes("task") || !grants.has("tasks.create"))
      throw new ForbiddenException();
    task = await reviewTask(tx, e, step.title, step.instruction);
  }
  return {
    target,
    tool,
    task,
    digest: assignmentDigest(target, step.instruction, tool, task?.digest),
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
) {
  const { target, task, tool, digest } = await sessionProposal(
    tx,
    e,
    step,
    grants,
  );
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
    const assigned = await tx.task.findFirst({
      where: {
        id: target.taskId,
        managerId: e.ownerId,
        boardEntry: { status: { board: { projectId: p } } },
      },
      select: { id: true },
    });
    if (
      !assigned ||
      (target.jobId && (await entry(tx, p, target.jobId)).kind !== "job")
    )
      throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
    return {};
  }
  const taskId = await createEmployeeTask(
    tx,
    e,
    { ...step, reviewerId: step.reviewerId ?? e.ownerId, digest: task.digest },
    step.instruction,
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
  return {
    target: resolved,
    digest: assignmentDigest(resolved, step.instruction, tool),
  };
}
