import { Prisma, type ProjectEmployee } from "@prisma/client";
import type { Language } from "./employee-chat";
import { proEnabled } from "./employee-pro-policy";
import { publishNotification } from "../notifications/publish-notification";

export const agentTitles = {
  "agent.completed": {
    en: "Your agent finished an assignment",
    uz: "Agentingiz topshiriqni bajardi",
    ru: "Агент выполнил поручение",
  },
  "agent.report": {
    en: "Your scheduled report is ready",
    uz: "Rejalashtirilgan hisobot tayyor",
    ru: "Отчёт по расписанию готов",
  },
  "agent.question": {
    en: "Your agent has a question",
    uz: "Agentingizda savol bor",
    ru: "У агента есть вопрос",
  },
  "agent.review": {
    en: "Your agent needs a decision",
    uz: "Agentingiz qaroringizni kutmoqda",
    ru: "Агент ждёт вашего решения",
  },
  "agent.blocked": {
    en: "Your agent needs help to continue",
    uz: "Davom etish uchun agentingizga yordam kerak",
    ru: "Агенту нужна помощь для продолжения работы",
  },
  "agent.reply_failed": {
    en: "Your agent couldn’t answer a message",
    uz: "Agentingiz xabarga javob bera olmadi",
    ru: "Агент не смог ответить на сообщение",
  },
  "agent.delayed": {
    en: "Your agent hit a problem and will retry",
    uz: "Agentingiz muammoga duch keldi va qayta urinadi",
    ru: "У агента возникла проблема. Он попробует снова",
  },
  "agent.verification": {
    en: "Your agent couldn’t confirm that a Session stopped",
    uz: "Agentingiz seans to‘xtaganini tasdiqlay olmadi",
    ru: "Агент не смог подтвердить остановку сеанса",
  },
  "agent.schedule_delayed": {
    en: "Your agent couldn’t start scheduled work and will retry",
    uz: "Agentingiz rejalashtirilgan ishni boshlay olmadi va qayta urinadi",
    ru: "Агент не смог запустить задание по расписанию и попробует снова",
  },
  "agent.session": {
    en: "An agent session needs your input",
    uz: "Agent sessiyasi javobingizni kutmoqda",
    ru: "В сеансе агента нужен ваш ответ",
  },
};

export function notifyAgentOwner(
  tx: Prisma.TransactionClient,
  agent: Pick<ProjectEmployee, "ownerId" | "workspaceId">,
  runId: string,
  eventType: Exclude<keyof typeof agentTitles, "agent.schedule_delayed">,
  source?: { workId: string; fence?: number } | { interactionId: string },
  messageId?: string,
) {
  return publishNotification(tx, {
    workspaceId: agent.workspaceId,
    userId: agent.ownerId,
    eventType,
    dedupeKey: source
      ? "interactionId" in source
        ? runId + ":" + source.interactionId
        : [runId, source.workId, source.fence].join(":")
      : runId,
    payload: { runId, ...source, ...(messageId ? { messageId } : {}) },
  });
}

export async function notifyScheduleDelay(
  tx: Prisma.TransactionClient,
  agent: Pick<
    ProjectEmployee,
    "ownerId" | "workspaceId" | "name" | "id" | "projectId"
  >,
  schedule: { id: string; nextAt: Date; language: string },
) {
  const occurrence = schedule.nextAt.toISOString();
  if (proEnabled(agent.projectId))
    return publishNotification(tx, {
      workspaceId: agent.workspaceId,
      userId: agent.ownerId,
      eventType: "agent.schedule_delayed",
      dedupeKey: schedule.id + ":" + occurrence,
      payload: { scheduleId: schedule.id, occurrence },
    });
  const language = schedule.language as Language;
  // Use UTC even if a bad schedule timezone caused the failure.
  const time =
    schedule.nextAt.toLocaleString(language, { timeZone: "UTC" }) + " UTC";
  const text = {
    en:
      "I couldn’t start the work scheduled for " +
      time +
      ". I’ll retry automatically. You can see the next attempt in Schedules.",
    uz:
      time +
      " uchun belgilangan ishni boshlay olmadim. Avtomatik qayta urinaman. Keyingi urinish vaqtini jadvallarda ko‘rishingiz mumkin.",
    ru:
      "Не удалось начать работу по расписанию на " +
      time +
      ". Повторю попытку автоматически. Время следующей попытки указано в расписании.",
  }[language];
  const requestKey =
    agent.id + ":attention:schedule:" + schedule.id + ":" + occurrence;
  const note = await tx.employeeMessage.upsert({
    where: { requestKey },
    update: {},
    create: {
      requestKey,
      authorName: agent.name,
      role: "employee",
      language,
      text,
      topic: {
        create: {
          employeeId: agent.id,
          title: agentTitles["agent.schedule_delayed"][language],
        },
      },
    },
  });
  return publishNotification(tx, {
    workspaceId: agent.workspaceId,
    userId: agent.ownerId,
    eventType: "agent.schedule_delayed",
    dedupeKey: schedule.id + ":" + occurrence,
    payload: { scheduleId: schedule.id, occurrence, messageId: note.id },
  });
}

// Resolve labels and destinations at read/send time. An alert never contains
// the brief, response, review contents, private files or linked source text.
// Match employeeAccess and additionally suppress inactive projects and stale
// decisions. No linked Session request is visible without sessions.manage.
export const agentProjection = Prisma.sql`
  SELECT e.name AS subject, p.name AS context, m.language,
         '/projects/' || p.id || '/employee?message=' || coalesce(note.id,r."messageId") AS path
  FROM "EmployeeRun" r
  JOIN "EmployeeMessage" m ON m.id=r."messageId" AND m."topicId"=r."topicId"
  LEFT JOIN "EmployeeMessage" note ON note.id=n.payload->>'messageId'
    AND note."topicId"=r."topicId" AND note."replyToId"=m.id AND note.role='employee'
  JOIN "EmployeeTopic" t ON t.id=r."topicId"
  JOIN "ProjectEmployee" e ON e.id=t."employeeId"
  JOIN "Project" p ON p.id=e."projectId" AND p."workspaceId"=e."workspaceId"
  JOIN "ProjectMember" pm ON pm."projectId"=p.id AND pm."userId"=e."ownerId"
  WHERE n."eventType" IN (${Prisma.join(Object.keys(agentTitles))})
    AND r.id=n.payload->>'runId' AND e."ownerId"=u.id AND p."workspaceId"=u."workspaceId"
    AND p.status='READY' AND p."archivedAt" IS NULL
    AND ARRAY['projects.read','employees.manage-own'] <@ grants.keys
    AND CASE
      WHEN n."eventType" IN ('agent.completed','agent.report') THEN r.status='completed'
      WHEN n."eventType"='agent.verification' THEN r.status='needs_verification'
      WHEN r."policyRevision"<>e.revision OR e.paused OR r.status IN
        ('completed','cancelled','superseded','stopping','needs_verification') THEN false
      WHEN n."eventType"='agent.blocked' AND NOT (n.payload ? 'workId') THEN r.status='blocked'
      WHEN n."eventType" IN ('agent.blocked','agent.reply_failed') THEN EXISTS (
        SELECT 1 FROM "EmployeeWork" w WHERE w."runId"=r.id AND w.state IN ('blocked','denied')
          AND w.id=n.payload->>'workId' AND w.fence::text=n.payload->>'fence'
      )
      WHEN n."eventType"='agent.delayed' THEN EXISTS (
        SELECT 1 FROM "EmployeeWork" w WHERE w."runId"=r.id AND w.id=n.payload->>'workId'
          AND w.state IN ('queued','leased') AND w.result IS NOT NULL
          AND w.result NOT IN ('VERIFY_SESSION_CHECKPOINT','SAVING_SESSION_OUTPUT')
      )
      WHEN n."eventType"='agent.session' THEN
        ARRAY['sessions.manage','sessions.read','sessions.create'] <@ grants.keys
        AND 'session'=ANY(e.capabilities) AND EXISTS (
        SELECT 1 FROM "EmployeeInteraction" i JOIN "EmployeeWork" w ON w.id=i."workId"
        JOIN "ProboxAiSession" s ON s.id=i."sessionId" AND s.id=w."artifactId"
        JOIN "Task" task ON task.id=s."taskId" AND task."managerId"=u.id
        WHERE i.id=n.payload->>'interactionId' AND w."runId"=r.id
          AND s."creatorId"=u.id AND s."selectedProjectId"=p.id AND s.status='RUNNING'
          AND w.kind='session' AND w.state IN ('queued','leased')
          AND (s."managedWorkspaceId" IS NULL OR ARRAY['projects.files.read','projects.files.write'] <@ grants.keys)
          AND i.state='pending' AND i."expiresAt">now() AND i.revision=r.revision
      )
      ELSE EXISTS (
        SELECT 1 FROM "EmployeeWork" w WHERE w."runId"=r.id AND w.state='review'
          AND w.id=n.payload->>'workId' AND w.fence::text=n.payload->>'fence'
      )
    END
  UNION ALL
  SELECT e.name AS subject, p.name AS context, s.language,
         '/projects/' || p.id || '/employee' || coalesce('?message=' || m.id,'') AS path
  FROM "EmployeeSchedule" s
  JOIN "ProjectEmployee" e ON e.id=s."employeeId"
  LEFT JOIN "EmployeeMessage" m ON m.id=n.payload->>'messageId' AND m.role='employee'
  LEFT JOIN "EmployeeTopic" t ON t.id=m."topicId" AND t."employeeId"=e.id
  JOIN "Project" p ON p.id=e."projectId" AND p."workspaceId"=e."workspaceId"
  JOIN "ProjectMember" pm ON pm."projectId"=p.id AND pm."userId"=e."ownerId"
  WHERE n."eventType"='agent.schedule_delayed' AND (NOT (n.payload ? 'messageId') OR t.id IS NOT NULL) AND s.id=n.payload->>'scheduleId'
    AND s.enabled AND s."failureCount">0 AND s."retryAt" IS NOT NULL AND NOT e.paused
    AND to_char(s."nextAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=n.payload->>'occurrence'
    AND e."ownerId"=u.id AND p."workspaceId"=u."workspaceId"
    AND p.status='READY' AND p."archivedAt" IS NULL
    AND ARRAY['projects.read','employees.manage-own'] <@ grants.keys
`;
