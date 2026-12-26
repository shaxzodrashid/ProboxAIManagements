import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma, ProboxAiSession } from "@prisma/client";
import { createHash } from "node:crypto";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { SessionListQueryDto } from "./session-list.dto";

type Summary = Pick<
  ProboxAiSession,
  "id" | "taskId" | "status" | "stopConfirmation" | "createdAt" | "updatedAt"
>;
const knownStops = new Set([
  "NOT_OBSERVED",
  "NOT_STARTED",
  "STOP_UNCONFIRMED",
  "LOCAL_EXIT_OBSERVED",
]);
type Cursor = {
  version: 1;
  scope: string;
  asOf: string;
  after: { createdAt: string; id: string };
};
const dateValid = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length === 24 &&
  !value.startsWith("0000") &&
  Number.isFinite(new Date(value).getTime()) &&
  new Date(value).toISOString() === value;

export async function listSessions(
  prisma: PrismaService,
  actor: AuthenticatedUser,
  query: SessionListQueryDto,
) {
  const projectId = query.projectId?.toLowerCase();
  // Retain existing unfiltered cursor identities; bind project-filtered cursors
  // to their explicit task-board scope without treating the hash as authority.
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        actor.id,
        actor.workspaceId,
        query.taskId ?? null,
        [...(query.statuses ?? [])].sort(),
        ...(projectId ? [["task-board-project", projectId]] : []),
      ]),
    )
    .digest("hex");
  let cursor: Cursor | undefined;
  if (query.cursor !== undefined) {
    try {
      if (query.cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(query.cursor))
        throw new Error();
      const decoded = JSON.parse(
        Buffer.from(query.cursor, "base64url").toString("utf8"),
      );
      if (
        !decoded ||
        decoded.version !== 1 ||
        decoded.scope !== scope ||
        !dateValid(decoded.asOf) ||
        !decoded.after ||
        !dateValid(decoded.after.createdAt) ||
        typeof decoded.after.id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(decoded.after.id) ||
        new Date(decoded.after.createdAt) > new Date(decoded.asOf) ||
        Object.keys(decoded).sort().join() !== "after,asOf,scope,version" ||
        Object.keys(decoded.after).sort().join() !== "createdAt,id"
      )
        throw new Error();
      cursor = decoded;
    } catch {
      throw new BadRequestException("Invalid session list cursor");
    }
  }
  const limit = query.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new BadRequestException("Invalid session list page size");
  try {
    return await prisma.$transaction(
      async (tx) => {
        const { id, workspaceId } = actor;
        // Read grants and the cutoff in one snapshot, without loading every role.
        const [access] = await tx.$queryRaw<{ now: Date; grants: string[] }[]>`
          SELECT CURRENT_TIMESTAMP AS now, array_agg(DISTINCT p."permissionKey") AS grants
          FROM "User" u
          JOIN "UserRoleAssignment" a ON a."userId" = u.id AND a."workspaceId" = u."workspaceId"
          JOIN "RolePermission" p ON p."roleId" = a."roleId"
          WHERE u.id = ${id} AND u."workspaceId" = ${workspaceId} AND u.status = 'OPEN'
            AND p."permissionKey" IN ('sessions.read','projects.files.read','projects.files.write','projects.manage-all')
          GROUP BY u.id`;
        if (!access?.grants.includes("sessions.read"))
          throw new ForbiddenException(
            "Session list access is no longer available",
          );
        const { now, grants } = access;
        const asOf = cursor?.asOf ?? now.toISOString();
        if (new Date(asOf) > now)
          throw new BadRequestException("Invalid session list cursor");

        // Managed history still needs the original creator and a live library
        // project. A broad project grant never substitutes for task assignment.
        const managed =
          grants.includes("projects.files.read") &&
          grants.includes("projects.files.write")
            ? Prisma.sql`OR (s."creatorId" = ${id} AND EXISTS (
              SELECT 1 FROM "LibraryBinding" b
              JOIN "LibraryEntry" j ON (j."projectId",j.id) = (b."projectId",b."jobId")
              JOIN "Project" p ON p.id = j."projectId"
              JOIN "Department" d ON d.id = p."departmentId"
              WHERE b."sessionId" = s.id AND p."workspaceId" = ${workspaceId}
                AND p.status = 'READY' AND p."archivedAt" IS NULL AND d.status = 'ACTIVE'
                AND (${grants.includes("projects.manage-all")} OR EXISTS (
                  SELECT 1 FROM "ProjectMember" m WHERE m."projectId" = p.id AND m."userId" = ${id}
                ))
            ))`
            : Prisma.empty;
        const board = projectId
          ? Prisma.sql`
          JOIN "TaskBoardEntry" e ON e."taskId" = t.id
          JOIN "TaskBoard" b ON b.id = e."boardId" AND b."projectId" = ${projectId}
          JOIN "Project" p ON p.id = b."projectId" AND p."workspaceId" = ${workspaceId}
          JOIN "ProjectMember" m ON m."projectId" = p.id AND m."userId" = ${id}`
          : Prisma.empty;
        // A tuple bound lets PostgreSQL seek directly to an older page, even
        // when many sessions share a timestamp. Match Prisma’s UTC timestamp
        // columns explicitly, independent of the database session time zone.
        const rows = await tx.$queryRaw<(Summary & { title?: string })[]>`
          SELECT s.id, s."taskId", s.status, s."stopConfirmation", s."createdAt", s."updatedAt"
            ${projectId ? Prisma.sql`, t.title` : Prisma.empty}
          FROM "ProboxAiSession" s
          JOIN "Task" t ON t.id = s."taskId"
          ${board}
          WHERE s."workspaceId" = ${workspaceId} AND t."workspaceId" = ${workspaceId}
            AND t."managerId" = ${id} AND (s."managedWorkspaceId" IS NULL ${managed})
            AND s."createdAt" <= ${asOf}::timestamp
            ${query.taskId ? Prisma.sql`AND s."taskId" = ${query.taskId}` : Prisma.empty}
            ${query.statuses ? Prisma.sql`AND s.status = ANY(${query.statuses}::"SessionStatus"[])` : Prisma.empty}
            ${cursor ? Prisma.sql`AND (s."createdAt", s.id) < (${cursor.after.createdAt}::timestamp, ${cursor.after.id})` : Prisma.empty}
          ORDER BY s."createdAt" DESC, s.id DESC LIMIT ${limit + 1}`;
        const hasMore = rows.length > limit;
        if (hasMore) rows.pop();
        const items = rows.map(({ title, ...row }) => {
          if (!knownStops.has(row.stopConfirmation))
            row.stopConfirmation = "NOT_OBSERVED";
          if (!projectId) return row;
          if (typeof title !== "string")
            throw new Error("Authorized task context unavailable");
          return { ...row, task: { id: row.taskId, title, projectId } };
        });
        const last = items.at(-1);
        const nextCursor =
          hasMore && last
            ? Buffer.from(
                JSON.stringify({
                  version: 1,
                  scope,
                  asOf,
                  after: {
                    createdAt: last.createdAt.toISOString(),
                    id: last.id,
                  },
                } satisfies Cursor),
              ).toString("base64url")
            : null;
        return { items, hasMore, nextCursor, asOf };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw new ServiceUnavailableException({
      code: "SESSION_LIST_UNAVAILABLE",
      message: "Session list unavailable; retry an authorized fresh read",
    });
  }
}
