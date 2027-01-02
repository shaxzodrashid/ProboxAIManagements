import type { EmployeeInteraction, EmployeeMessage } from "@prisma/client";
import { type Tx } from "./employee-access";
import { runMessage } from "./employee-activity";
import { fingerprint, resolvedRuns } from "./employee-contract";

type Anchor = Pick<
  EmployeeMessage,
  "id" | "topicId" | "sequence" | "replyToId"
> | null;

export function messageLink(
  m: Pick<EmployeeMessage, "id" | "resultWorkId" | "requestKey">,
) {
  return {
    id: m.id,
    resultWorkId: m.resultWorkId,
    fileNotice: m.requestKey.endsWith(":file:" + m.resultWorkId),
  };
}

// Only carry the public message fields and the minimum needed to recheck links.
// In particular, never copy intake request keys or input hashes to Redis.
function inboxMessage(m: EmployeeMessage) {
  return {
    ...messageLink(m),
    topicId: m.topicId,
    sequence: m.sequence,
    role: m.role,
    kind:
      m.requestKey.includes(":attention:") ||
      m.requestKey.endsWith(":routing-delay")
        ? "attention"
        : m.requestKey.endsWith(":ack")
          ? "acknowledgement"
          : m.requestKey.includes(":progress:")
            ? "progress"
            : m.requestKey.endsWith(":status")
              ? "status"
              : m.requestKey.includes(":question")
                ? "question"
                : "message",
    authorName: m.authorName,
    text: m.text,
    reaction: m.reaction,
    ownerReaction: m.ownerReaction,
    reactionRevision: m.reactionRevision,
    telegramStatus: m.telegramStatus,
    replyToId: m.replyToId,
    createdAt: m.createdAt.toISOString(),
    answerKey: m.role === "decision" ? fingerprint([m.requestKey]) : null,
  };
}
export type InboxMessage = ReturnType<typeof inboxMessage>;

// The limit is per authorized step, even when one step has a large history.
export async function interactionWindow(tx: Tx, workIds: string[]) {
  const byWork = new Map<string, EmployeeInteraction[]>();
  if (!workIds.length) return byWork;
  const rows = await tx.$queryRaw<EmployeeInteraction[]>`
    SELECT i.* FROM unnest(${workIds}::text[]) AS w(id)
    CROSS JOIN LATERAL (
      SELECT * FROM "EmployeeInteraction" WHERE "workId" = w.id
      ORDER BY "expiresAt" DESC, id LIMIT 32
    ) i ORDER BY i."expiresAt" DESC, i.id`;
  for (const row of rows) {
    if (!byWork.has(row.workId)) byWork.set(row.workId, []);
    byWork.get(row.workId)!.push(row);
  }
  return byWork;
}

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
    const messages = rows.reverse().map(inboxMessage);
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
  return { messages: messages.map(inboxMessage), messageIds };
}

// Include replies to runs no longer in the current work window. A message's
// request key is not evidence of ownership or a link to a particular run.
export async function linkedRuns(
  tx: Tx,
  employeeId: string,
  messages: InboxMessage[],
  lastIds: string[] = [],
) {
  const replyIds = messages.flatMap((m) =>
    (m.role === "employee" || m.role === "system") && m.replyToId
      ? [m.replyToId]
      : [],
  );
  if (!replyIds.length && !lastIds.length) return [];
  return tx.employeeRun.findMany({
    where: {
      topic: { employeeId },
      OR: [
        {
          messageId: { in: replyIds },
          OR: [{ lane: "work" }, { work: { some: { kind: "task_check" } } }],
        },
        { id: { in: lastIds } },
      ],
    },
    select: { messageId: true, id: true, status: true, createdAt: true },
  });
}

// The three windows have independent limits. Resolve expensive work and
// evidence only for changed runs that are still visible to this owner.
export async function runOrder(tx: Tx, employeeId: string, anchor: Anchor) {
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
  const limit = 40;
  const [work, chat, history] = await Promise.all([
    list("work", { notIn: resolvedRuns }, limit + 1),
    list("chat", { notIn: resolvedRuns }, 10),
    list("work", { in: resolvedRuns }, 10),
  ]);
  let openWorkCount = work.length;
  let selected = work;
  if (openWorkCount > limit) {
    // New intake must never crowd an older approval out of the live queue.
    // Spend the extra queries only when this owner's active window is full.
    const open = { ...where, lane: "work", status: { notIn: resolvedRuns } };
    openWorkCount = await tx.employeeRun.count({ where: open });
    const urgent = await tx.employeeRun.findMany({
      where: {
        ...open,
        OR: [
          { status: { in: ["waiting", "needs_verification"] } },
          {
            work: {
              some: {
                OR: [
                  { state: "review" },
                  {
                    interactions: {
                      some: {
                        state: { in: ["pending", "needs_verification"] },
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
      },
      select,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit,
    });
    const seen = new Set(urgent.map((r) => r.id));
    selected = [...urgent, ...work.filter((r) => !seen.has(r.id))];
  }
  const window = [...selected.slice(0, limit), ...chat, ...history];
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
  return { runIds: window.map((r) => r.id), openWorkCount };
}

export async function runWindow(
  tx: Tx,
  employeeId: string,
  anchor: Anchor,
  changed?: string[],
  order?: Awaited<ReturnType<typeof runOrder>>,
) {
  const { runIds, openWorkCount } =
    order ?? (await runOrder(tx, employeeId, anchor));
  const ids = changed ? runIds.filter((id) => changed.includes(id)) : runIds;
  const runs = ids.length
    ? await tx.employeeRun.findMany({
        where: { topic: { employeeId }, id: { in: ids } },
        include: {
          message: { select: runMessage },
          work: { orderBy: [{ createdAt: "asc" }, { key: "asc" }] },
        },
      })
    : [];
  runs.sort((a, b) => runIds.indexOf(a.id) - runIds.indexOf(b.id));
  return { runs, runIds, openWorkCount };
}
