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

export type Language = "en" | "uz" | "ru";

// Explicit API operations and slash commands are authoritative. No wording,
// punctuation, keyword, or UI locale selects a natural-language action.
export function messageMode(dto: EmployeeMessageDto, origin: string) {
  const mode =
    origin !== "owner" || dto.reviseRunId
      ? "work"
      : (dto.mode ??
        (dto.text.trim().toLowerCase() === "/status" ? "status" : "route"));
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
export function activeState(w: Pick<EmployeeWork, "state" | "leaseUntil">) {
  return w.state === "leased"
    ? w.leaseUntil && w.leaseUntil > new Date()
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
                kind: "question",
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
