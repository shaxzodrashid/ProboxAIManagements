import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { Prisma, type ProjectEmployee } from "@prisma/client";
import { historyText } from "../sessions/session-history";
import { storedTaskDeadline } from "../tasks/task-deadline-value";
import type { Tx } from "./employee-access";
import type { Language } from "./employee-chat";

export const taskFilters = [
  "open",
  "today",
  "overdue",
  "my_open",
  "my_today",
  "my_overdue",
] as const;
export type TaskFilter = (typeof taskFilters)[number];
export function taskFilter(value: unknown): TaskFilter {
  if (!taskFilters.some((filter) => filter === value))
    throw new BadRequestException("Invalid task filter");
  return value as TaskFilter;
}

export function taskCheckTarget(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("filter" in value) ||
    Object.keys(value).length !== 1
  )
    throw new BadRequestException("Invalid task check");
  return { filter: taskFilter(value.filter) };
}

// Even an empty list is private board evidence. Downstream answers must
// retain the same search grant as the observation they summarize.
export function reportEvidence(id: string, report: TaskReport) {
  return report.refs.length
    ? report.refs
    : [{ type: "board_report", id, version: report.digest }];
}

const copy = {
  en: {
    open: "Open project tasks",
    today: "Project tasks due today",
    overdue: "Overdue project tasks",
    my_open: "Open tasks assigned to you",
    my_today: "Your tasks due today",
    my_overdue: "Your overdue tasks",
    change: "The list changed.",
    previous: "Previously",
    sample: "Showing the first 10.",
    scope: "Original tasks on this board without a confirmed completion.",
    criteria:
      "Only tasks created on this board without a confirmed completion.",
    mine: "Assigned to you",
    updated: "Updated",
    added: "New to the list",
    visible: "Now in the first 10",
    outside: "The change is outside the first 10.",
    watch:
      "Read-only. Reports the first check and changes to the list, titles, deadlines or your assignments.",
  },
  ru: {
    open: "Открытые задачи проекта",
    today: "Задачи проекта со сроком на сегодня",
    overdue: "Просроченные задачи проекта",
    my_open: "Открытые задачи, назначенные вам",
    my_today: "Ваши задачи со сроком на сегодня",
    my_overdue: "Ваши просроченные задачи",
    change: "Список изменился.",
    previous: "Раньше",
    sample: "Первые 10 задач.",
    scope:
      "Проверены задачи, созданные на этой доске, без отметки о выполнении.",
    criteria:
      "Только задачи, созданные на этой доске, без отметки о выполнении.",
    mine: "Назначена вам",
    updated: "Обновлена",
    added: "Добавлена в список",
    visible: "Теперь в первых 10",
    outside: "Изменения затронули задачи за пределами первой десятки.",
    watch:
      "Только чтение. Отчёт при первой проверке и при изменении списка, названий, сроков или ваших назначений.",
  },
  uz: {
    open: "Loyihadagi ochiq vazifalar",
    today: "Bugun muddati tugaydigan loyiha vazifalari",
    overdue: "Loyihadagi muddati o‘tgan vazifalar",
    my_open: "Sizga biriktirilgan ochiq vazifalar",
    my_today: "Bugun muddati tugaydigan vazifalaringiz",
    my_overdue: "Muddati o‘tgan vazifalaringiz",
    change: "Ro‘yxat o‘zgardi.",
    previous: "Avval",
    sample: "Birinchi 10 ta vazifa.",
    scope: "Shu doskada yaratilgan va bajarilgani tasdiqlanmagan vazifalar.",
    criteria:
      "Faqat shu doskada yaratilgan va bajarilgani tasdiqlanmagan vazifalar.",
    mine: "Sizga biriktirilgan",
    updated: "Yangilandi",
    added: "Ro‘yxatga qo‘shildi",
    visible: "Endi birinchi 10 talikda",
    outside: "O‘zgarish birinchi 10 talikdan tashqarida.",
    watch:
      "Faqat o‘qish. Dastlabki tekshiruv va ro‘yxat, nomlar, muddatlar yoki sizga biriktirilgan vazifalar o‘zgarganda hisobot.",
  },
};
// The displayed scope must come from the rule, even when the planner gave
// the schedule a different label. A watch never executes a free-form brief.
export const watchTitle = (filter: TaskFilter, language: Language) =>
  copy[language][filter];

export function watchDescription(filter: TaskFilter, language: Language) {
  return [
    watchTitle(filter, language),
    copy[language].criteria,
    copy[language].watch,
  ].join("\n");
}

// Use the original human board, never the execution status or a column's name.
// Deadline edits have their own revision, independent of TaskHumanState.
// Only the selected public fields and the owner's own assignment enter a digest.
export function taskCheckRows(
  e: Pick<ProjectEmployee, "workspaceId" | "projectId" | "ownerId">,
) {
  return Prisma.sql`
    SELECT 'task_check'::text AS type, t.id, t.title,
      concat_ws(' ',d.value->>'date',d.value->>'time',d.value->>'timeZone') AS body,
      coalesce(h."updatedAt",t."createdAt") AT TIME ZONE 'UTC' AS at, NULL::text AS parent, NULL::text AS role,
      d.value AS deadline, a."userId" IS NOT NULL AS mine,
      encode(sha256(convert_to(jsonb_build_array(t.id,t.title,d.value,a."userId" IS NOT NULL)::text,'UTF8')),'hex') AS revision
    FROM "Task" t LEFT JOIN "TaskHumanState" h ON h."taskId"=t.id
    JOIN "TaskBoardEntry" b ON b."taskId"=t.id
    JOIN "TaskBoard" p ON p.id=b."boardId"
    LEFT JOIN "TaskDeadline" d ON d."taskId"=t.id
    LEFT JOIN "TaskAssignee" a ON a."taskId"=t.id AND a."userId"=${e.ownerId}
    WHERE p."projectId"=${e.projectId} AND t."workspaceId"=${e.workspaceId}
      AND h."deletedAt" IS NULL AND h."archivedAt" IS NULL AND h.completed IS NOT TRUE`;
}

type Match = {
  id: string;
  title: string;
  deadline: unknown;
  revision: string;
  mine: boolean;
};
type Snapshot = { total: number; digest: string; matches: Match[] };

export async function checkTasks(
  tx: Tx,
  e: ProjectEmployee,
  filter: TaskFilter,
  language: Language,
  timezone: string,
  now: Date,
  previous?: { total: number; refs: { id: string; version: string }[] },
) {
  if (!e.capabilities.includes("search")) throw new ForbiddenException();
  const zone = new Intl.DateTimeFormat("en", {
    timeZone: timezone,
  }).resolvedOptions().timeZone;
  const today = Prisma.sql`(${now}::timestamptz AT TIME ZONE ${zone})::date`;
  const day = Prisma.sql`CASE WHEN deadline->>'kind'='TIMED'
    THEN ((deadline->>'instant')::timestamptz AT TIME ZONE ${zone})::date
    ELSE (deadline->>'date')::date END`;
  const due = filter.endsWith("today")
    ? Prisma.sql`AND ${day}=${today}`
    : filter.endsWith("overdue")
      ? Prisma.sql`AND CASE WHEN deadline->>'kind'='TIMED'
          THEN (deadline->>'instant')::timestamptz < ${now}::timestamptz
          ELSE (deadline->>'date')::date < ${today} END`
      : Prisma.empty;
  // One consistent read. Compare the complete set, including rows beyond the
  // ten displayed examples. The database returns no unrelated task bodies.
  const [snapshot] = await tx.$queryRaw<Snapshot[]>`
    WITH matches AS MATERIALIZED (
      SELECT id,title,mine,deadline,revision,${day} AS day FROM (${taskCheckRows(e)}) t
      WHERE true ${filter.startsWith("my_") ? Prisma.sql`AND mine` : Prisma.empty} ${due}
    ) SELECT count(*)::int AS total,
      encode(sha256(convert_to(coalesce(string_agg(revision,'' ORDER BY id),''),'UTF8')),'hex') AS digest,
      coalesce((SELECT jsonb_agg(example) FROM (
        SELECT id,title,mine,deadline,revision FROM matches
        ORDER BY day, (deadline->>'instant')::timestamptz, id LIMIT 10
      ) example),'[]'::jsonb) AS matches FROM matches`;
  if (!snapshot) throw new Error("Task check unavailable");
  const { total, digest, matches } = snapshot;
  const labels = copy[language];
  const count = new Intl.NumberFormat(language);
  const heading = labels[filter];
  const before = new Map(previous?.refs.map((ref) => [ref.id, ref.version]));
  const samePage =
    previous &&
    before.size === matches.length &&
    matches.every((m) => before.get(m.id) === m.revision);
  const dates = new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  const times = new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  });
  const lines = [
    ...(previous ? [samePage ? labels.outside : labels.change] : []),
    "**" +
      heading +
      " · " +
      count.format(total) +
      "**" +
      (previous && previous.total !== total
        ? " (" + labels.previous + " " + count.format(previous.total) + ")"
        : ""),
    ...matches.map((m) => {
      const title = Array.from(historyText(m.title).replace(/\s+/gu, " "))
        .slice(0, 140)
        .join("")
        .replace(/([\\*_~\x60[\]<>|])/gu, "\\$1");
      const d = storedTaskDeadline(m.deadline);
      const date = d?.instant
        ? times.format(new Date(d.instant)) + " (" + zone + ")"
        : d
          ? dates.format(new Date(d.date + "T00:00:00Z"))
          : null;
      const version = before.get(m.id);
      const change =
        previous && version !== m.revision
          ? version
            ? labels.updated
            : previous.total <= 10
              ? labels.added
              : labels.visible
          : null;
      return (
        "- " +
        [
          change ? "**" + change + "**" : null,
          title,
          date,
          m.mine && !filter.startsWith("my_") ? labels.mine : null,
        ]
          .filter(Boolean)
          .join(" · ")
      );
    }),
    ...(total > matches.length ? [labels.sample] : []),
    labels.scope + " " + times.format(now) + " (" + zone + ")",
  ];
  return {
    heading,
    digest,
    total,
    text: lines.join("\n"),
    refs: matches.map(({ id, revision }) => ({
      id,
      type: "task_check",
      version: revision,
    })),
  };
}
export type TaskReport = Awaited<ReturnType<typeof checkTasks>>;
