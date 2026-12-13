import { ForbiddenException, HttpException } from "@nestjs/common";
import { EmployeeWork, ProjectEmployee } from "@prisma/client";
import {
  libraryAccess,
  availableRevision,
  entry,
} from "../library/library-policy";
import { Tx, employeeAccess, ownerOf } from "./employee-access";
import {
  EmployeeModelCatalog,
  type ModelRoute,
} from "./employee-model-catalog";
import {
  assignmentDigest,
  delegatedTool,
  type MediaTool,
} from "./employee-tools";
export type SessionTarget = {
  plugin?: MediaTool;
  taskId: string;
  jobId: string;
  inputRevisionIds: string[];
};
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function sessionTarget(v: unknown, proposal = false): SessionTarget {
  const s = v as SessionTarget;
  const provision =
    proposal && s?.plugin && s.taskId === "new" && s.jobId === "new";
  if (
    !s ||
    typeof s !== "object" ||
    Object.keys(s).some(
      (k) => !["taskId", "jobId", "inputRevisionIds", "plugin"].includes(k),
    ) ||
    (s.plugin !== undefined &&
      s.plugin !== "image-editor" &&
      s.plugin !== "video") ||
    typeof s.taskId !== "string" ||
    typeof s.jobId !== "string" ||
    (!provision && (!uuid.test(s.taskId) || !uuid.test(s.jobId))) ||
    !Array.isArray(s.inputRevisionIds) ||
    s.inputRevisionIds.length > 10 ||
    s.inputRevisionIds.some((id) => typeof id !== "string" || !uuid.test(id)) ||
    new Set(s.inputRevisionIds.map((x) => x.toLowerCase())).size !==
      s.inputRevisionIds.length
  )
    throw new Error("Invalid managed Session target");
  return {
    ...(s.plugin ? { plugin: s.plugin } : {}),
    taskId: s.taskId.toLowerCase(),
    jobId: s.jobId.toLowerCase(),
    inputRevisionIds: s.inputRevisionIds.map((x) => x.toLowerCase()).sort(),
  };
}
export function authorizedAssignment(step: EmployeeWork, e: ProjectEmployee) {
  return (
    (step.decision === "approve" && step.reviewerId === e.ownerId) ||
    (step.decision === "auto_review" &&
      e.autoReview &&
      step.reviewerId === e.id) ||
    (step.decision === "delegated" && e.autonomous && step.reviewerId === e.id)
  );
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
    [
      "cancelled",
      "superseded",
      "completed",
      "stopping",
      "needs_verification",
    ].includes(step.run.status) ||
    step.kind !== "session" ||
    !authorizedAssignment(step, e) ||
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
  const target = sessionTarget(step.target);
  const tool = await delegatedTool(tx, e.projectId, e.ownerId, target.plugin);
  if (
    tool &&
    (!grants.has("sessions.manage") ||
      step.digest !== assignmentDigest(target, step.instruction, tool))
  )
    throw new ForbiddenException("Employee tool delegation changed");
  return { step, e, grants, target, tool };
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

// The managed image service is addressed by local immutable Docker ID.
// It never runs the coding CLI and cannot supply a route for other plugins.
export function imageWorkerPin() {
  const image = process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER;
  if (
    !image ||
    !/^sha256:[a-f0-9]{64}$/.test(image) ||
    image !== process.env.PROBOXAI_PLUGIN_IMAGE ||
    !process.env.PROBOXAI_PLUGIN_DOCKER_HOST?.startsWith("unix:///")
  )
    return null;
  return image;
}

export function imageExecutor(model: ModelRoute | null) {
  const image = imageWorkerPin();
  if (!image || model?.providerId !== "anthropic") return null;
  return {
    image,
    network: "none" as const,
    providerId: "anthropic" as const,
    model: model.model,
    key: model.key,
    maxTokens: model.maxTokens,
  };
}

export async function assignmentExecutor(
  tx: Tx,
  employee: ProjectEmployee,
  plugin?: MediaTool,
) {
  if (plugin === "image-editor" && process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER) {
    const catalog = await EmployeeModelCatalog.load(tx);
    return imageExecutor(catalog.resolve(employee).worker);
  }
  const gateway = employeeExecutor();
  return gateway
    ? { ...gateway, providerId: "openai" as const, key: gateway.model }
    : null;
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
