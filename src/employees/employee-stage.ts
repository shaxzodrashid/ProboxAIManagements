import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { activeState, nextRetry } from "./employee-chat";
import { stepFailure } from "./employee-failures";
import { sessionEvidence } from "./employee-session-policy";

// Only call this with work already authorized by readableWork. A worker lease,
// an active Session and a queued poll are three different observations.
export async function liveStages(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  work: EmployeeWork[],
) {
  const now = new Date();
  const sessions = work.filter(
    (w) => w.kind === "session" && w.artifactId && w.state !== "done",
  );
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
  const running = new Map<string, string>();
  for (const w of sessions) {
    const session = await sessionEvidence(tx, e, w.artifactId!);
    if (session)
      running.set(
        w.id,
        session.status === "RUNNING" &&
          (!session.runLeaseExpiresAt || session.runLeaseExpiresAt <= now)
          ? "unconfirmed"
          : session.status,
      );
  }
  return (w: EmployeeWork) => {
    const state = activeState(w, now);
    const asks = [
      ...new Set(pending.filter((i) => i.workId === w.id).map((i) => i.kind)),
    ].sort();
    const sessionStatus = running.get(w.id);
    const retryAt = state === "queued" ? nextRetry(w, now) : null;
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
      ...(state !== "done" && stepFailure(w) ? { issue: stepFailure(w) } : {}),
      lastRecordedAt: w.updatedAt,
    };
  };
}
