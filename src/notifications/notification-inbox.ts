import { Prisma } from "@prisma/client";
import { appOnly } from "../employees/employee-channel-contract";
import {
  agentProjection,
  agentTitles,
} from "../employees/employee-notifications";

// Source adapters supply a projection and localized copy. Unknown types fail
// closed. Adding a producer does not change routing, receipts or the web feed.
const titles = { ...agentTitles };
const projections = [agentProjection];
type Scope = { id: string; workspaceId: string };
type Locale = "en" | "uz" | "ru";
export const notificationLimit = 50;
export type NotificationRecord = {
  id: string;
  eventType: keyof typeof titles;
  readAt: Date | null;
  createdAt: Date;
  pending: boolean;
  subject: string;
  context: string;
  path: string;
};

export function notificationTitle(
  row: Pick<NotificationRecord, "eventType">,
  locale: string,
) {
  const language: Locale = locale === "uz" || locale === "ru" ? locale : "en";
  return titles[row.eventType][language];
}

// One snapshot for identity, current grants, source visibility and labels.
// Each lateral projection returns at most one row for a supported event.
const visible = Prisma.sql`
  FROM "NotificationDelivery" n
  JOIN "User" u ON u.id=n."userId" AND u."workspaceId"=n."workspaceId" AND u.status='OPEN'
  CROSS JOIN LATERAL (
    SELECT ARRAY(
      SELECT DISTINCT rp."permissionKey"::text FROM "UserRoleAssignment" a
      JOIN "Role" role ON role.id=a."roleId" AND role."workspaceId"=a."workspaceId"
      JOIN "RolePermission" rp ON rp."roleId"=role.id
      WHERE a."userId"=u.id AND a."workspaceId"=u."workspaceId"
    ) AS keys
  ) grants
  CROSS JOIN LATERAL (${Prisma.join(projections, " UNION ALL ")}) source
`;
const scoped = (actor: Scope) => Prisma.sql`
  n."userId"=${actor.id} AND n."workspaceId"=${actor.workspaceId}
`;

export async function notificationInbox(
  db: Prisma.TransactionClient,
  actor: Scope,
  locale: string,
) {
  const rows = await db.$queryRaw<NotificationRecord[]>`
    SELECT n.id, n."eventType", n."createdAt", n."readAt", source.subject, source.context, source.path,
           (n.status='PENDING' AND n.channel IS NULL AND n."readAt" IS NULL) AS pending
    ${visible} WHERE ${scoped(actor)}
    ORDER BY n."createdAt" DESC,n.id DESC LIMIT ${notificationLimit}`;
  return {
    userId: actor.id,
    workspaceId: actor.workspaceId,
    items: rows.map((row) => ({
      ...row,
      title: notificationTitle(row, locale),
    })),
  };
}

export async function confirmNotifications(
  db: Prisma.TransactionClient,
  actor: Scope,
  ids: string[],
  read: boolean,
) {
  // Claim web delivery only while Telegram hasn't claimed the row. A click
  // during or after a Telegram send is still a valid read receipt.
  await db.$executeRaw`
    UPDATE "NotificationDelivery" d SET
      "readAt"=CASE WHEN ${read} THEN coalesce(d."readAt",now()) ELSE d."readAt" END,
      channel=CASE WHEN d.status='PENDING' AND d.channel IS NULL THEN 'web' ELSE d.channel END,
      status=CASE WHEN d.status='PENDING' AND d.channel IS NULL THEN 'SENT' ELSE d.status END,
      "sentAt"=CASE WHEN d.status='PENDING' AND d.channel IS NULL THEN now() ELSE d."sentAt" END,
      "dueAt"=CASE WHEN d.channel IS NULL THEN NULL ELSE d."dueAt" END
    WHERE d.id IN (SELECT n.id ${visible} WHERE ${scoped(actor)} AND n.id IN (${Prisma.join(ids)}))
      AND d."readAt" IS NULL AND (${read} OR (d.status='PENDING' AND d.channel IS NULL))`;
}

export async function telegramNotification(
  db: Prisma.TransactionClient,
  id: string,
) {
  const [row] = await db.$queryRaw<
    (Pick<NotificationRecord, "eventType" | "path"> & {
      language: string;
      mandate: string;
      webOnly: boolean;
      chatId: bigint | null;
    })[]
  >`
    SELECT n."eventType",source.language,source.path,source.mandate,
      (source."inboxOnly" OR (source."deliveryBindingId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "TelegramAgentChannel" c WHERE c.id=source."deliveryBindingId"
          AND c."employeeId"=source.agent AND c."disabledAt" IS NULL
          AND c."chatId"=u."telegramChatId" AND c."verifiedAt"=u."verifiedAt"
      ))) AS "webOnly",
      CASE WHEN u."verifiedAt" IS NOT NULL AND u."telegramChatId"=u."telegramUserId"
        AND u."telegramChatId">0 THEN u."telegramChatId" END AS "chatId"
    ${visible} WHERE n.id=${id} AND n."readAt" IS NULL AND n.status='PENDING' AND n.channel='telegram'
      AND NOT EXISTS (
        SELECT 1 FROM "TelegramAgentDelivery" d JOIN "TelegramAgentChannel" c ON c.id=d."channelId"
        WHERE d."runId"=n.payload->>'runId' AND d.status='sent' AND c."chatId"=u."telegramChatId"
          AND c."verifiedAt"=u."verifiedAt" AND (
            (n."eventType" IN ('agent.report','agent.completed') AND d.kind='result') OR
            (n."eventType" IN ('agent.review','agent.question') AND d.kind='work'
              AND d."targetId"=n.payload->>'workId' AND d.version::text=n.payload->>'fence') OR
            (n."eventType"='agent.session' AND d.kind='interaction' AND d."targetId"=n.payload->>'interactionId')
          )
      )`;
  if (!row) return;
  // The dispatcher needs a routing decision only. Keep the mandate out of
  // the public feed and the Telegram transport, including last-mile checks.
  const { mandate, webOnly, ...alert } = row;
  return { ...alert, webOnly: webOnly || appOnly(mandate) };
}
