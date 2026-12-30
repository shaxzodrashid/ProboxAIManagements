import { HttpException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type {
  EmployeeWork,
  ProjectEmployee,
  ProboxAiSession,
} from "@prisma/client";
import {
  isImageEditorFailure,
  type ImageEditorFailure,
} from "../sessions/image-editor-readiness";
import { employeeAccess, ownerOf, type Tx } from "./employee-access";
import { sessionFailures } from "./employee-failures";
import { sessionProposal } from "./employee-delegation";
import { mediaVersion } from "./employee-revisions";
import { searchSources, sourceRefs } from "./employee-search";
import {
  authorizedAssignment,
  sessionEvidence,
  sessionReceipt,
  sessionTarget,
} from "./employee-session-policy";

export type SessionFollowUpMode = "steer" | "revise" | "restart" | "continue";
export type SessionFollowUp = {
  runId: string;
  revision: number;
  stepKey: string;
  mode: SessionFollowUpMode;
};

// A queued assignment already owns its one durable turn. Only the runner
// processing turn.started for that turn may bind a pending native ID.
export const pendingNativeTurn = (turnId: string) => "pending:" + turnId;
type FollowUpPlan =
  | { mode: "steer"; turnId: string; nativeTurnId: string }
  | { mode: Exclude<SessionFollowUpMode, "steer"> };

// For an authorized Session relation aliased as s, read one diagnostic
// without loading a transcript. Startup can fail before any assistant reply.
export const sessionIssueSql = Prisma.sql`
  CASE WHEN s.status='QUEUED' AND s."startupRetryAt" IS NOT NULL THEN s."recoveryReason"
  WHEN s.status='INTERRUPTED' AND s."recoveryReason" IN ('OWNER_LOST','AUTHORIZATION_LOST') THEN s."recoveryReason"
  WHEN s.status='FAILED' THEN
    COALESCE(NULLIF(s."recoveryReason", 'MANAGED_RUNNER_UNAVAILABLE'), (
      SELECT ev."rawPayload"->>'code' FROM "SessionEvent" ev
      WHERE ev."sessionId"=s.id AND ev."turnId"=s."creationInitialTurnId"
        AND ev.type='runner.error' ORDER BY ev.sequence LIMIT 1
    ), s."recoveryReason")
  END AS "issueCode"`;

export function sessionIssue(code: unknown) {
  return typeof code === "string" && sessionFailures.has(code)
    ? code
    : undefined;
}

// Read only the public runner projection. A transcript or model-generated
// error message is never evidence that the runner failed before turn/start.
async function runnerIssue(tx: Tx, sessionId: string, turnId: string | null) {
  if (!turnId) return;
  const event = await tx.sessionEvent.findFirst({
    where: { sessionId, turnId, type: "runner.error" },
    orderBy: { sequence: "asc" },
    select: { rawPayload: true },
  });
  const payload = event?.rawPayload;
  const code =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload.code
      : null;
  return sessionIssue(code);
}

// For presentation only. Never authorize a restart from a display code.
export async function failedSessionIssue(
  tx: Tx,
  s: Pick<
    ProboxAiSession,
    "id" | "creationInitialTurnId" | "status" | "recoveryReason"
  >,
) {
  if (
    s.status === "INTERRUPTED" &&
    (s.recoveryReason === "OWNER_LOST" ||
      s.recoveryReason === "AUTHORIZATION_LOST")
  )
    return s.recoveryReason;
  if (s.status !== "FAILED") return;
  const reason = sessionIssue(s.recoveryReason);
  if (reason && reason !== "MANAGED_RUNNER_UNAVAILABLE") return reason;
  return (await runnerIssue(tx, s.id, s.creationInitialTurnId)) ?? reason;
}

export async function imageEditorStartupFailure(
  tx: Tx,
  sessionId: string,
  turnId: string | null,
): Promise<ImageEditorFailure | null> {
  const code = await runnerIssue(tx, sessionId, turnId);
  return isImageEditorFailure(code) ? code : null;
}

async function eligible(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  sessionId: string,
): Promise<FollowUpPlan | null> {
  let target;
  try {
    target = sessionTarget(step.target);
  } catch {
    return null;
  }
  const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
  const session = await sessionEvidence(tx, e, sessionId);
  if (
    !session ||
    session.employeeWorkId !== step.id ||
    session.workspaceId !== e.workspaceId ||
    session.taskId !== target.taskId ||
    session.interruptRequestedAt ||
    session.libraryBinding?.jobId !== target.jobId ||
    (session.libraryBinding?.inputs
      .map((i) => i.revisionId)
      .sort()
      .join() ?? "") !== target.inputRevisionIds.join()
  )
    return null;
  const [turn, extra] = await tx.proboxAiTurn.findMany({
    where: { sessionId },
    take: 2,
    select: {
      id: true,
      status: true,
      requestedById: true,
      codexTurnId: true,
      executionStartedAt: true,
    },
  });
  if (
    extra ||
    !turn ||
    turn.id !== session.creationInitialTurnId ||
    turn.requestedById !== e.ownerId
  )
    return null;

  // Recheck the actual installation, delegated files and current grants.
  const proposal = await sessionProposal(tx, e, step, grants);
  const refs = sourceRefs(step.sourceRefs);
  if (
    refs.length &&
    (await searchSources(tx, e, grants, { q: "" }, refs)).length !== refs.length
  )
    return null;
  if (session.status === "QUEUED" || session.status === "RUNNING") {
    // Dispatch claims the Session before the runner claims its turn. Both
    // transitions can race a correction, including an empty startup retry.
    const waiting =
      turn.status === "QUEUED" &&
      !turn.executionStartedAt &&
      !turn.codexTurnId &&
      session.stopConfirmation === "NOT_STARTED";
    const active =
      session.status === "QUEUED"
        ? waiting && !session.runOwner && !session.runLeaseExpiresAt
        : (waiting || (turn.status === "RUNNING" && turn.executionStartedAt)) &&
          session.runOwner &&
          session.runLeaseExpiresAt &&
          session.runLeaseExpiresAt > new Date();
    if (
      !active ||
      (!turn.codexTurnId && session.creationRequestId !== step.id) ||
      !grants.has("sessions.manage") ||
      !["queued", "leased"].includes(step.state) ||
      step.steeringClosed ||
      step.digest !== proposal.digest
    )
      return null;
    const legacyImage =
      target.plugin === "image-editor" &&
      !target.model &&
      session.providerId === "anthropic";
    const nativeTurnId =
      turn.codexTurnId ??
      (legacyImage ? "image:" + turn.id : pendingNativeTurn(turn.id));
    return { mode: "steer", turnId: turn.id, nativeTurnId };
  }

  if (
    turn.status !== session.status ||
    session.stopConfirmation !== "LOCAL_EXIT_OBSERVED" ||
    !session.runnerExitedAt ||
    session.runOwner ||
    session.runLeaseExpiresAt
  )
    return null;
  if (step.state === "done") {
    const receipt = sessionReceipt(session);
    if (
      !receipt ||
      step.digest !== receipt ||
      !refs.some(
        (r) =>
          r.type === "session" && r.id === sessionId && r.version === receipt,
      )
    )
      return null;
    if (!target.plugin) return target.jobId ? null : { mode: "continue" };
    await mediaVersion(tx, e, step);
    return { mode: "revise" };
  }

  // A failed video can already have incurred a charge. For images, require
  // proof of a pre-turn failure or a missing export and no save in progress.
  if (
    step.state !== "blocked" ||
    target.plugin !== "image-editor" ||
    session.status !== "FAILED" ||
    (await tx.libraryIntent.findFirst({
      where: {
        projectId: e.projectId,
        OR: [{ sessionId }, { actorId: e.ownerId, requestId: step.id }],
      },
      select: { id: true },
    })) ||
    (await tx.libraryRevision.findFirst({
      where: { projectId: e.projectId, sessionId },
      select: { id: true },
    }))
  )
    return null;
  if (session.recoveryReason === "SESSION_OUTPUT_MISSING")
    return step.result === "SESSION_OUTPUT_MISSING"
      ? { mode: "restart" }
      : null;
  if (session.recoveryReason || turn.codexTurnId || session.codexThreadId)
    return null;
  const failure = await imageEditorStartupFailure(tx, sessionId, turn.id);
  return failure &&
    (step.result === failure || step.result === "SESSION_NEEDS_VERIFICATION")
    ? { mode: "restart" }
    : null;
}

// Both callers operate on current work loaded in this transaction. Admission
// already fenced the prior revision before inserting its successor.
export async function resolveSessionFollowUp(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  sessionId: string,
): Promise<FollowUpPlan | null> {
  if (
    e.paused ||
    !e.capabilities.includes("session") ||
    step.kind !== "session" ||
    step.artifactId !== sessionId ||
    // Delivered work is evidence for a new assignment. Its original policy
    // does not grant authority to the new step, which gets a fresh review.
    (step.state !== "done" && !authorizedAssignment(step, e)) ||
    !(await tx.employeeWork.findFirst({
      where: {
        id: step.id,
        runId: step.runId,
        fence: step.fence,
        state: step.state,
        artifactId: sessionId,
        run: {
          lane: "work",
          ...(step.state === "done" ? {} : { policyRevision: e.revision }),
          status: {
            in: ["queued", "running", "waiting", "blocked", "completed"],
          },
          topic: {
            employee: {
              id: e.id,
              revision: e.revision,
              ownerId: e.ownerId,
              projectId: e.projectId,
              paused: false,
              project: {
                status: "READY",
                archivedAt: null,
                department: { status: "ACTIVE" },
              },
            },
          },
        },
      },
      select: { id: true },
    }))
  )
    return null;
  try {
    const plan = await eligible(tx, e, step, sessionId);
    if (!plan) return null;
    // Further corrections can queue only behind unexpired guidance to the
    // same turn. An uncertain dispatch still prevents any replay or relaunch.
    const conflict = await tx.employeeInteraction.findFirst({
      where: {
        workId: step.id,
        kind: "steer",
        state: { not: "acknowledged" },
        ...(plan.mode === "steer"
          ? {
              OR: [
                { state: { notIn: ["authorized", "dispatching"] } },
                { expiresAt: { lte: new Date() } },
                { actorId: null },
                { actorId: { not: e.ownerId } },
                { sessionId: { not: sessionId } },
                { turnId: { not: plan.turnId } },
                { nativeTurnId: { not: plan.nativeTurnId } },
              ],
            }
          : {}),
      },
      select: { id: true },
    });
    return conflict ? null : plan;
  } catch (error) {
    // Losing access to the agent or its sources removes the action, while
    // separately authorized Session history remains readable.
    if (
      error instanceof HttpException &&
      [403, 404, 409].includes(error.getStatus())
    )
      return null;
    throw error;
  }
}

export async function sessionFollowUp(
  tx: Tx,
  e: ProjectEmployee,
  step: EmployeeWork,
  sessionId: string,
): Promise<SessionFollowUpMode | null> {
  return (await resolveSessionFollowUp(tx, e, step, sessionId))?.mode ?? null;
}

export async function sessionFollowUpTarget(
  tx: Tx,
  session: Pick<ProboxAiSession, "id" | "creatorId" | "employeeWorkId">,
  viewerId: string,
): Promise<SessionFollowUp | undefined> {
  if (!session.employeeWorkId || session.creatorId !== viewerId) return;
  const step = await tx.employeeWork.findUnique({
    where: { id: session.employeeWorkId },
    include: { run: { include: { topic: { include: { employee: true } } } } },
  });
  if (!step) return;
  const { revision, initiativeId, topic } = step.run;
  if (
    topic.employee.ownerId !== viewerId ||
    (await tx.employeeRun.count({
      where: { initiativeId, revision: { gt: revision } },
    }))
  )
    return;
  const mode = await sessionFollowUp(tx, topic.employee, step, session.id);
  if (mode) return { runId: step.runId, revision, stepKey: step.key, mode };
}
