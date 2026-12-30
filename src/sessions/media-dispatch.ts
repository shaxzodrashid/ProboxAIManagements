import type { Prisma, ProboxAiSession, ProboxAiTurn } from "@prisma/client";
import type { WorkerStartupError } from "../plugins/worker-startup";
import type { ImageEditorDiagnostic } from "./image-editor-readiness";

// API and agent processes share the same managed Project Files worker pool.
export const mediaConcurrency = 2;
const startupBackoff = [5_000, 15_000] as const;

export async function mediaSlotAvailable(tx: Prisma.TransactionClient) {
  // Hold through commit. Read occupancy in a fresh statement after acquiring
  // the lock, so a concurrent claim for another workspace is visible here.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('media-session-dispatch', 0))`;
  const running = await tx.proboxAiSession.count({
    where: { managedWorkspaceId: { not: null }, status: "RUNNING" },
  });
  return running < mediaConcurrency;
}

export type StartupIssue =
  ImageEditorDiagnostic | { code: WorkerStartupError["code"] };

// Only the current lease owner calls this, with the Session locked, after
// saving a verified empty checkpoint for this exact workspace generation.
export async function queueStartupRetry(
  tx: Prisma.TransactionClient,
  session: ProboxAiSession,
  turn: ProboxAiTurn,
  code: StartupIssue["code"],
  observation: string,
  now: Date,
) {
  const delay = startupBackoff[session.startupRetries];
  if (!delay || !session.managedWorkspaceId || session.interruptRequestedAt)
    return;
  if (code === "MEDIA_WORKER_PROCESS_LIMIT") {
    if (observation !== "LOCAL_EXIT_OBSERVED" && observation !== "NOT_STARTED")
      return;
  } else if (
    observation !== "LOCAL_EXIT_OBSERVED" ||
    (code !== "IMAGE_EDITOR_STARTUP_FAILED" &&
      code !== "IMAGE_EDITOR_STARTUP_TIMED_OUT")
  )
    return;
  // A linked native turn, usage, a continuation, or a save already in
  // progress can have effects outside the workspace. Never reissue it.
  if (
    session.codexThreadId ||
    turn.codexTurnId ||
    turn.usageProvenance ||
    turn.inputTokens !== null ||
    turn.outputTokens !== null ||
    turn.cachedTokens !== null ||
    turn.reasoningTokens !== null
  )
    return;

  const { id: sessionId, employeeWorkId } = session;
  if (
    (await tx.proboxAiTurn.findFirst({
      where: { sessionId, id: { not: turn.id } },
      select: { id: true },
    })) ||
    (await tx.libraryIntent.findFirst({
      where: {
        OR: [
          { sessionId },
          ...(employeeWorkId
            ? [{ actorId: session.creatorId, requestId: employeeWorkId }]
            : []),
        ],
      },
      select: { id: true },
    })) ||
    (await tx.libraryRevision.findFirst({
      where: { sessionId },
      select: { id: true },
    }))
  )
    return;
  const work = employeeWorkId
    ? await tx.employeeWork.findFirst({
        where: {
          id: employeeWorkId,
          artifactId: sessionId,
          state: { in: ["queued", "leased"] },
          run: {
            status: {
              notIn: [
                "cancelled",
                "superseded",
                "completed",
                "stopping",
                "needs_verification",
              ],
            },
          },
        },
        select: { id: true, runId: true },
      })
    : null;
  if (employeeWorkId && !work) return;

  // This is the only transition that reopens a claimed turn. The checkpoint,
  // release, retry budget, and state event commit in one transaction.
  const retryAt = new Date(now.getTime() + delay);
  await tx.proboxAiTurn.update({
    where: { id: turn.id },
    data: { status: "QUEUED", executionStartedAt: null, durableDispatch: true },
  });
  await tx.proboxAiSession.update({
    where: { id: sessionId },
    data: {
      status: "QUEUED",
      stopConfirmation: "NOT_STARTED",
      runOwner: null,
      runLeaseExpiresAt: null,
      startupRetries: { increment: 1 },
      startupRetryAt: retryAt,
      recoveryReason: code,
    },
  });
  if (work)
    await tx.employeeRunEvent.create({
      data: {
        runId: work.runId,
        workId: work.id,
        event: "retry",
        reason: code,
        retryAt,
      },
    });
  return delay;
}
