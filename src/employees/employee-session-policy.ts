import { ForbiddenException, HttpException } from "@nestjs/common";
import { EmployeeWork, ProjectEmployee } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  libraryAccess,
  availableRevision,
  entry,
} from "../library/library-policy";
import { Tx, employeeAccess, ownerOf } from "./employee-access";
import { validDeletionPath } from "./employee-deletion-guard";
import {
  EmployeeModelCatalog,
  type ModelRoute,
} from "./employee-model-catalog";
import {
  assignmentDigest,
  delegatedTool,
  type MediaTool,
} from "./employee-tools";
import {
  optionKeys,
  parseOptions,
  type SessionOptions,
} from "./employee-session-options";

export type SessionTarget = Partial<SessionOptions> & {
  plugin?: MediaTool;
  taskId: string;
  jobId?: string;
  inputRevisionIds: string[];
  attachmentIds?: string[];
  deletePaths?: string[];
};
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function sessionTarget(v: unknown, proposal = false): SessionTarget {
  const s = v as SessionTarget;
  const project = s?.jobId === undefined;
  const revisions =
    project && s?.inputRevisionIds === undefined ? [] : s?.inputRevisionIds;
  const provision =
    proposal &&
    s?.taskId === "new" &&
    (project || (s.plugin && s.jobId === "new"));
  if (
    !s ||
    typeof s !== "object" ||
    (proposal && s.sandbox === "danger-full-access") ||
    Object.keys(s).some(
      (k) =>
        ![
          "taskId",
          "jobId",
          "inputRevisionIds",
          "attachmentIds",
          "deletePaths",
          "plugin",
          ...optionKeys,
        ].includes(k),
    ) ||
    (s.plugin !== undefined &&
      s.plugin !== "image-editor" &&
      s.plugin !== "video") ||
    typeof s.taskId !== "string" ||
    (!provision && !uuid.test(s.taskId)) ||
    (!project &&
      (typeof s.jobId !== "string" || (!provision && !uuid.test(s.jobId)))) ||
    (s.deletePaths !== undefined &&
      (!project ||
        s.permissionMode !== "ask-for-approval" ||
        (s.sandbox ?? "workspace-write") !== "workspace-write" ||
        !Array.isArray(s.deletePaths) ||
        !s.deletePaths.length ||
        s.deletePaths.length > 20 ||
        new Set(s.deletePaths).size !== s.deletePaths.length ||
        !s.deletePaths.every(validDeletionPath))) ||
    !Array.isArray(revisions) ||
    (project && (s.plugin || revisions.length || s.attachmentIds?.length)) ||
    (s.attachmentIds !== undefined &&
      (!Array.isArray(s.attachmentIds) ||
        s.attachmentIds.length > 6 ||
        s.attachmentIds.some(
          (id) => typeof id !== "string" || !uuid.test(id),
        ) ||
        new Set(
          [...revisions, ...s.attachmentIds].map((id) =>
            String(id).toLowerCase(),
          ),
        ).size !==
          revisions.length + s.attachmentIds.length ||
        revisions.length + s.attachmentIds.length > 10)) ||
    revisions.length > 10 ||
    revisions.some((id) => typeof id !== "string" || !uuid.test(id)) ||
    new Set(revisions.map((x) => x.toLowerCase())).size !== revisions.length
  )
    throw new Error("Invalid Session target");
  return {
    ...(s.plugin ? { plugin: s.plugin } : {}),
    ...parseOptions(s),
    taskId: s.taskId.toLowerCase(),
    ...(s.jobId ? { jobId: s.jobId.toLowerCase() } : {}),
    inputRevisionIds: revisions.map((x) => x.toLowerCase()).sort(),
    ...(s.deletePaths ? { deletePaths: [...s.deletePaths].sort() } : {}),
    ...(s.attachmentIds?.length
      ? { attachmentIds: s.attachmentIds.map((x) => x.toLowerCase()).sort() }
      : {}),
  };
}
// Resolve only the subset named on the reviewed assignment and already
// present in this work's evidence. No general attachment lookup for workers.
export async function employeeInputs(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  target: SessionTarget,
) {
  const ids = target.attachmentIds;
  if (!ids?.length) return [];
  const refs = Array.isArray(step.sourceRefs)
    ? (step.sourceRefs as { type: string; id: string; version: string }[])
    : [];
  const files = await tx.employeeAttachment.findMany({
    where: {
      libraryRevisionId: null,
      id: { in: ids },
      message: {
        role: { in: ["owner", "decision"] },
        topic: { employeeId: e.id },
      },
    },
    select: { id: true, sha256: true, mime: true, size: true },
    orderBy: { id: "asc" },
  });
  if (
    files.length !== ids.length ||
    files.reduce((n, f) => n + f.size, 0) > 24 * 1024 * 1024 ||
    files.some(
      (f) =>
        (target.plugin === "image-editor" && !f.mime.startsWith("image/")) ||
        !refs.some(
          (r) =>
            r.type === "attachment" && r.id === f.id && r.version === f.sha256,
        ),
    )
  )
    throw new ForbiddenException("Employee attachment unavailable");
  return files.map((f) => {
    const ext =
      (
        {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/webp": "webp",
          "image/gif": "gif",
          "audio/mpeg": "mp3",
          "audio/wav": "wav",
          "audio/ogg": "ogg",
          "audio/flac": "flac",
          "video/mp4": "mp4",
          "video/quicktime": "mov",
          "video/webm": "webm",
          "application/pdf": "pdf",
          "text/csv": "csv",
          "text/tab-separated-values": "tsv",
          "text/markdown": "md",
          "application/json": "json",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            "docx",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
            "xlsx",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation":
            "pptx",
        } as Record<string, string>
      )[f.mime] ?? "txt";
    return { ...f, name: "attachment." + ext, employeeId: e.id };
  });
}
export function canDelegateSession(grants: Set<string>, jobId?: string) {
  return (
    grants.has("sessions.create") &&
    grants.has("sessions.read") &&
    (!jobId ||
      (grants.has("projects.files.write") && grants.has("projects.files.read")))
  );
}

// Archive and delete leave the board entry in place. Require the same active
// task state as the agent's Session reads, even for a previously approved job.
type SessionOwner = Pick<
  ProjectEmployee,
  "workspaceId" | "ownerId" | "projectId"
>;
function sessionTaskScope(e: SessionOwner) {
  return {
    workspaceId: e.workspaceId,
    managerId: e.ownerId,
    boardEntry: { status: { board: { projectId: e.projectId } } },
    humanState: { is: { archivedAt: null, deletedAt: null } },
  };
}

export function assignedSessionTask(tx: Tx, e: ProjectEmployee, id: string) {
  return tx.task.findFirst({
    where: { id, ...sessionTaskScope(e) },
    select: { id: true },
  });
}

export function authorizedAssignment(step: EmployeeWork, e: ProjectEmployee) {
  return (
    (step.decision === "approve" && step.reviewerId === e.ownerId) ||
    (step.decision === "auto_review" &&
      e.autoReview &&
      step.reviewerId === e.id) ||
    (step.decision === "delegated" &&
      step.reviewerId === e.id &&
      (e.autonomous ||
        (step.kind === "session" && e.capabilities.includes("session"))))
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
    (sessionId && step.artifactId !== sessionId) ||
    (admissionFence !== undefined &&
      (step.state !== "leased" ||
        step.fence !== admissionFence ||
        !step.leaseUntil ||
        step.leaseUntil <= new Date()))
  )
    throw new ForbiddenException("Employee Session authority changed");
  const target = sessionTarget(step.target);
  if (
    !canDelegateSession(grants, target.jobId) ||
    (target.deletePaths &&
      (!grants.has("projects.files.delete") ||
        !grants.has("projects.files.read") ||
        step.deletionVersions.length !== target.deletePaths.length)) ||
    (admissionFence !== undefined &&
      !(await assignedSessionTask(tx, e, target.taskId)))
  )
    throw new ForbiddenException("Employee Session access changed");
  const tool = await delegatedTool(tx, e.projectId, e.ownerId, target.plugin);
  if (target.sandbox === "danger-full-access" && step.decision !== "approve")
    throw new ForbiddenException(
      "Unrestricted execution requires owner confirmation",
    );
  if (
    step.digest !==
    assignmentDigest(
      target,
      step.instruction,
      tool,
      undefined,
      step.deletionVersions,
    )
  )
    throw new ForbiddenException("Employee Session assignment changed");
  if (
    (target.attachmentIds?.length || target.deletePaths?.length) &&
    (step.decision !== "approve" || step.reviewerId !== e.ownerId)
  )
    throw new ForbiddenException("Employee file review changed");
  const attachments = await employeeInputs(tx, e, step, target);
  if (tool && !grants.has("sessions.manage"))
    throw new ForbiddenException("Employee tool delegation changed");
  return { step, e, grants, target, tool, attachments };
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
  selection?: SessionTarget,
) {
  if (selection?.model && selection.providerId)
    return {
      model: selection.model,
      providerId: selection.providerId,
      key: selection.providerId + ":" + selection.model,
    };
  if (plugin === "image-editor" && process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER) {
    const catalog = await EmployeeModelCatalog.load(tx);
    return imageExecutor(catalog.resolve(employee).worker);
  }
  const gateway = employeeExecutor();
  return gateway
    ? { ...gateway, providerId: "openai" as const, key: gateway.model }
    : null;
}

export async function sessionEvidence(tx: Tx, e: SessionOwner, id: string) {
  const s = await tx.proboxAiSession.findFirst({
    where: {
      id,
      creatorId: e.ownerId,
      selectedProjectId: e.projectId,
      task: sessionTaskScope(e),
    },
    include: { libraryBinding: { include: { inputs: true } } },
  });
  if (!s) return null;
  if (!s.managedWorkspaceId) {
    if (
      !s.employeeWorkId ||
      s.libraryBinding ||
      !(await employeeAccess(tx, ownerOf(e), e.projectId)).has("sessions.read")
    )
      return null;
    return s;
  }
  if (!s.libraryBinding) return null;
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

// The inbox has already checked employeeAccess for this owner. Keep the
// same task, library job and input fences as sessionEvidence, but resolve
// the whole window once inside its repeatable-read transaction.
export async function inboxSessions(
  tx: Tx,
  e: SessionOwner,
  grants: Set<string>,
  ids: string[],
) {
  const wanted = [...new Set(ids)];
  const rows =
    wanted.length && grants.has("sessions.read")
      ? await tx.proboxAiSession.findMany({
          where: {
            id: { in: wanted },
            workspaceId: e.workspaceId,
            selectedProjectId: e.projectId,
            creatorId: e.ownerId,
            task: sessionTaskScope(e),
            OR: [
              {
                managedWorkspaceId: null,
                employeeWorkId: { not: null },
                libraryBinding: null,
              },
              {
                managedWorkspaceId: { not: null },
                libraryBinding: {
                  is: {
                    projectId: e.projectId,
                    job: { trashDepth: 0 },
                    inputs: {
                      every: {
                        revision: {
                          projectId: e.projectId,
                          file: { trashDepth: 0 },
                          OR: [{ jobId: null }, { job: { trashDepth: 0 } }],
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
          select: {
            id: true,
            status: true,
            taskId: true,
            employeeWorkId: true,
            managedWorkspaceId: true,
            stopConfirmation: true,
            runnerExitedAt: true,
            creationInitialTurnId: true,
            creationInputHash: true,
            lastSequence: true,
            updatedAt: true,
            runLeaseExpiresAt: true,
            startupRetryAt: true,
            recoveryReason: true,
            libraryBinding: { select: { checkpoint: true } },
          },
        })
      : [];
  let managed = false;
  if (
    rows.some((s) => s.managedWorkspaceId) &&
    grants.has("projects.files.read")
  ) {
    try {
      managed = (await libraryAccess(tx, e.ownerId, e.projectId))
        .canReadSessions;
    } catch (err) {
      if (!(
        err instanceof HttpException &&
        [403, 404, 409].includes(err.getStatus())
      ))
        throw err;
    }
  }
  return new Map(
    rows.filter((s) => !s.managedWorkspaceId || managed).map((s) => [s.id, s]),
  );
}
export type InboxSessions = Awaited<ReturnType<typeof inboxSessions>>;

// Project Sessions write directly to the owner's directory. Their evidence is
// the stopped native turn, never a fabricated Project Files checkpoint.
export function sessionReceipt(
  s: Pick<
    NonNullable<Awaited<ReturnType<typeof sessionEvidence>>>,
    | "id"
    | "managedWorkspaceId"
    | "status"
    | "stopConfirmation"
    | "creationInitialTurnId"
    | "creationInputHash"
    | "lastSequence"
    | "employeeWorkId"
    | "taskId"
    | "runnerExitedAt"
  > & { libraryBinding: { checkpoint: unknown } | null },
) {
  const checkpoint = s.libraryBinding?.checkpoint;
  if (
    s.status !== "COMPLETED" ||
    s.stopConfirmation !== "LOCAL_EXIT_OBSERVED" ||
    (s.managedWorkspaceId
      ? !checkpoint
      : !s.employeeWorkId || !s.creationInitialTurnId || !s.runnerExitedAt)
  )
    return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        s.id,
        checkpoint ?? [
          s.employeeWorkId,
          s.taskId,
          s.creationInitialTurnId,
          s.creationInputHash,
          s.runnerExitedAt,
          s.lastSequence,
        ],
      ]),
    )
    .digest("hex");
}
