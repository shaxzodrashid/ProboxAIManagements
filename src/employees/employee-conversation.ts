import type {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
} from "@prisma/client";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import { topicWindowMs } from "./employee-contract";
import type { Language } from "./employee-chat";
import { sourceRefs, searchSources, resolveSources } from "./employee-search";
import { failureText, stepFailure } from "./employee-failures";
import type { Decision, RoutingInput } from "./employee-routing";
import { readableWork, sessionSummary } from "./employee-context-summary";

// Clean only the opening address of an outgoing chat reply. Do not rewrite
// self-introductions, quoted briefs, employee names elsewhere, or user input.
export function chatGreeting(text: string, employeeName: string) {
  const opening =
    /^((?:👋\s*)?(?:hi|hey|hello|good (?:morning|afternoon|evening)|привет|здравствуйте|добрый (?:день|вечер)|доброе утро|salom|assalomu alaykum|салом|ассалому алайкум)),?\s+/iu.exec(
      text,
    );
  if (!opening) return text;
  const rest = text.slice(opening[0].length);
  const name = employeeName.trim();
  if (!name) return text;
  const bold = rest.startsWith("**") ? "**" : "";
  const address = bold + name + bold;
  if (
    rest.slice(0, address.length).normalize("NFKC").toLowerCase() !==
    address.normalize("NFKC").toLowerCase()
  )
    return text;
  const tail = rest.slice(address.length);
  if (tail && !/^\s*(?:[!,.?…:👋]|$)/u.test(tail)) return text;
  return opening[1] + (tail || "!");
}

export function excerpt(text: string, size: number) {
  const chars = Array.from(historyText(text).replace(/\s+/gu, " ").trim());
  return chars.length > size
    ? chars.slice(0, size - 1).join("") + "…"
    : chars.join("");
}

export function understood(
  brief: string,
  language: Language,
  revision: boolean,
  summary?: string,
) {
  const copy = {
    en: ["I’ll get started on that.", "I’ll apply that change."],
    ru: ["Беру в работу.", "Учту это изменение."],
    uz: ["Ishga kirishaman.", "Bu o‘zgarishni hisobga olaman."],
  }[language];
  // The original is already visible. Do not quote a long or sensitive brief
  // back to its author when the router supplied only intent labels.
  const action =
    summary &&
    historyText(summary) === summary &&
    !/[\r\n]|https?:\/\//iu.test(summary) &&
    summary.trim().toLowerCase() !== brief.trim().toLowerCase()
      ? summary
      : null;
  if (!action) return copy[revision ? 1 : 0]!;
  return excerpt(action, 320).replace(/([\\*_~\x60[\]<>])/gu, "\\$1");
}
export const clarifications = {
  en: "Which assignment do you mean? Reply to the original message with your change. I’ve left the work unchanged.",
  uz: "Qaysi topshiriqni nazarda tutyapsiz? O‘zgarishni asl xabarga javob qilib yozing. Hozircha hech narsani o‘zgartirmadim.",
  ru: "Какое задание вы имеете в виду? Напишите изменение в ответ на исходное сообщение. Пока ничего не менял.",
};

export type Conversation = Awaited<ReturnType<typeof conversation>>;
export type InboxItem = EmployeeWork & {
  run: EmployeeRun & { message: EmployeeMessage };
};
const workSelect = {
  id: true,
  key: true,
  kind: true,
  state: true,
  instruction: true,
  artifactId: true,
  target: true,
  sourceRefs: true,
  fence: true,
} as const;
export const captureConversation = {
  id: true,
  initiativeId: true,
  topicId: true,
  messageId: true,
  status: true,
  revision: true,
  message: { select: { text: true, sequence: true } },
  work: {
    where: { kind: { notIn: ["route", "plan", "summary"] as string[] } },
    select: workSelect,
    orderBy: { createdAt: "asc" as const },
    take: 16,
  },
} as const;

export async function conversation(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
  grants: Set<string>,
) {
  const { message } = s.run;
  const where = { topic: { employeeId: e.id } };
  const before = { sequence: { lt: message.sequence } };
  const since = new Date(message.createdAt.getTime() - topicWindowMs());
  const meta = s.target as { language?: Language; focusRunId?: string } | null;
  const select = {
    id: true,
    topicId: true,
    role: true,
    text: true,
    replyToId: true,
    resultWorkId: true,
    requestKey: true,
    run: { select: { initiativeId: true, lane: true } },
    attachments: {
      where: { libraryRevisionId: null },
      orderBy: { position: "asc" },
      select: { id: true, sha256: true, mime: true, name: true },
    },
  } as const;
  const anchor = message.replyToId
    ? await tx.employeeMessage.findFirst({
        where: { ...where, ...before, id: message.replyToId },
        select,
      })
    : null;
  const focusId = meta?.focusRunId;
  const focused =
    focusId || anchor
      ? await tx.employeeRun.findFirst({
          where: {
            ...where,
            lane: "work",
            message: before,
            ...(focusId
              ? { id: focusId }
              : {
                  messageId: {
                    in: [
                      anchor!.id,
                      ...(anchor!.replyToId ? [anchor!.replyToId] : []),
                    ],
                  },
                }),
          },
          select: { initiativeId: true, topicId: true },
        })
      : null;
  const eligible = {
    ...where,
    lane: "work",
    message: before,
    ...(focused
      ? { initiativeId: focused.initiativeId }
      : anchor && !anchor.requestKey.endsWith(":clarify")
        ? { topicId: anchor.topicId }
        : {}),
  };
  // One explicitly quoted initiative is always eligible, however old. Only
  // select earlier messages: a later instruction cannot leak into this turn.
  const [active, completed, recent] = await Promise.all([
    tx.employeeRun.findMany({
      where: {
        ...eligible,
        status: {
          in: ["queued", "running", "waiting", "blocked", "needs_verification"],
        },
      },
      orderBy: { createdAt: "desc" },
      select: captureConversation,
      take: 13,
    }),
    tx.employeeRun.findMany({
      where: {
        ...eligible,
        status: "completed",
        // Quiet background receipts must not displace actionable owner briefs.
        ...(!focused && !anchor
          ? { updatedAt: { gte: since }, message: { ...before, role: "owner" } }
          : {}),
      },
      orderBy: { updatedAt: "desc" },
      select: captureConversation,
      take: 5,
    }),
    tx.employeeMessage.findMany({
      where: {
        ...where,
        ...before,
        ...(anchor
          ? { topicId: anchor.topicId }
          : {
              createdAt: { gte: since },
              // A later scheduled check is not an answer to a chat question.
              // Quoting its message still selects that exact topic.
              topic: {
                employeeId: e.id,
                OR: [
                  { messages: { none: { role: "schedule" } } },
                  { messages: { some: { role: "owner", ...before } } },
                ],
              },
            }),
        NOT: [{ requestKey: { endsWith: ":ack" } }],
      },
      orderBy: { sequence: "desc" },
      select,
      take: 8,
    }),
  ]);
  const candidates = [...active.slice(0, 12), ...completed.slice(0, 4)];
  const readableSession = await readableWork(
    tx,
    e,
    grants,
    e.capabilities.includes("session") && grants.has("sessions.read")
      ? candidates.flatMap((c) => c.work.filter((w) => w.kind === "session"))
      : [],
  );
  // Pin failures and open questions separately. A long run can easily
  // exceed the first 16 action targets, and plans are never edit targets.
  const issues = candidates.length
    ? await tx.employeeWork.findMany({
        where: {
          runId: { in: candidates.map((c) => c.id) },
          OR: [
            { state: { in: ["blocked", "denied"] } },
            { kind: "question", state: "review" },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: { ...workSelect, runId: true, result: true, decision: true },
      })
    : [];
  for (const c of candidates)
    for (const q of issues.filter(
      (w) => w.runId === c.id && w.kind === "question" && w.state === "review",
    ))
      if (!c.work.some((w) => w.id === q.id)) c.work.push(q);
  // Keep actual IDs server-side. Only earlier owner uploads are candidates,
  // never files found in a project search, assistant output or file bytes.
  const uploadMessages =
    anchor && issues.some((w) => w.kind === "question" && w.state === "review")
      ? await tx.employeeMessage.findMany({
          where: {
            ...where,
            ...before,
            role: "owner",
            createdAt: { gte: since },
            attachments: { some: { libraryRevisionId: null } },
          },
          orderBy: { sequence: "desc" },
          take: 4,
          select,
        })
      : recent;
  const uploads = sourceRefs(s.sourceRefs).some((r) => r.type === "attachment")
    ? []
    : uploadMessages
        .filter((m) => m.role === "owner")
        .flatMap((m) => m.attachments.map((file) => ({ message: m, file })))
        .slice(0, 12)
        .map((item, i) => ({ ...item, label: "U" + (i + 1) }));
  const originals = candidates.some((c) => c.revision > 1)
    ? await tx.employeeRun.findMany({
        where: {
          ...where,
          initiativeId: {
            in: candidates
              .filter((c) => c.revision > 1)
              .map((c) => c.initiativeId),
          },
          revision: 1,
        },
        select: { initiativeId: true, message: { select: { text: true } } },
      })
    : [];
  const targetFor = (index: number) => "A" + (index + 1);
  const lastReply = anchor ?? recent[0];
  const pending =
    lastReply?.role === "employee" &&
    lastReply.requestKey.endsWith(":clarify") &&
    lastReply.replyToId
      ? await tx.employeeWork.findFirst({
          where: {
            kind: "route",
            state: "done",
            run: {
              messageId: lastReply.replyToId,
              ...where,
              message: { ...before, role: "owner" },
            },
          },
          select: {
            id: true,
            target: true,
            run: { select: { message: { select: { id: true, text: true } } } },
          },
        })
      : null;
  const detail = pending?.target as {
    options?: string[];
    resolvedBy?: string;
  } | null;
  const options =
    detail?.options?.map((id) => candidates.findIndex((c) => c.id === id)) ??
    [];
  const change =
    pending && !detail?.resolvedBy && options.length && !options.includes(-1)
      ? pending
      : undefined;
  const open = candidates.flatMap((c) =>
    c.work.filter((w) => w.kind === "question" && w.state === "review"),
  );
  const readable = new Set<string>();
  // The classifier never sees tool payloads, arbitrary retrieved documents,
  // worker prompts, or stale question text.
  for (const w of open.slice(0, 8)) {
    const refs = sourceRefs(w.sourceRefs);
    if (
      !refs.length ||
      (await searchSources(tx, e, grants, { q: "" }, refs)).length ===
        refs.length
    )
      readable.add(w.id);
  }
  // Evidence-backed messages deliberately store only a placeholder. Recover
  // a bounded excerpt of the agent's answer after rechecking all its sources.
  const replyIds = recent.flatMap((m) =>
    m.role === "employee" && m.resultWorkId ? [m.resultWorkId] : [],
  );
  const answers = replyIds.length
    ? await tx.employeeWork.findMany({
        where: {
          id: { in: replyIds },
          run: { ...where, lane: "chat", message: before },
          kind: "chat",
          state: "done",
        },
        select: { id: true, sourceRefs: true, result: true },
      })
    : [];
  const bounded = answers.filter((w) => sourceRefs(w.sourceRefs).length <= 32);
  const resolve = await resolveSources(tx, e, grants, bounded);
  const excerpts = new Map<string, string>();
  for (const w of bounded) {
    const refs = sourceRefs(w.sourceRefs);
    if (w.result && resolve(refs).length === refs.length)
      excerpts.set(w.id, excerpt(w.result, 260));
  }
  const history = recent.reverse().map((m) => {
    const idx = candidates.findIndex(
      (c) =>
        c.messageId === m.id ||
        c.messageId === m.replyToId ||
        c.initiativeId === m.run?.initiativeId,
    );
    return {
      role: m.role,
      // A recap may list several deliveries before saying whether the
      // employee is free. Keep that last sentence for the next turn.
      text:
        excerpts.get(m.resultWorkId ?? "") ??
        excerpt(m.text, m.requestKey.endsWith(":status") ? 900 : 260),
      ...(idx >= 0 ? { target: targetFor(idx) } : {}),
    };
  });
  const input: RoutingInput = {
    step: "route",
    employeeName: e.name,
    message: historyText(message.text),
    ...(uploads.length
      ? {
          uploads: uploads.map(({ label, file, message: from }) => ({
            label,
            type: file.mime,
            name: excerpt(file.name, 90),
            from: excerpt(from.text, 160),
          })),
        }
      : {}),
    language: meta?.language ?? "en",
    ...(change
      ? {
          pendingChange: {
            request: excerpt(change.run.message.text, 1200),
            options: options.map(targetFor),
          },
        }
      : {}),
    ...(anchor
      ? { quote: { role: anchor.role, text: excerpt(anchor.text, 600) } }
      : {}),
    ...(focused && candidates.length ? { focus: targetFor(0) } : {}),
    assignments: candidates.map((a, i) => {
      const issue = issues.find(
        (w) => w.runId === a.id && w.state !== "review",
      );
      const orig = originals.find((o) => o.initiativeId === a.initiativeId);
      return {
        target: targetFor(i),
        brief: excerpt(a.message.text, 400),
        ...(orig ? { original: excerpt(orig.message.text, 300) } : {}),
        status: a.status,
        ...(a.status === "needs_verification"
          ? {
              failure: {
                stage: "session",
                reason: failureText(
                  "SESSION_STOP_UNCONFIRMED",
                  meta?.language ?? "en",
                ),
              },
            }
          : issue
            ? {
                failure: {
                  stage: issue.kind,
                  reason: failureText(
                    stepFailure(issue),
                    meta?.language ?? "en",
                  ),
                },
              }
            : {}),
        steps: a.work.map((w) => ({
          key: w.key,
          kind: w.kind,
          state: w.state,
          ...(readableSession(w) ? sessionSummary(w, e, grants) : {}),
          ...(readable.has(w.id)
            ? { question: excerpt(w.instruction, 320) }
            : {}),
        })),
      };
    }),
    history,
    moreAssignments: active.length > 12,
  };
  const latest = recent.at(-1);
  return {
    input,
    uploads,
    candidates,
    anchor,
    focusId,
    readable,
    change,
    staleChoice: !!pending && !change,
    lastReply: latest?.role === "employee" ? latest : undefined,
    missingAnchor: !!message.replyToId && !anchor,
    chatTopic:
      latest?.run?.lane === "chat" ||
      (latest?.role === "employee" &&
        recent.some((m) => m.id === latest.replyToId && m.run?.lane === "chat"))
        ? latest.topicId
        : undefined,
  };
}

export function routingTarget(convo: Conversation, d: Decision) {
  const index = convo.input.assignments.findIndex((c) => c.target === d.target);
  return convo.candidates[index];
}
