import type { EmployeeMessage } from "@prisma/client";
import { type Tx } from "./employee-access";
import { stoppedRuns } from "./employee-runs";

type Anchor = Pick<
  EmployeeMessage,
  "id" | "topicId" | "sequence" | "replyToId"
> | null;

// Read the order separately from the payload. A one-line reply needs the IDs
// of its neighbours for eviction, but none of their text or attachments.
export async function messageWindow(
  tx: Tx,
  employeeId: string,
  anchor: Anchor,
  changed?: string[],
) {
  const where = { topic: { employeeId } };
  if (!anchor && !changed) {
    const rows = await tx.employeeMessage.findMany({
      where,
      orderBy: { sequence: "desc" },
      take: 60,
    });
    const messages = rows.reverse();
    return { messages, messageIds: messages.map((m) => m.id) };
  }
  const select = { id: true, sequence: true };
  const recent = await tx.employeeMessage.findMany({
    where,
    select,
    orderBy: { sequence: "desc" },
    take: 60,
  });
  if (anchor) {
    const [before, after] = await Promise.all([
      tx.employeeMessage.findMany({
        where: { topicId: anchor.topicId, sequence: { lte: anchor.sequence } },
        select,
        orderBy: { sequence: "desc" },
        take: 12,
      }),
      tx.employeeMessage.findMany({
        where: { topicId: anchor.topicId, sequence: { gt: anchor.sequence } },
        select,
        orderBy: { sequence: "asc" },
        take: 12,
      }),
    ]);
    const existing = new Set(recent.map((m) => m.id));
    recent.push(...[...before, ...after].filter((m) => !existing.has(m.id)));
  }
  const messageIds = recent
    .sort((a, b) => a.sequence - b.sequence)
    .map((m) => m.id);
  const ids = changed
    ? messageIds.filter((id) => changed.includes(id))
    : messageIds;
  const messages = ids.length
    ? await tx.employeeMessage.findMany({
        where: { ...where, id: { in: ids } },
        orderBy: { sequence: "asc" },
      })
    : [];
  return { messages, messageIds };
}

// The three windows have independent limits. Resolve expensive work and
// evidence only for changed runs that are still visible to this owner.
export async function runWindow(
  tx: Tx,
  employeeId: string,
  anchor: Anchor,
  changed?: string[],
) {
  const where = { topic: { employeeId } };
  const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const select = { id: true, messageId: true };
  const list = (
    lane: "chat" | "work",
    status: { in: string[] } | { notIn: string[] },
    take: number,
  ) =>
    tx.employeeRun.findMany({
      where: { ...where, lane, status },
      select,
      orderBy,
      take,
    });
  const window = (
    await Promise.all([
      list("work", { notIn: stoppedRuns }, 40),
      list("chat", { notIn: stoppedRuns }, 10),
      list("work", { in: stoppedRuns }, 10),
    ])
  ).flat();
  if (anchor && !window.some((r) => r.messageId === anchor.id)) {
    const anchored = await tx.employeeRun.findFirst({
      where: {
        ...where,
        messageId: {
          in: [anchor.id, ...(anchor.replyToId ? [anchor.replyToId] : [])],
        },
      },
      select,
      orderBy,
    });
    if (anchored && !window.some((r) => r.id === anchored.id))
      window.push(anchored);
  }
  const runIds = window.map((r) => r.id);
  const ids = changed ? runIds.filter((id) => changed.includes(id)) : runIds;
  const runs = ids.length
    ? await tx.employeeRun.findMany({
        where: { ...where, id: { in: ids } },
        include: { work: { orderBy: [{ createdAt: "asc" }, { key: "asc" }] } },
      })
    : [];
  runs.sort((a, b) => runIds.indexOf(a.id) - runIds.indexOf(b.id));
  return { runs, runIds };
}
