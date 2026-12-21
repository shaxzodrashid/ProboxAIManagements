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
import { sourceRefs, searchSources } from "./employee-search";
import type { Decision, RoutingInput } from "./employee-routing";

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

// Only actionable blockers belong in the conversation. Routine progress and
// transient backoff stay in the on-demand work view.
const attention = {
  model: {
    en: "I can’t use the selected model. Check its access in Settings → Agents. I’ll retry automatically.",
    ru: "Выбранная модель недоступна. Проверьте доступ в настройках агента. Повторю попытку автоматически.",
    uz: "Tanlangan model ishlamayapti. Sozlamalardagi agent bo‘limida ruxsatni tekshiring. Avtomatik qayta urinaman.",
  },
  sessionSettings: {
    en: "The selected Session settings are no longer available. Send a new request so I can choose again.",
    ru: "Выбранные настройки сеанса больше недоступны. Отправьте новый запрос, чтобы я мог выбрать другие.",
    uz: "Tanlangan seans sozlamalari endi mavjud emas. Qayta tanlashim uchun yangi so‘rov yuboring.",
  },
  executor: {
    en: "The specialist worker is unavailable. I’ve kept the assignment queued and will retry when the worker is ready.",
    ru: "Исполнитель сеанса недоступен. Задание осталось в очереди, я продолжу, когда исполнитель будет готов.",
    uz: "Seans ijrochisi mavjud emas. Topshiriq navbatda qoldi. Ijrochi tayyor bo‘lganda davom etaman.",
  },
  rights: {
    en: "I don’t have permission for this step. Check the delegated actions and project access before revising the brief.",
    ru: "У меня нет прав на этот шаг. Проверьте доступ к проекту и разрешённые действия перед уточнением задания.",
    uz: "Bu qadam uchun ruxsatim yo‘q. Topshiriqni yangilashdan oldin loyiha va agent ruxsatlarini tekshiring.",
  },
  source: {
    en: "A source changed or is no longer available. I stopped this step to protect newer work. Please confirm which version to use.",
    ru: "Источник изменился или недоступен. Я остановил этот шаг, чтобы сохранить новые правки. Уточните, какую версию использовать.",
    uz: "Manba o‘zgardi yoki undan foydalanib bo‘lmaydi. Yangi tahrirlarni saqlash uchun bu qadamni to‘xtatdim. Qaysi versiyani ishlatay?",
  },
  verification: {
    en: "I couldn’t verify the specialist’s result. Check the linked Session before retrying so we don’t repeat work.",
    ru: "Не удалось проверить результат. Перед повторным запуском проверьте связанный сеанс, чтобы не продублировать работу.",
    uz: "Natijani tekshirib bo‘lmadi. Ish takrorlanmasligi uchun qayta boshlashdan oldin bog‘langan seansni tekshiring.",
  },
  declined: {
    en: "The automatic reviewer declined this action. You can see why in Work and evidence.",
    ru: "Автоматическая проверка отклонила действие. Причина указана в разделе «Работа и результаты».",
    uz: "Avtomatik tekshiruvchi amalni rad etdi. Sababini «Ish va dalillar» bo‘limida ko‘rishingiz mumkin.",
  },
  output: {
    en: "I couldn’t produce the requested deliverable with the available actions. Check the delegated tools or revise the request.",
    ru: "Доступных действий не хватило для получения результата. Проверьте разрешённые инструменты или уточните задание.",
    uz: "Mavjud amallar bilan so‘ralgan natijani tayyorlay olmadim. Ruxsat etilgan vositalarni tekshiring yoki topshiriqni aniqlashtiring.",
  },
  repeated: {
    en: "I couldn’t make progress with the available evidence. Please clarify the missing detail or share another source.",
    ru: "Текущих данных недостаточно. Уточните недостающую деталь или укажите другой источник.",
    uz: "Mavjud ma’lumotlar yetarli emas. Tafsilotlarni aniqlashtiring yoki boshqa manbani ko‘rsating.",
  },
  calendar: {
    en: "I couldn’t schedule this. Send a new request with a future time and timezone, without attachments.",
    ru: "Не удалось запланировать задание. Укажите будущее время и часовой пояс в новом сообщении без вложений.",
    uz: "Ishni rejalashtira olmadim. Faylsiz yangi xabarda kelgusi vaqt va vaqt mintaqasini ko‘rsating.",
  },
  storage: {
    en: "The private file space is full. Remove unneeded attachments before retrying.",
    ru: "Место для личных файлов закончилось. Удалите ненужные вложения и повторите попытку.",
    uz: "Shaxsiy fayllar uchun joy qolmadi. Keraksiz fayllarni o‘chirib qayta urinib ko‘ring.",
  },
};
export const attentionReason: Record<string, keyof typeof attention> = {
  MODEL_UNCONFIGURED: "model",
  MODEL_REQUEST_REJECTED: "model",
  MODEL_AUTH_FAILED: "model",
  EMPLOYEE_EXECUTOR_UNAVAILABLE: "executor",
  SESSION_SELECTION_UNAVAILABLE: "sessionSettings",
  AUTHORITY_CHANGED: "rights",
  CAPABILITY_NOT_DELEGATED: "rights",
  SOURCE_CHANGED: "source",
  SESSION_NEEDS_VERIFICATION: "verification",
  SESSION_OUTPUT_MISSING: "verification",
  AUTO_DENIED: "declined",
  DELIVERABLE_NOT_PLANNED: "output",
  REPEATED_PLAN: "repeated",
  INVALID_DOCUMENT: "output",
  ATTACHMENT_STORAGE_FULL: "storage",
  SCHEDULE_EXPIRED: "calendar",
  SCHEDULE_REQUIRES_OWNER: "calendar",
};
export async function blocker(tx: Tx, runId: string, code: string) {
  if (!Object.hasOwn(attentionReason, code)) return;
  const reason = attentionReason[code]!;
  const run = await tx.employeeRun.findUniqueOrThrow({
    where: { id: runId },
    select: { message: { select: { language: true } } },
  });
  const language = run.message.language as Language;
  return { reason, text: attention[reason][language] };
}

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
        status: { in: ["queued", "running", "waiting", "blocked"] },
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
        NOT: [
          { requestKey: { endsWith: ":ack" } },
          { requestKey: { endsWith: ":routing-delay" } },
          { requestKey: { contains: ":attention:" } },
        ],
      },
      orderBy: { sequence: "desc" },
      select,
      take: 8,
    }),
  ]);
  const candidates = [...active.slice(0, 12), ...completed.slice(0, 4)];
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
      text: excerpt(m.text, m.requestKey.endsWith(":status") ? 900 : 260),
      ...(idx >= 0 ? { target: targetFor(idx) } : {}),
    };
  });
  const input: RoutingInput = {
    step: "route",
    employeeName: e.name,
    message: historyText(message.text),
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
      const orig = originals.find((o) => o.initiativeId === a.initiativeId);
      return {
        target: targetFor(i),
        brief: excerpt(a.message.text, 400),
        ...(orig ? { original: excerpt(orig.message.text, 300) } : {}),
        status: a.status,
        steps: a.work.map((w) => ({
          key: w.key,
          kind: w.kind,
          state: w.state,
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
