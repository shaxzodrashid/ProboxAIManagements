import { ForbiddenException, HttpException } from "@nestjs/common";
import { ProjectEmployee } from "@prisma/client";
import {
  libraryAccess,
  availableRevision,
  entry,
} from "../library/library-policy";
import { Tx, employeeAccess, ownerOf } from "./employee-access";
export type SessionTarget = {
  taskId: string;
  jobId: string;
  inputRevisionIds: string[];
};
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function sessionTarget(v: unknown): SessionTarget {
  const s = v as SessionTarget;
  if (
    !s ||
    typeof s !== "object" ||
    Object.keys(s).some(
      (k) => !["taskId", "jobId", "inputRevisionIds"].includes(k),
    ) ||
    !uuid.test(s.taskId) ||
    !uuid.test(s.jobId) ||
    !Array.isArray(s.inputRevisionIds) ||
    s.inputRevisionIds.length > 10 ||
    s.inputRevisionIds.some((id) => !uuid.test(id)) ||
    new Set(s.inputRevisionIds).size !== s.inputRevisionIds.length
  )
    throw new Error("Invalid managed Session target");
  return {
    taskId: s.taskId.toLowerCase(),
    jobId: s.jobId.toLowerCase(),
    inputRevisionIds: s.inputRevisionIds.map((x) => x.toLowerCase()).sort(),
  };
}
export async function employeeSessionAuthority(
  tx: Tx,
  workId: string,
  sessionId?: string,
  admissionFence?: number,
) {
  const step = await tx.employeeWork.findUnique({
    where: { id: workId },
    include: { run: { include: { topic: { include: { employee: true } } } } },
  });
  if (!step) throw new ForbiddenException("Employee assignment unavailable");
  const e = step.run.topic.employee;
  const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
  if (
    e.paused ||
    !e.capabilities.includes("session") ||
    step.run.policyRevision !== e.revision ||
    ["cancelled", "superseded", "completed"].includes(step.run.status) ||
    step.kind !== "session" ||
    !step.reviewerId ||
    step.decision !== "approve" ||
    !["queued", "leased"].includes(step.state) ||
    ![
      "sessions.create",
      "sessions.read",
      "projects.files.write",
      "projects.files.read",
    ].every((p) => grants.has(p)) ||
    (sessionId && step.artifactId !== sessionId) ||
    (admissionFence !== undefined &&
      (step.state !== "leased" ||
        step.fence !== admissionFence ||
        !step.leaseUntil ||
        step.leaseUntil <= new Date()))
  )
    throw new ForbiddenException("Employee Session authority changed");
  return { step, e, grants, target: sessionTarget(step.target) };
}
export function employeeExecutor() {
  const image = process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE,
    network = process.env.PROBOXAI_EMPLOYEE_SESSION_NETWORK,
    endpoint = process.env.PROBOXAI_EMPLOYEE_SESSION_GATEWAY,
    model = process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL;
  if (
    !image ||
    !/^[a-z0-9][a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image) ||
    !network ||
    !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(network) ||
    ["host", "bridge", "default", "none"].includes(network) ||
    !endpoint ||
    !model
  )
    return null;
  try {
    const u = new URL(endpoint);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      return null;
  } catch {
    return null;
  }
  return { image, network, endpoint, model };
}

export async function sessionEvidence(tx: Tx, e: ProjectEmployee, id: string) {
  const s = await tx.proboxAiSession.findFirst({
    where: {
      id,
      creatorId: e.ownerId,
      selectedProjectId: e.projectId,
      task: {
        managerId: e.ownerId,
        boardEntry: { status: { board: { projectId: e.projectId } } },
      },
    },
    include: { libraryBinding: { include: { inputs: true } } },
  });
  if (!s?.libraryBinding) return null;
  try {
    const rights = await libraryAccess(tx, e.ownerId, e.projectId);
    if (!rights.canReadSessions) return null;
    await entry(tx, e.projectId, s.libraryBinding.jobId);
    for (const input of s.libraryBinding.inputs)
      await availableRevision(tx, e.projectId, input.revisionId);
    return s;
  } catch (err) {
    if (
      err instanceof HttpException &&
      [403, 404, 409].includes(err.getStatus())
    )
      return null;
    throw err;
  }
}
