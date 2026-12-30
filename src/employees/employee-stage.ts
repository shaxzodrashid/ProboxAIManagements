import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { activeState, nextRetry } from "./employee-chat";
import { stepFailure } from "./employee-failures";
import { sessionIssue, sessionIssueSql } from "./employee-session-follow-up";
import { allowedSources } from "./employee-sources";

// Only call this with work already authorized by readableWork. A worker lease,
// an active Session and a queued poll are three different observations.
export async function liveStages(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  work: EmployeeWork[],
) {
  const now = new Date();
  const sessions = work.filter((w) => w.kind === "session" && w.artifactId);
  const pending =
    sessions.length && grants.has("sessions.manage")
      ? await tx.employeeInteraction.findMany({
          where: {
            workId: { in: sessions.map((w) => w.id) },
            state: "pending",
            expiresAt: { gt: now },
            kind: { in: ["question", "command", "file", "mcp"] },
          },
          select: { workId: true, kind: true },
        })
      : [];
  const needs = work.flatMap((w) =>
    w.state === "queued" ? w.dependencies : [],
  );
  const done = needs.length
    ? new Set(
        (
          await tx.employeeWork.findMany({
            where: {
              runId: work[0]!.runId,
              key: { in: [...new Set(needs)] },
              state: "done",
            },
            select: { key: true },
          })
        ).map((w) => w.key),
      )
    : new Set<string>();
  // Reuse the exact source scope for current and completed work. A single
  // lookup also recovers the precise startup issue on older blocked jobs.
  type Status = {
    id: string;
    status: string;
    issueCode: string | null;
    startupRetryAt: Date | null;
  };
  const statuses = new Map<string, Status>();
  if (sessions.length) {
    const visible = await allowedSources(
      tx,
      e,
      grants,
      new Set(["session_status"]),
    );
    const rows = await tx.$queryRaw<Status[]>`
      SELECT s.id, s."startupRetryAt", CASE WHEN s.status='RUNNING' AND
        (s."runLeaseExpiresAt" IS NULL OR s."runLeaseExpiresAt"<=${now})
        THEN 'unconfirmed' ELSE s.status::text END AS status, ${sessionIssueSql}
      FROM (${visible}) v JOIN "ProboxAiSession" s ON s.id=v.id
      WHERE s.id=ANY(${sessions.map((w) => w.artifactId!)}::text[])`;
    for (const row of rows) statuses.set(row.id, row);
  }
  return (w: EmployeeWork) => {
    const state = activeState(w, now);
    const asks = [
      ...new Set(pending.filter((i) => i.workId === w.id).map((i) => i.kind)),
    ].sort();
    const session =
      w.kind === "session" && w.artifactId
        ? statuses.get(w.artifactId)
        : undefined;
    const sessionStatus = session?.status;
    const issue = sessionIssue(session?.issueCode) ?? stepFailure(w);
    const retryAt =
      state === "queued"
        ? sessionStatus === "QUEUED" &&
          session?.startupRetryAt &&
          session.startupRetryAt > now
          ? session.startupRetryAt
          : nextRetry(w, now)
        : null;
    const wakeAt =
      state === "queued" && w.kind === "wait" && w.dueAt > now ? w.dueAt : null;
    const pendingInputs =
      state === "queued"
        ? w.dependencies.filter((key) => !done.has(key)).length
        : 0;
    const describe = () => {
      if (state === "done") return "completed";
      if (["blocked", "denied", "cancelled", "superseded"].includes(state))
        return state;
      if (asks.length || state === "review") return "waiting_for_owner";
      if (sessionStatus === "RUNNING") return "in_session";
      if (sessionStatus === "unconfirmed") return "session_unconfirmed";
      if (retryAt) return "retry_scheduled";
      if (wakeAt) return "waiting_until";
      if (pendingInputs) return "waiting_for_dependencies";
      // A poll can be leased while the native Session itself is queued,
      // paused or already finished. Never call that active execution.
      if (sessionStatus === "COMPLETED") return "checking_session_output";
      if (sessionStatus === "QUEUED") return "queued";
      if (sessionStatus === "PAUSED") return "paused";
      if (sessionStatus) return "session_stopped";
      if (state !== "working") return "queued";
      return w.kind === "plan" && w.dependencies.length
        ? "verifying"
        : "in_progress";
    };
    const stage = describe();
    return {
      stage,
      ...(sessionStatus ? { sessionStatus } : {}),
      ...(asks.length ? { needsOwner: asks } : {}),
      ...(pendingInputs ? { pendingInputs } : {}),
      ...(retryAt ? { retryAt } : {}),
      ...(wakeAt ? { wakeAt } : {}),
      ...(state !== "done" && issue ? { issue } : {}),
      lastRecordedAt: w.updatedAt,
    };
  };
}
