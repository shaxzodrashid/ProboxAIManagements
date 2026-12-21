import type {
  EmployeeMessage,
  EmployeeRun,
  EmployeeRunEvent,
} from "@prisma/client";
import { unavailable, type Tx } from "./employee-access";
import type { EmployeeRunIndexDto } from "./employee.dto";
import { excerpt } from "./employee-conversation";
import { resolvedRuns } from "./employee-contract";

export const runMessage = {
  role: true,
  requestKey: true,
  text: true,
  timezone: true,
} as const;
export type RunMessage = Pick<EmployeeMessage, keyof typeof runMessage>;

export function runOrigin(
  run: Pick<EmployeeRun, "lane" | "revision">,
  message: RunMessage,
) {
  if (message.role === "schedule") {
    // Only an admitted schedule has this server-generated occurrence key.
    const occurrence = /^[a-f0-9-]{36}:schedule:([a-f0-9-]{36}):(.+)$/i.exec(
      message.requestKey,
    );
    return {
      origin: "schedule",
      scheduleId: occurrence?.[1] ?? null,
      scheduledFor:
        occurrence && Number.isFinite(Date.parse(occurrence[2]!))
          ? new Date(occurrence[2]!)
          : null,
      timezone: message.timezone,
    };
  }
  return {
    origin:
      run.lane === "chat"
        ? "conversation"
        : run.revision > 1
          ? "revision"
          : "owner",
    scheduleId: null,
    scheduledFor: null,
    timezone: message.timezone,
  };
}

// The directory contains intake labels only. Opening an entry always reloads
// its current, authorized evidence via the anchored message endpoint.
export async function runIndex(
  tx: Tx,
  employeeId: string,
  query: EmployeeRunIndexDto,
) {
  const topic = { employeeId };
  const before = query.before
    ? await tx.employeeRun.findFirst({
        where: { id: query.before.toLowerCase(), topic },
        select: { message: { select: { sequence: true } } },
      })
    : null;
  if (query.before && !before) throw unavailable();
  const size = 20;
  const rows = await tx.employeeRun.findMany({
    where: {
      topic,
      OR: [{ lane: "work" }, { work: { some: { kind: "task_check" } } }],
      message: {
        topic,
        ...(before ? { sequence: { lt: before.message.sequence } } : {}),
        ...(query.scope === "scheduled" || query.scheduleId
          ? { role: "schedule" }
          : {}),
        ...(query.scheduleId
          ? {
              requestKey: {
                startsWith:
                  employeeId +
                  ":schedule:" +
                  query.scheduleId.toLowerCase() +
                  ":",
              },
            }
          : {}),
      },
      ...(query.scope === "open" ? { status: { notIn: resolvedRuns } } : {}),
    },
    orderBy: { message: { sequence: "desc" } },
    take: size + 1,
    select: {
      id: true,
      messageId: true,
      lane: true,
      revision: true,
      createdAt: true,
      message: { select: runMessage },
    },
  });
  const items = rows
    .slice(0, size)
    .map(({ id, messageId, lane, revision, createdAt, message }) => ({
      id,
      messageId,
      revision,
      createdAt,
      brief: excerpt(message.text, 240),
      origin: runOrigin({ lane, revision }, message).origin,
    }));
  return { items, nextBefore: rows.length > size ? items.at(-1)!.id : null };
}

const limit = 32;
type EventRow = Omit<EmployeeRunEvent, "id"> & { id: string };

// Bound each run separately in PostgreSQL. Long-running jobs can have many
// attempts. A delta for one run must never pull the rest of the inbox's log.
export async function activityWindow(
  tx: Tx,
  runIds: string[],
  canManageSessions: boolean,
) {
  const rows = await tx.$queryRaw<EventRow[]>`
    SELECT m.id::text, m."runId", m."workId", m.event, m.at, m.reason, m."retryAt", m.attempt, m.model
    FROM unnest(${runIds}::text[]) AS r(id)
    CROSS JOIN LATERAL (
      SELECT * FROM "EmployeeRunEvent" WHERE "runId"=r.id ORDER BY id DESC LIMIT ${limit + 1}
    ) m ORDER BY m.id DESC`;
  const byRun = new Map<string, EventRow[]>();
  for (const row of rows) {
    if (!byRun.has(row.runId)) byRun.set(row.runId, []);
    byRun.get(row.runId)!.push(row);
  }
  return (
    r: EmployeeRun & { message: RunMessage },
    steps: { id: string; state: string }[],
    routeId?: string,
  ) => {
    const events = byRun.get(r.id) ?? [];
    const visible = new Set(
      steps.filter((s) => s.state !== "stale").map((s) => s.id),
    );
    return {
      ...runOrigin(r, r.message),
      brief: excerpt(r.message.text, 240),
      createdAt: r.createdAt,
      policyRevision: r.policyRevision,
      activityTruncated: events.length > limit,
      activity: events
        .slice(0, limit)
        .reverse()
        .flatMap((row) => {
          const { id, event, at, reason, retryAt, attempt, model } = row;
          if (event.startsWith("interaction_") && !canManageSessions) return [];
          const routing = row.workId === routeId;
          // A moved step is only named on its current revision. No raw results,
          // work instructions or deleted labels may survive a permissions change.
          if (!routing && !visible.has(row.workId)) return [];
          return [
            {
              id,
              event,
              at,
              reason,
              retryAt,
              attempt,
              model,
              workId: routing ? null : row.workId,
            },
          ];
        }),
    };
  };
}
