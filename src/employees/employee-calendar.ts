import { BadRequestException, ConflictException } from "@nestjs/common";
import { isISO8601 } from "class-validator";
import type { EmployeeSchedule, ProjectEmployee } from "@prisma/client";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import { deliveryScope, type DeliveryScope } from "./employee-channels";
import { createHash } from "node:crypto";
import {
  taskFilter,
  type TaskFilter,
  watchDescription,
  watchTitle,
} from "./employee-task-check";

export type ScheduleRule = {
  brief: string;
  timezone: string;
  language?: Language;
  watch?: TaskFilter;
  nextAt?: string;
  intervalMinutes?: number;
  weekdays?: number[];
  localTime?: string;
  until?: string;
  remaining?: number;
};
const invalid = () =>
  new BadRequestException(
    "Use an absolute instant or a local time and ISO weekdays in a valid timezone.",
  );
function instant(s: string) {
  if (
    typeof s !== "string" ||
    !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(s) ||
    !isISO8601(s, { strict: true, strictSeparator: true }) ||
    !Number.isFinite(Date.parse(s))
  )
    throw invalid();
  return new Date(s).toISOString();
}
// A one-time barrier in the current assignment, never a recurring job.
export function waitTarget(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !("until" in input) ||
    typeof input.until !== "string"
  )
    throw invalid();
  return { until: instant(input.until) };
}
function calendar(timeZone: string) {
  if (
    typeof timeZone !== "string" ||
    !timeZone ||
    timeZone.length > 80 ||
    /^[+-]/.test(timeZone)
  )
    throw invalid();
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw invalid();
  }
}
const positive = (n: number) =>
  Number.isSafeInteger(n) && n >= 1 && n <= 2147483647;
export function scheduleRule(input: unknown): ScheduleRule {
  const r = input as ScheduleRule;
  if (
    !r ||
    typeof r !== "object" ||
    Array.isArray(r) ||
    Object.keys(r).some(
      (k) =>
        ![
          "brief",
          "timezone",
          "language",
          "watch",
          "nextAt",
          "intervalMinutes",
          "localTime",
          "weekdays",
          "until",
          "remaining",
        ].includes(k),
    ) ||
    typeof r.brief !== "string" ||
    !r.brief.trim() ||
    r.brief.length > 8000 ||
    r.brief.includes("\0") ||
    historyText(r.brief) !== r.brief ||
    (r.intervalMinutes !== undefined && !positive(r.intervalMinutes)) ||
    (r.remaining !== undefined &&
      (!positive(r.remaining) || r.remaining > 10000))
  )
    throw invalid();
  calendar(r.timezone);
  const rule: ScheduleRule = { brief: r.brief.trim(), timezone: r.timezone };
  if (r.language !== undefined) {
    if (!["en", "uz", "ru"].includes(r.language)) throw invalid();
    rule.language = r.language;
  }
  if (r.watch !== undefined) rule.watch = taskFilter(r.watch);
  if (r.localTime !== undefined || r.weekdays !== undefined) {
    if (
      typeof r.localTime !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.localTime) ||
      !Array.isArray(r.weekdays) ||
      !r.weekdays.length ||
      r.weekdays.length > 7 ||
      !r.weekdays.every((d) => positive(d) && d <= 7) ||
      new Set(r.weekdays).size !== r.weekdays.length ||
      r.intervalMinutes !== undefined ||
      r.nextAt !== undefined
    )
      throw invalid();
    rule.weekdays = [...r.weekdays].sort((a, b) => a - b);
    rule.localTime = r.localTime;
  } else {
    if (!r.nextAt) throw invalid();
    rule.nextAt = instant(r.nextAt);
    if (r.intervalMinutes !== undefined)
      rule.intervalMinutes = r.intervalMinutes;
    else if ((r.remaining ?? 1) > 1) throw invalid();
  }
  if (r.until !== undefined) rule.until = instant(r.until);
  if (r.remaining !== undefined) rule.remaining = r.remaining;
  return rule;
}

// Project a wall-clock time through both offsets around the local date.
// Missing minutes in a spring gap are skipped. A repeated minute in autumn
// contributes only its first instant, even after a restart inside the fold.
export function nextLocalTime(
  zone: string,
  weekdays: number[],
  time: string,
  after: Date,
) {
  const fmt = calendar(zone);
  const wall = (instant: number) => {
    const p = Object.fromEntries(
      fmt
        .formatToParts(instant)
        .map(({ type, value }) => [type, Number(value)]),
    );
    return Date.UTC(
      p.year!,
      p.month! - 1,
      p.day!,
      p.hour!,
      p.minute!,
      p.second!,
    );
  };
  const day = 86400000;
  const first = Math.floor(wall(after.getTime()) / day) * day;
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  for (let i = 0; i <= 15; i++) {
    const candidate = first + i * day + minutes * 60000;
    if (!weekdays.includes(new Date(candidate).getUTCDay() || 7)) continue;
    const offsets = new Set(
      [-day, 0, day].map((d) => wall(candidate + d) - candidate - d),
    );
    const matches = [...offsets]
      .map((offset) => candidate - offset)
      .filter((t) => wall(t) === candidate);
    const firstMatch = Math.min(...matches);
    if (Number.isFinite(firstMatch) && firstMatch > after.getTime())
      return new Date(firstMatch);
  }
  throw invalid();
}
export function firstOccurrence(rule: ScheduleRule, now: Date) {
  const next = rule.nextAt
    ? new Date(rule.nextAt)
    : nextLocalTime(rule.timezone, rule.weekdays!, rule.localTime!, now);
  if (next <= now || (rule.until && next > new Date(rule.until)))
    throw new ConflictException("Schedule has no future occurrence");
  return next;
}
export function nextOccurrence(
  s: Pick<
    EmployeeSchedule,
    | "nextAt"
    | "localTime"
    | "weekdays"
    | "timezone"
    | "remaining"
    | "until"
    | "intervalMinutes"
  >,
  now: Date,
) {
  if (s.remaining !== null && s.remaining <= 1) return null;
  const period = (s.intervalMinutes ?? 0) * 60000;
  const next = s.localTime
    ? nextLocalTime(s.timezone, s.weekdays, s.localTime, now)
    : period
      ? new Date(
          s.nextAt.getTime() +
            (1 + Math.floor((now.getTime() - s.nextAt.getTime()) / period)) *
              period,
        )
      : null;
  return next && (!s.until || next <= s.until) ? next : null;
}
export function scheduleHash(r: ScheduleRule) {
  // The first four entries preserve pre-calendar idempotency hashes.
  return createHash("sha256")
    .update(
      JSON.stringify([
        r.brief,
        r.nextAt ?? null,
        r.intervalMinutes ?? null,
        r.timezone,
        ...(r.localTime || r.until || r.remaining
          ? [
              r.weekdays ?? null,
              r.localTime ?? null,
              r.until ?? null,
              r.remaining ?? null,
            ]
          : []),
        ...(r.watch || r.language
          ? [{ watch: r.watch ?? null, language: r.language ?? null }]
          : []),
      ]),
    )
    .digest("hex");
}
export async function saveSchedule(
  tx: Tx,
  e: ProjectEmployee,
  id: string,
  r: ScheduleRule,
  expectedFirst?: string,
  parent?: DeliveryScope,
) {
  const inputHash = scheduleHash(r);
  const previous = await tx.employeeSchedule.findUnique({ where: { id } });
  if (previous) {
    if (previous.employeeId !== e.id || previous.inputHash !== inputHash)
      throw new ConflictException("Schedule key has different input");
    return { id };
  }
  if (e.paused) throw new ConflictException("Project agent is paused");
  if (r.watch && !e.capabilities.includes("search"))
    throw new ConflictException("CAPABILITY_NOT_DELEGATED");
  const nextAt = firstOccurrence(r, new Date());
  if (expectedFirst && expectedFirst !== nextAt.toISOString())
    throw new ConflictException(
      "The proposed first occurrence has passed. Request a new schedule.",
    );
  await tx.employeeSchedule.create({
    data: {
      ...r,
      ...(await deliveryScope(tx, e, r.brief, parent ? [parent] : [])),
      brief: r.watch ? watchTitle(r.watch, r.language ?? "en") : r.brief,
      employeeId: e.id,
      id,
      inputHash,
      nextAt,
      until: r.until ? new Date(r.until) : null,
    },
  });
  return { id };
}
type Language = "en" | "uz" | "ru";
const labels = {
  en: {
    once: "Once",
    checked: "Last checked",
    quiet: "Unchanged checks",
    matches: "Matching tasks",
    retry: "Start delayed. Retry scheduled for",
    minutes: "Every {n} minutes",
    first: "First run",
    remaining: "Runs left",
    until: "Through",
    list: "Scheduled work",
    empty: "No active schedules.",
    paused: "Paused",
    daily: "Every day",
    weekdays: "Weekdays",
    days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  },
  uz: {
    once: "Bir marta",
    checked: "Oxirgi tekshiruv",
    quiet: "O‘zgarishsiz tekshiruvlar",
    matches: "Mos vazifalar",
    retry: "Ish kechikdi. Qayta urinish vaqti",
    minutes: "Har {n} daqiqada",
    first: "Birinchi ishga tushirish",
    remaining: "Qolgan takrorlar",
    until: "Oxirgi sana",
    list: "Rejalashtirilgan ishlar",
    empty: "Faol jadval yo‘q.",
    paused: "Pauzada",
    daily: "Har kuni",
    weekdays: "Ish kunlari",
    days: ["Du", "Se", "Cho", "Pa", "Ju", "Sha", "Ya"],
  },
  ru: {
    once: "Один раз",
    checked: "Последняя проверка",
    quiet: "Проверок без изменений",
    matches: "Подходящих задач",
    retry: "Запуск отложен. Следующая попытка",
    minutes: "Каждые {n} мин.",
    first: "Первый запуск",
    remaining: "Осталось запусков",
    until: "До",
    list: "Запланированные задания",
    empty: "Нет активных расписаний.",
    paused: "Приостановлено",
    daily: "Каждый день",
    weekdays: "По будням",
    days: ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"],
  },
};
function localDate(date: Date, zone: string, language: Language) {
  return new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, {
    timeZone: zone,
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: "h23",
  }).format(date);
}
export function scheduleConfirmation(rule: ScheduleRule, first: string) {
  const language = rule.language ?? "en";
  return (
    {
      en: rule.watch
        ? "I’ll send the first task report on"
        : "I’ve scheduled the first run for",
      uz: rule.watch
        ? "Birinchi hisobotni yuborish vaqtini belgiladim"
        : "Birinchi ishga tushirish vaqtini belgiladim",
      ru: rule.watch
        ? "Первый отчёт по задачам пришлю"
        : "Первый запуск запланирован на",
    }[language] +
    (language === "uz" ? " · " : " ") +
    localDate(new Date(first), rule.timezone, language) +
    " (" +
    rule.timezone +
    ")."
  );
}
export function scheduleDescription(
  r: ScheduleRule,
  first: string,
  language: Language = "en",
) {
  const copy = labels[language];
  const when =
    r.localTime && r.weekdays
      ? (r.weekdays.length === 7
          ? copy.daily
          : r.weekdays.join() === "1,2,3,4,5"
            ? copy.weekdays
            : r.weekdays.map((d) => copy.days[d - 1]).join(", ")) +
        " · " +
        r.localTime
      : r.intervalMinutes
        ? copy.minutes.replace("{n}", String(r.intervalMinutes))
        : copy.once;
  return [
    r.watch ? watchDescription(r.watch, language) : r.brief,
    when + " (" + r.timezone + ")",
    copy.first + " · " + localDate(new Date(first), r.timezone, language),
    ...(r.remaining ? [copy.remaining + " · " + r.remaining] : []),
    ...(r.until
      ? [
          copy.until +
            " · " +
            localDate(new Date(r.until), r.timezone, language),
        ]
      : []),
  ].join("\n");
}
export async function scheduleList(
  tx: Tx,
  e: ProjectEmployee,
  language: Language,
) {
  const list = await tx.employeeSchedule.findMany({
    where: { employeeId: e.id, enabled: true },
    orderBy: [{ nextAt: "asc" }, { id: "asc" }],
    take: 11,
    select: {
      brief: true,
      nextAt: true,
      timezone: true,
      checkedAt: true,
      matchCount: true,
      quietChecks: true,
      retryAt: true,
    },
  });
  const copy = labels[language];
  if (!list.length) return copy.empty;
  return [
    copy.list + (e.paused ? " · " + copy.paused : ""),
    ...list.slice(0, 10).map((s) => {
      const stamp = (at: Date) => {
        try {
          return localDate(at, s.timezone, language) + " (" + s.timezone + ")";
        } catch {
          return at.toISOString();
        }
      };
      const title = historyText(s.brief)
        .replace(/\s+/gu, " ")
        .slice(0, 180)
        .replace(/([\\*_~\x60[\]<>])/gu, "\\$1");
      return [
        "• " + stamp(s.nextAt) + " · " + title,
        s.checkedAt ? copy.checked + " · " + stamp(s.checkedAt) : null,
        s.matchCount != null
          ? copy.matches + " · " + s.matchCount.toLocaleString(language)
          : null,
        s.quietChecks
          ? copy.quiet + " · " + s.quietChecks.toLocaleString(language)
          : null,
        !e.paused && s.retryAt ? copy.retry + " · " + stamp(s.retryAt) : null,
      ]
        .filter(Boolean)
        .join("  \n");
    }),
    ...(list.length > 10 ? ["…"] : []),
  ].join("\n");
}
