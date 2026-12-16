import { Prisma } from "@prisma/client";
import type { AuthenticatedUser } from "../auth/auth.types";
import type { PrismaService } from "../prisma/prisma.service";
import type {
  SessionDocumentMentionDto,
  SessionPersonMentionDto,
  SessionTaskMentionDto,
  SessionThreadMentionDto,
} from "./session-mentions.dto";

export function escapeMentionQuery(search: string) {
  return search.replace(/[\\%_]/g, "\\$&");
}

export function findMentionPeople(
  db: PrismaService,
  projectId: string,
  creatorId: string,
  workspaceId: string,
  query: string,
  take: number,
) {
  const name = Prisma.sql`coalesce(nullif(concat_ws(' ', nullif(u."firstName", ''), nullif(u."lastName", '')), ''), u."fullName")`;
  const pattern = `%${escapeMentionQuery(query)}%`;
  return db.$queryRaw<SessionPersonMentionDto[]>`
    SELECT u.id, ${name} AS name, u.username
    FROM (
      SELECT "userId" AS id FROM "ProjectMember" WHERE "projectId" = ${projectId}
      UNION SELECT ${creatorId}
    ) roster JOIN "User" u ON u.id = roster.id
    WHERE u."workspaceId" = ${workspaceId} AND u.status = 'OPEN'
      ${query ? Prisma.sql`AND (${name} ILIKE ${pattern} OR u.username ILIKE ${pattern})` : Prisma.empty}
    ORDER BY lower(${name}), u.id
    LIMIT ${take}
  `;
}

export function findMentionDocuments(
  db: PrismaService,
  projectId: string,
  actorId: string,
  query: string,
  take: number,
) {
  const pattern = `%${escapeMentionQuery(query)}%`;
  // Project only current titles from the published tree and this author's draft
  // space. The canonical document reader owns full publication validation.
  return db.$queryRaw<SessionDocumentMentionDto[]>`
    SELECT id, title, source FROM (
      SELECT d.id, v.comparison #>> '{after,article,title}' AS title, 'published' AS source
      FROM "ArticlePublicationSpace" s
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(s.forest -> 'readingOrder') = 'array'
             THEN s.forest -> 'readingOrder' ELSE '[]'::jsonb END
      ) published(id)
      JOIN "ArticleDocument" d ON d.id = published.id AND d."projectId" = s."projectId"
      JOIN "ArticlePublishedVersion" v ON v.id = d."headVersionId" AND v."documentId" = d.id
      WHERE s."projectId" = ${projectId} AND s.forest ->> 'format' = '1'
        AND v.number > 0 AND v.comparison #>> '{after,article,id}' = d.id
        AND (
          (v."resolutionReviewId" IS NULL AND EXISTS (
            SELECT 1 FROM "ArticleReview" r WHERE r.id = v."reviewId"
              AND r."projectId" = d."projectId" AND r.state = 'APPROVED'
              AND r.snapshot ->> 'title' = v.comparison #>> '{after,article,title}'
          )) OR (v."reviewId" IS NULL AND EXISTS (
            SELECT 1 FROM "ArticleResolutionReview" r WHERE r.id = v."resolutionReviewId"
              AND r."projectId" = d."projectId" AND r."documentId" = d.id AND r.phase = 'APPROVED'
          ))
        )
      UNION ALL
      SELECT a.value ->> 'id', a.value ->> 'title', 'draft'
      FROM "ArticleDraftSpace" s
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.forest -> 'articles') = 'array'
             THEN s.forest -> 'articles' ELSE '[]'::jsonb END
      ) a(value)
      WHERE s."projectId" = ${projectId} AND s."ownerId" = ${actorId}
        AND s.forest ->> 'format' = '1'
    ) documents
    WHERE id IS NOT NULL AND char_length(title) BETWEEN 1 AND 200
      ${query ? Prisma.sql`AND title ILIKE ${pattern}` : Prisma.empty}
    ORDER BY lower(title), id, source
    LIMIT ${take}
  `;
}

export function findMentionTasks(
  db: PrismaService,
  boardId: string,
  workspaceId: string,
  query: string,
  take: number,
) {
  const id = Prisma.sql`t.id`;
  return db.$queryRaw<SessionTaskMentionDto[]>`
    SELECT t.id, t.title
    FROM (
      SELECT "taskId" FROM "TaskBoardEntry" WHERE "boardId" = ${boardId}
      UNION SELECT "taskId" FROM "TaskSharedBoardEntry" WHERE "boardId" = ${boardId}
    ) visible
    JOIN "Task" t ON t.id = visible."taskId"
    JOIN "TaskBoardEntry" original ON original."taskId" = t.id
    LEFT JOIN "TaskHumanState" h ON h."taskId" = t.id
    WHERE t."workspaceId" = ${workspaceId} AND h."deletedAt" IS NULL
      ${matchTitleOrKey(query, id, shortKey(id, "TASK-"))}
    ORDER BY t."createdAt" DESC, t.id DESC
    LIMIT ${take}
  `;
}

export function findMentionThreads(
  db: PrismaService,
  boardId: string,
  actor: AuthenticatedUser,
  query: string,
  take: number,
) {
  const id = Prisma.sql`s.id`;
  return db.$queryRaw<SessionThreadMentionDto[]>`
    SELECT s.id, t.title, s."taskId"
    FROM "TaskBoardEntry" e
    JOIN "Task" t ON t.id = e."taskId"
    JOIN "ProboxAiSession" s ON s."taskId" = t.id
    WHERE e."boardId" = ${boardId} AND t."managerId" = ${actor.id}
      AND t."workspaceId" = ${actor.workspaceId} AND s."workspaceId" = ${actor.workspaceId}
      ${matchTitleOrKey(query, id, shortKey(id, "#S-"))}
    ORDER BY s."createdAt" DESC, s.id DESC
    LIMIT ${take}
  `;
}

function matchTitleOrKey(query: string, id: Prisma.Sql, key: Prisma.Sql) {
  if (!query) return Prisma.empty;
  const pattern = `%${escapeMentionQuery(query)}%`;
  return Prisma.sql`AND (t.title ILIKE ${pattern} OR ${id} ILIKE ${pattern} OR ${key} ILIKE ${pattern})`;
}

// Match the short keys already displayed by the session and task views.
export function shortKey(id: Prisma.Sql, prefix: "TASK-" | "#S-") {
  const digits = Prisma.sql`right(regexp_replace(${id}, '[^0-9]', '', 'g'), 3)`;
  const nonzero = Prisma.sql`nullif(ltrim(${digits}, '0'), '')`;
  const fallback = Prisma.sql`upper(left(${id}, 4))`;
  if (prefix === "TASK-")
    return Prisma.sql`${prefix} || coalesce(${nonzero}, ${fallback})`;
  return Prisma.sql`${prefix} || coalesce(substring(lower(${id}) from 's-([0-9]{2,5})$'), CASE WHEN ${nonzero} IS NOT NULL THEN ${digits} ELSE ${fallback} END)`;
}
