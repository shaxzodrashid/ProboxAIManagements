import type { ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { excerpt, type InboxItem } from "./employee-conversation";
import { sourceRefs } from "./employee-search";

type ReviewMessage = { role: string; text: string; quoted?: true };

// Context helps interpret a follow-up. Only the separate owner mandate and
// authenticated requests establish authority for the proposed action.
export async function reviewConversation(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
): Promise<ReviewMessage[]> {
  const { message, topicId } = s.run;
  if (message.role !== "owner") return [];
  const scope = {
    topic: { employeeId: e.id },
    sequence: { lt: message.sequence },
    role: { in: ["owner", "employee"] },
    attachments: { none: {} },
    NOT: [
      { requestKey: { endsWith: ":ack" } },
      { requestKey: { endsWith: ":status" } },
      { requestKey: { contains: ":attention:" } },
      { requestKey: { endsWith: ":routing-delay" } },
    ],
  };
  const select = {
    role: true,
    sequence: true,
    topicId: true,
    replyToId: true,
    text: true,
    resultWork: {
      select: {
        kind: true,
        state: true,
        result: true,
        instruction: true,
        sourceRefs: true,
        run: { select: { topicId: true } },
      },
    },
  } as const;
  const quote = message.replyToId
    ? await tx.employeeMessage.findFirst({
        where: { ...scope, id: message.replyToId, topicId },
        select,
      })
    : null;
  const parent =
    quote?.role === "employee" && quote.replyToId
      ? await tx.employeeMessage.findFirst({
          where: {
            ...scope,
            id: quote.replyToId,
            topicId,
            role: "owner",
            sequence: { lt: quote.sequence },
          },
          select,
        })
      : null;
  // Model-led turns can carry up to 16 messages from other topics. Only use those
  // selected by the planner, reserving room for the current conversation.
  const recent = await tx.employeeMessage.findMany({
    where: {
      ...scope,
      OR: [{ topicId, role: "owner" }, { id: { in: s.contextMessageIds } }],
    },
    select,
    orderBy: { sequence: "desc" },
    take: 24,
  });
  const verified = sourceRefs(s.sourceRefs);
  const selected = new Map<number, ReviewMessage>();
  let room = 6000 - 2;
  for (const m of [
    quote,
    parent,
    ...recent.filter((m) => m.topicId === topicId),
    ...recent.filter((m) => m.topicId !== topicId),
  ]) {
    if (!m || selected.has(m.sequence)) continue;
    const w = m.resultWork;
    let body = m.text;
    if (w) {
      // A stored placeholder cannot stand in for an inaccessible answer.
      // The worker revalidates the step's sources before and after review.
      if (
        m.role !== "employee" ||
        w.run.topicId !== m.topicId ||
        !["chat", "plan", "route", "summary", "analysis", "question"].includes(
          w.kind,
        ) ||
        (w.state !== "done" && !(w.kind === "question" && w.state === "review"))
      )
        continue;
      const refs = sourceRefs(w.sourceRefs);
      if (
        (w.sourceRefs !== null &&
          (!Array.isArray(w.sourceRefs) ||
            refs.length !== w.sourceRefs.length)) ||
        refs.some(
          (r) =>
            ["attachment", "upload_handle"].includes(r.type) ||
            !verified.some(
              (v) =>
                v.type === r.type &&
                v.id === r.id &&
                v.version === r.version &&
                v.start === r.start &&
                v.match === r.match,
            ),
        )
      )
        continue;
      body = w.kind === "question" ? w.instruction : (w.result ?? "");
    }
    const text = excerpt(body, m === quote ? 1500 : 900);
    if (!text) continue;
    const item: ReviewMessage = {
      role: m.role,
      text,
      ...(m === quote ? { quoted: true } : {}),
    };
    const cost = JSON.stringify(item).length + 1;
    if (cost > room) continue;
    room -= cost;
    selected.set(m.sequence, item);
    if (selected.size === 8) break;
  }
  return [...selected].sort(([a], [b]) => a - b).map(([, m]) => m);
}
