import { Prisma, type ProjectEmployee } from "@prisma/client";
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
  eventType: keyof typeof agentTitles,
  source?: { workId: string; fence: number } | { interactionId: string },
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
    payload: { runId, ...source },
  });
}

// Resolve labels and destinations at read/send time. An alert never contains
// the brief, response, review contents, private files or linked source text.
// Match employeeAccess and additionally suppress inactive projects and stale
// decisions. No linked Session request is visible without sessions.manage.
export const agentProjection = Prisma.sql`
  SELECT e.name AS subject, p.name AS context, m.language,
         '/projects/' || p.id || '/employee?message=' || r."messageId" AS path
  FROM "EmployeeRun" r
  JOIN "EmployeeMessage" m ON m.id=r."messageId" AND m."topicId"=r."topicId"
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
      WHEN r."policyRevision"<>e.revision OR e.paused OR r.status IN
        ('completed','cancelled','superseded','stopping','needs_verification') THEN false
      WHEN n."eventType"='agent.blocked' THEN r.status='blocked'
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
`;
