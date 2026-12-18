import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeRun,
  EmployeeWork,
  Prisma,
  ProjectEmployee,
} from "@prisma/client";
import { Tx, unavailable } from "./employee-access";
import { EmployeeMessageDto } from "./employee.dto";
import { historyText } from "../sessions/session-history";
import { sessionEvidence } from "./employee-session-policy";
import { resolveSources, sourceRefs } from "./employee-search";

export type Language = "en" | "uz" | "ru";

// Explicit API operations and slash commands are authoritative. No wording,
// punctuation, keyword, or UI locale selects a natural-language action.
export function messageMode(dto: EmployeeMessageDto, origin: string) {
  const mode =
    origin !== "owner" || dto.reviseRunId
      ? "work"
      : (dto.mode ??
        (["/status", "/schedules"].includes(dto.text.trim().toLowerCase())
          ? "status"
          : "route"));
  if (
    (dto.focusRunId && mode === "work") ||
    (dto.reviseRunId && dto.mode && dto.mode !== "work")
  )
    throw new BadRequestException("Choose chat or a work revision");
  return { mode, language: dto.language ?? "en" } as const;
}

export async function focusForChat(
  tx: Tx,
  e: ProjectEmployee,
  dto: EmployeeMessageDto,
) {
  const anchor = dto.replyToId
    ? await tx.employeeMessage.findFirst({
        where: { id: dto.replyToId, topic: { employeeId: e.id } },
        select: { id: true, topicId: true, replyToId: true },
      })
    : null;
  if (dto.replyToId && !anchor) throw unavailable();
  if (!dto.focusRunId && !anchor) return null;
  const selected = await tx.employeeRun.findFirst({
    where: {
      lane: "work",
      topic: { employeeId: e.id },
      ...(dto.focusRunId
        ? { id: dto.focusRunId.toLowerCase() }
        : {
            messageId: {
              in: [
                anchor!.id,
                ...(anchor?.replyToId ? [anchor.replyToId] : []),
              ],
            },
          }),
    },
  });
  if (dto.focusRunId && !selected) throw unavailable();
  if (anchor && selected && selected.topicId !== anchor.topicId)
    throw new ConflictException("Focus and reply have different topics");
  return selected;
}

const labels = {
  en: {
    running: "Working",
    queued: "Queued",
    waiting: "Waiting for you",
    blocked: "Blocked",
    paused: "Paused",
    completed: "Completed",
    cancelled: "Cancelled",
    superseded: "Revised",
    stopping: "Stopping",
    needs_verification: "Needs verification",
    empty: "I have no active assignments.",
    available: "I’m free for a new assignment now.",
    noRecent:
      "I couldn’t find a completed assignment from the last seven days.",
    more: "More active assignments",
    retry: "Next retry",
    planning: "Planning",
    done: "steps done",
    review: "for review",
    specialist: "Specialist in progress",
    stages: {
      search: "Looking up sources",
      analysis: "Preparing a response",
      draft: "Writing a draft",
      task: "Preparing a task",
      session: "Specialist session",
      summary: "Compiling results",
      browser: "Reading a page",
      design_review: "Design review",
      read_file: "Checking a file",
      document: "Preparing a download",
      schedule: "Preparing a schedule",
    },
    setup: "Waiting for setup",
    source: "Source changed",
    access: "Access changed",
    model: "Model unavailable",
    question: "Question",
    denied: "Declined",
  },
  uz: {
    running: "Bajarilmoqda",
    queued: "Navbatda",
    waiting: "Javobingizni kutyapman",
    blocked: "To‘xtab qoldi",
    paused: "Pauzada",
    completed: "Yakunlandi",
    cancelled: "Bekor qilindi",
    superseded: "Yangilandi",
    stopping: "To‘xtatilmoqda",
    needs_verification: "Tekshirish kerak",
    empty: "Hozir faol topshiriqlarim yo‘q.",
    available: "Hozir yangi topshiriq olishga tayyorman.",
    noRecent: "Oxirgi yetti kunda yakunlagan topshiriqlarim yo‘q.",
    more: "Yana faol topshiriqlar",
    retry: "Keyingi urinish",
    planning: "Rejalashtirish",
    done: "bosqich bajarildi",
    review: "ko‘rib chiqish uchun",
    specialist: "Mutaxassis ishlayapti",
    stages: {
      search: "Manbalarni qidirish",
      analysis: "Javob tayyorlash",
      draft: "Qoralama yozish",
      task: "Vazifa tayyorlash",
      session: "Mutaxassis seansi",
      summary: "Natijalarni jamlash",
      browser: "Sahifani o‘qish",
      design_review: "Dizaynni tekshirish",
      read_file: "Faylni tekshirish",
      document: "Fayl tayyorlash",
      schedule: "Jadvalni tayyorlash",
    },
    setup: "Sozlash kerak",
    source: "Manba o‘zgardi",
    access: "Ruxsat o‘zgardi",
    model: "Model mavjud emas",
    question: "Savol",
    denied: "Rad etildi",
  },
  ru: {
    running: "В работе",
    queued: "В очереди",
    waiting: "Жду вашего ответа",
    blocked: "Заблокировано",
    paused: "Приостановлено",
    completed: "Завершено",
    cancelled: "Отменено",
    superseded: "Обновлено",
    stopping: "Останавливается",
    needs_verification: "Нужна проверка",
    empty: "Сейчас у меня нет активных поручений.",
    available: "Сейчас я готов к новому заданию.",
    noRecent: "За последние семь дней я не завершал заданий.",
    more: "Других активных поручений",
    retry: "Следующая попытка",
    planning: "Планирование",
    done: "этапов готово",
    review: "на проверке",
    specialist: "Специалист работает",
    stages: {
      search: "Поиск источников",
      analysis: "Подготовка ответа",
      draft: "Работа над черновиком",
      task: "Подготовка задачи",
      session: "Сессия специалиста",
      summary: "Подготовка итогов",
      browser: "Чтение страницы",
      design_review: "Проверка дизайна",
      read_file: "Проверка файла",
      document: "Подготовка файла",
      schedule: "Подготовка расписания",
    },
    setup: "Необходима настройка",
    source: "Источник изменился",
    access: "Доступ изменился",
    model: "Модель недоступна",
    question: "Вопрос",
    denied: "Отклонено",
  },
};
const terminal = ["completed", "cancelled", "superseded"];
export function activeState(
  w: Pick<EmployeeWork, "state" | "leaseUntil">,
  now = new Date(),
) {
  return w.state === "leased"
    ? w.leaseUntil && w.leaseUntil > now
      ? "working"
      : "queued"
    : w.state;
}

export async function workProgress(
  tx: Tx,
  e: ProjectEmployee,
  focus?: Pick<EmployeeRun, "initiativeId"> | null,
  topicId?: string,
) {
  const where: Prisma.EmployeeRunWhereInput = {
    lane: "work",
    topic: { employeeId: e.id },
    ...(focus
      ? { initiativeId: focus.initiativeId }
      : { status: { notIn: terminal }, ...(topicId ? { topicId } : {}) }),
  };
  const [rows, total] = await Promise.all([
    tx.employeeRun.findMany({
      where,
      orderBy: focus
        ? { revision: "desc" }
        : [{ updatedAt: "desc" }, { id: "asc" }],
      take: focus ? 1 : 8,
      select: {
        id: true,
        status: true,
        revision: true,
        updatedAt: true,
        message: { select: { text: true } },
        work: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            state: true,
            kind: true,
            leaseUntil: true,
            dueAt: true,
            result: true,
            artifactId: true,
            dependencies: true,
            key: true,
            interactions: {
              where: {
                kind: { in: ["question", "command", "file", "mcp"] },
                state: "pending",
                expiresAt: { gt: new Date() },
              },
              take: 1,
              select: { id: true },
            },
          },
        },
      },
    }),
    focus ? 1 : tx.employeeRun.count({ where }),
  ]);
  const activeSessions = new Set<string>();
  for (const r of rows) {
    for (const step of r.work) {
      if (
        step.kind !== "session" ||
        step.state !== "queued" ||
        !step.artifactId
      )
        continue;
      const session = await sessionEvidence(tx, e, step.artifactId);
      if (
        session?.status === "RUNNING" &&
        session.runLeaseExpiresAt &&
        session.runLeaseExpiresAt > new Date()
      ) {
        activeSessions.add(session.id);
        break;
      }
    }
  }
  return {
    total,
    items: rows.map((r) => {
      const visible = r.work.filter((s) => s.kind !== "route");
      const actions = visible.filter((s) => s.kind !== "plan");
      const steps = actions.length ? actions : visible;
      const done = new Set(
        r.work.filter((w) => w.state === "done").map((w) => w.key),
      );
      const review = steps.filter(
        (w) => w.state === "review" || w.interactions.length,
      );
      const working = steps.find((s) => activeState(s) === "working");
      const specialist = steps.find(
        (s) =>
          s.kind === "session" &&
          s.artifactId &&
          s.state === "queued" &&
          activeSessions.has(s.artifactId),
      );
      const blocked = steps.find(
        (s) => s.state === "blocked" || s.state === "denied",
      );
      const queued = steps
        .filter(
          (s) =>
            activeState(s) === "queued" &&
            s.dependencies.every((d) => done.has(d)),
        )
        .sort((a, b) => +a.dueAt - +b.dueAt)[0];
      const closed =
        terminal.includes(r.status) ||
        r.status === "stopping" ||
        r.status === "needs_verification";
      const status = closed
        ? r.status
        : e.paused
          ? "paused"
          : working
            ? "running"
            : review.length
              ? "waiting"
              : specialist
                ? "specialist"
                : queued
                  ? "queued"
                  : (blocked?.state ?? r.status);
      const current = working ?? review[0] ?? specialist ?? queued ?? blocked;
      return {
        id: r.id,
        revision: r.revision,
        updatedAt: r.updatedAt,
        status,
        brief: historyText(r.message.text).replace(/\s+/gu, " ").slice(0, 120),
        completed: steps.filter((w) => w.state === "done").length,
        steps: steps.length,
        review: review.length,
        step: closed ? null : current?.kind,
        retryAt:
          status === "queued" && queued?.result && queued.dueAt > new Date()
            ? queued.dueAt
            : null,
        // No worker prose or evidence can escape into a permanent progress message.
        reason:
          !closed &&
          current?.result &&
          /^[A-Z_]{3,64}$/.test(current.result) &&
          ["queued", "blocked", "denied"].includes(current.state)
            ? current.result
            : null,
      };
    }),
  };
}

type FinishedKind = "file" | "draft" | "task" | "session" | "response";
type Completion = { at: Date; brief: string; kind: FinishedKind };

// Retrospectives have a longer horizon than the conversation. This read
// never adds candidates to the list of assignments the router can change.
export async function recentCompletions(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  request: { sequence: number; createdAt: Date },
  limit: 1 | 3,
): Promise<Completion[]> {
  const rows = await tx.employeeRun.findMany({
    where: {
      topic: { employeeId: e.id },
      lane: "work",
      status: "completed",
      message: { sequence: { lt: request.sequence } },
      updatedAt: {
        gte: new Date(request.createdAt.getTime() - 7 * 86400000),
        lte: request.createdAt,
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: 8,
    select: {
      id: true,
      updatedAt: true,
      revision: true,
      initiativeId: true,
      message: { select: { text: true } },
      work: {
        where: {
          state: "done",
          kind: {
            in: [
              "draft",
              "task",
              "session",
              "analysis",
              "summary",
              "plan",
              "document",
            ],
          },
        },
        select: { id: true, kind: true, artifactId: true, sourceRefs: true },
      },
    },
  });
  if (!rows.length) return [];
  // A route, a plan or an intermediate analysis is not a delivered answer.
  // Check the exact receipts before classifying a response or a file export.
  const keys = rows.flatMap((r) => [
    r.id + ":answer",
    ...r.work.flatMap((w) =>
      w.kind === "session" || w.kind === "document"
        ? [r.id + ":file:" + w.id]
        : ["analysis", "summary"].includes(w.kind)
          ? [r.id + ":result:" + w.id]
          : [],
    ),
  ]);
  const changed = rows.filter((r) => r.revision > 1).map((r) => r.initiativeId);
  const [receipts, originals, resolve] = await Promise.all([
    tx.employeeMessage.findMany({
      where: {
        topic: { employeeId: e.id },
        role: "employee",
        sequence: { lt: request.sequence },
        requestKey: { in: keys },
      },
      select: { requestKey: true },
    }),
    changed.length
      ? tx.employeeRun.findMany({
          where: {
            topic: { employeeId: e.id },
            lane: "work",
            revision: 1,
            initiativeId: { in: changed },
          },
          select: { initiativeId: true, message: { select: { text: true } } },
        })
      : [],
    resolveSources(
      tx,
      e,
      grants,
      rows.flatMap((r) => r.work),
    ),
  ]);
  const delivered = new Set(receipts.map((m) => m.requestKey));
  const recent: Completion[] = [];
  for (const row of rows) {
    const refs = row.work.flatMap((w) => sourceRefs(w.sourceRefs));
    if (resolve(refs).length !== refs.length) continue;
    const artifact = (kind: string) =>
      row.work.some(
        (w) =>
          w.kind === kind &&
          w.artifactId &&
          sourceRefs(w.sourceRefs).some(
            (ref) => ref.type === kind && ref.id === w.artifactId,
          ),
      );
    let kind: FinishedKind;
    if (
      row.work.some(
        (w) =>
          (w.kind === "session" || w.kind === "document") &&
          delivered.has(row.id + ":file:" + w.id) &&
          sourceRefs(w.sourceRefs).some(
            (ref) =>
              ref.type === "file" ||
              (ref.type === "attachment" && ref.id === w.artifactId),
          ),
      )
    )
      kind = "file";
    else if (artifact("draft")) kind = "draft";
    else if (artifact("task")) kind = "task";
    else if (artifact("session")) kind = "session";
    else if (
      delivered.has(row.id + ":answer") ||
      row.work.some((w) => delivered.has(row.id + ":result:" + w.id))
    )
      kind = "response";
    else continue;
    // Only the owner's own brief and recorded outcomes enter a permanent
    // status message. Never echo worker prose, file paths or retrieved text.
    const original = originals.find((r) => r.initiativeId === row.initiativeId);
    const description = historyText(original?.message.text ?? row.message.text)
      .replace(/\s+/gu, " ")
      .trim();
    const chars = Array.from(description);
    const brief =
      chars.length > 96
        ? chars
            .slice(0, 95)
            .join("")
            .replace(/\s+\S*$/u, "") + "…"
        : description;
    recent.push({ at: row.updatedAt, brief, kind });
    if (recent.length === limit) break;
  }
  return recent;
}

function completionText(r: Completion, language: Language, timeZone: string) {
  const date = new Intl.DateTimeFormat(language, {
    timeZone,
    month: "short",
    day: "numeric",
  }).format(r.at);
  const title = r.brief.replace(/([\\*_~\x60[\]<>])/gu, "\\$1");
  switch (language) {
    case "en": {
      const outcome = {
        file: "I saved a file in Project Files for",
        draft: "I saved a private draft for",
        task: "I created a board task for",
        session: "I finished a specialist session for",
        response: "I finished your request",
      }[r.kind];
      return (
        "On " + date + ", " + outcome + " “" + title.replace(/\.$/u, "") + "”."
      );
    }
    case "uz": {
      const outcome = {
        file: "loyiha fayllariga fayl saqladim",
        draft: "shaxsiy qoralama saqladim",
        task: "doskada vazifa yaratdim",
        session: "mutaxassis seansini yakunladim",
        response: "javob tayyorladim",
      }[r.kind];
      return date + " kuni “" + title + "” bo‘yicha " + outcome + ".";
    }
    case "ru": {
      const outcome = {
        file: "сохранил файл в проекте",
        draft: "сохранил личный черновик",
        task: "создал задачу на доске",
        session: "завершил сеанс специалиста",
        response: "подготовил ответ",
      }[r.kind];
      return (
        date +
        " я " +
        outcome +
        " по запросу «" +
        title.replace(/\.$/u, "") +
        "»."
      );
    }
  }
}

export function activityText(
  progress: Awaited<ReturnType<typeof workProgress>>,
  recent: Completion[],
  language: Language,
  timeZone: string,
  recap: boolean,
) {
  const live = progressText(progress, language, timeZone);
  const lines = recent.map((r) => completionText(r, language, timeZone));
  if (!recap) return [live, ...lines].join("\n\n");
  if (!lines.length) lines.push(labels[language].noRecent);
  lines.push(progress.total ? live : labels[language].available);
  return lines.join("\n\n");
}

export function progressText(
  progress: Awaited<ReturnType<typeof workProgress>>,
  language: Language,
  timeZone: string,
) {
  const copy = labels[language];
  if (!progress.items.length) return copy.empty;
  const lines = progress.items.map((r) => {
    const stage = copy.stages[r.step as keyof typeof copy.stages];
    const reason = r.reason;
    const details = [
      r.step === "plan"
        ? copy.planning
        : r.completed + "/" + r.steps + " " + copy.done,
      stage,
      r.review ? r.review + " " + copy.review : null,
      reason === "MODEL_UNCONFIGURED" ||
      reason === "EMPLOYEE_EXECUTOR_UNAVAILABLE"
        ? copy.setup
        : reason?.startsWith("MODEL_")
          ? copy.model
          : reason === "AUTHORITY_CHANGED"
            ? copy.access
            : reason === "SOURCE_CHANGED"
              ? copy.source
              : reason
                ? copy.blocked
                : null,
      r.retryAt
        ? copy.retry +
          " " +
          r.retryAt.toLocaleString(language, {
            timeZone,
            dateStyle: "short",
            timeStyle: "short",
          })
        : null,
    ];
    return (
      "• " +
      r.brief.replace(/([\\*_~\x60[\]<>])/gu, "\\$1") +
      " — " +
      (copy[r.status as keyof typeof copy] ?? r.status) +
      " · " +
      details.filter(Boolean).join(" · ")
    );
  });
  if (progress.total > lines.length)
    lines.push(copy.more + " " + (progress.total - lines.length));
  return lines.join("\n\n");
}
