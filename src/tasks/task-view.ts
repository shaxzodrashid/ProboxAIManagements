import { HttpException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  publicIdentity,
  publicIdentitySelect,
} from "../accounts/public-identity";
import { AuthenticatedUser } from "../auth/auth.types";
import { RedisCache } from "../cache/redis-cache";
import { operationError } from "../openapi/operation-errors";
import { PrismaService } from "../prisma/prisma.service";
import { taskQueryParts } from "./human-task-query";
import { QueryPriorities } from "./human-task-query.dto";
import { projectTaskAvatars } from "./task-avatars";
import { taskBoardAccess } from "./task-board-events";
import { storedTaskDeadline } from "./task-deadline-value";
import { TaskViewQueryDto } from "./task-view.dto";
import { workflowStatusSnapshot } from "./task-workflow-status";

type Count = { statusId: string; priority: string; count: number };
type Card = {
  id: string;
  title: string;
  ownerId: string;
  employeeAuthorId: string | null;
  employeeAuthorName: string | null;
  statusId: string;
  name: string;
  color: string;
  statusPosition: number;
  position: number;
  shared: boolean;
  priority: string | null;
  revision: number;
  completed: boolean | null;
  deadline: unknown;
  assigneeIds: string[];
  done: number;
  total: number;
};
type Projection = { scope: string; counts: Count[]; cards: Card[] };
type Cursor = {
  scope: string;
  generation: string;
  key: string | null;
  after: number;
  asOf: string;
};

const digest = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const fail = (status: number, message: string) =>
  operationError(
    status,
    status === 409 ? "HUMAN_TASK_QUERY_CHANGED" : "HUMAN_TASK_QUERY_REJECTED",
    message,
    "readTaskView",
  );
const invalidCursor = () => fail(400, "Invalid task view cursor");
function parseCursor(raw: string, scope: string, grouped: boolean): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(raw)) throw invalidCursor();
    const c: Cursor = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    );
    if (
      c.scope !== scope ||
      !/^[a-f0-9]{64}$/.test(c.generation) ||
      (grouped
        ? typeof c.key !== "string" || c.key.length > 36
        : c.key !== null) ||
      !Number.isSafeInteger(c.after) ||
      c.after < 1 ||
      c.after > 2147483647 ||
      typeof c.asOf !== "string" ||
      new Date(c.asOf).toISOString() !== c.asOf
    )
      throw invalidCursor();
    return c;
  } catch {
    throw invalidCursor();
  }
}

function validProjection(value: unknown, scope: string): value is Projection {
  const p = value as Partial<Projection> | null;
  const text = (v: unknown) => typeof v === "string";
  const natural = (v: number) => Number.isSafeInteger(v) && v >= 0;
  const priority = (v: string) => QueryPriorities.some((key) => v === key);
  const validMetadata = (c: Card) => {
    workflowStatusSnapshot({
      id: c.statusId,
      name: c.name,
      color: c.color,
      position: c.statusPosition,
    });
    storedTaskDeadline(c.deadline);
    return (
      c.priority === null || (c.priority !== "UNSET" && priority(c.priority))
    );
  };
  return (
    p?.scope === scope &&
    Array.isArray(p.counts) &&
    Array.isArray(p.cards) &&
    p.counts.every(
      (c) => c && text(c.statusId) && priority(c.priority) && natural(c.count),
    ) &&
    p.cards.length <= 100 &&
    p.cards.every(
      (c) =>
        c &&
        [c.id, c.title, c.ownerId, c.statusId, c.name, c.color].every(text) &&
        [c.priority, c.employeeAuthorId, c.employeeAuthorName].every(
          (v) => v === null || text(v),
        ) &&
        [c.revision, c.position, c.statusPosition, c.total, c.done].every(
          natural,
        ) &&
        c.done <= c.total &&
        typeof c.shared === "boolean" &&
        (c.completed === null || typeof c.completed === "boolean") &&
        Array.isArray(c.assigneeIds) &&
        c.assigneeIds.every(text) &&
        validMetadata(c),
    )
  );
}

function totals(counts: Count[]) {
  const byStatus = new Map<string, number>();
  const byPriority = new Map<string, number>();
  let total = 0;
  for (const row of counts) {
    total += row.count;
    byStatus.set(row.statusId, (byStatus.get(row.statusId) ?? 0) + row.count);
    byPriority.set(
      row.priority,
      (byPriority.get(row.priority) ?? 0) + row.count,
    );
  }
  const statusCounts = [...byStatus]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([statusId, count]) => ({ statusId, count }));
  const priorityCounts = QueryPriorities.map((priority) => ({
    priority,
    count: byPriority.get(priority) ?? 0,
  }));
  return { total, statusCounts, priorityCounts };
}

function windows(counts: Count[], query: TaskViewQueryDto, cursor?: Cursor) {
  const { total, statusCounts, priorityCounts } = totals(counts);
  const groups: { key: string | null; count: number }[] =
    query.groupBy === "status"
      ? statusCounts.map((c) => ({ key: c.statusId, count: c.count }))
      : query.groupBy === "priority"
        ? priorityCounts.map((c) => ({ key: c.priority, count: c.count }))
        : [{ key: null, count: total }];
  const selected = cursor ? groups.filter((g) => g.key === cursor.key) : groups;
  const after = cursor?.after ?? 0;
  if (cursor && (!selected.length || after >= selected[0]!.count))
    throw invalidCursor();
  const take = Math.min(
    query.limit ?? 50,
    Math.floor(100 / Math.max(1, selected.length)),
  );
  return { total, statusCounts, priorityCounts, selected, after, take };
}

async function loadProjection(
  tx: Prisma.TransactionClient,
  scope: string,
  parts: ReturnType<typeof taskQueryParts>,
  query: TaskViewQueryDto,
  cursor?: Cursor,
): Promise<Projection> {
  const archived = Prisma.sql`(hs."archivedAt" IS NOT NULL OR op."archivedAt" IS NOT NULL)`;
  const base = Prisma.sql`${parts.base} AND hs."deletedAt" IS NULL AND ${archived}=${query.lifecycle === "ARCHIVED"}`;
  const priority = Prisma.sql`COALESCE(hs.priority::text,'UNSET')`;
  const bucket =
    query.groupBy === "status"
      ? Prisma.sql`e."statusId"`
      : query.groupBy === "priority"
        ? priority
        : Prisma.sql`NULL::text`;
  await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
  const counts = await tx.$queryRaw<
    Count[]
  >`SELECT e."statusId", ${priority} AS priority, count(*)::int AS count
    ${base} GROUP BY e."statusId", hs.priority`;
  const { after, take, total } = windows(counts, query, cursor);
  if (!total) return { scope, counts, cards: [] };
  const onlyColumn = cursor?.key
    ? Prisma.sql`AND ${bucket}=${cursor.key}`
    : Prisma.empty;
  // Rank narrow rows first. Only the visible cards read titles, assignees
  // and checklist totals. No description or checklist content is hydrated.
  const cards = await tx.$queryRaw<Card[]>`WITH ranked AS (
    SELECT t.id,e."statusId",e.position,e."boardId"<>oe."boardId" AS shared,
      row_number() OVER (PARTITION BY ${bucket} ORDER BY ${parts.order}) AS n
    ${base} ${onlyColumn}
  ), visible AS MATERIALIZED (
    SELECT * FROM ranked WHERE n>${after} AND n<=${after + take}
  )
  SELECT v.id,t.title,t."creatorId" AS "ownerId",t."employeeAuthorId",t."employeeAuthorName",
    v."statusId",s.name,s.color::text,s.position AS "statusPosition",v.position,v.shared,
    hs.priority::text,COALESCE(hs.revision,0) AS revision,hs.completed,d.value AS deadline,
    ARRAY(SELECT a."userId" FROM "TaskAssignee" a WHERE a."taskId"=v.id ORDER BY a."userId") AS "assigneeIds",
    progress.done,progress.total
  FROM visible v JOIN "Task" t ON t.id=v.id JOIN "TaskBoardStatus" s ON s.id=v."statusId"
  LEFT JOIN "TaskHumanState" hs ON hs."taskId"=v.id LEFT JOIN "TaskDeadline" d ON d."taskId"=v.id
  CROSS JOIN LATERAL (SELECT count(*)::int AS total, (count(*) FILTER (WHERE i.completed))::int AS done
    FROM "TaskChecklistItem" i WHERE i."taskId"=v.id) progress
  ORDER BY v.n,v.id`;
  return { scope, counts, cards };
}

async function presentCards(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  projectId: string,
  cards: Card[],
  state: string,
) {
  const ids = [...new Set(cards.flatMap((c) => c.assigneeIds))];
  const users = ids.length
    ? await tx.user.findMany({
        where: {
          id: { in: ids },
          workspaceId: actor.workspaceId,
          status: "OPEN",
        },
        select: publicIdentitySelect,
      })
    : [];
  const identities = new Map(
    users.map((user) => [user.id, publicIdentity(user)]),
  );
  const items = cards.map((c) => ({
    id: c.id,
    projectId,
    title: c.title,
    ownerId: c.ownerId,
    ...(c.employeeAuthorId
      ? {
          author: {
            kind: "project_employee",
            id: c.employeeAuthorId,
            name: c.employeeAuthorName,
          },
        }
      : {}),
    statusId: c.statusId,
    workflowStatus: workflowStatusSnapshot({
      id: c.statusId,
      name: c.name,
      color: c.color,
      position: c.statusPosition,
    }),
    position: c.position,
    shared: c.shared,
    priority: c.priority,
    revision: c.revision,
    completed: c.completed,
    lifecycle: { state },
    deadline: storedTaskDeadline(c.deadline),
    checklistProgress: { total: c.total, completed: c.done },
    assigneeIds: c.assigneeIds,
    assigneeIdentities: c.assigneeIds.flatMap((id) => identities.get(id) ?? []),
  }));
  await projectTaskAvatars(tx, actor, items);
  return items;
}

export async function readTaskView(
  prisma: PrismaService,
  cache: RedisCache,
  actor: AuthenticatedUser,
  projectId: string,
  query: TaskViewQueryDto,
) {
  const parts = taskQueryParts(actor, projectId, query);
  const lifecycle = query.lifecycle ?? "ACTIVE";
  const scope = digest(
    "view-v1",
    parts.scope,
    lifecycle,
    query.groupBy,
    parts.limit,
  );
  const cursor =
    query.cursor === undefined
      ? undefined
      : parseCursor(query.cursor, scope, !!query.groupBy);
  try {
    return await prisma.$transaction(
      async (tx) => {
        const { boardId, boardRevision, workflowRevision, now } =
          await taskBoardAccess(tx, actor, projectId);
        const generation = digest(
          scope,
          boardId,
          boardRevision,
          workflowRevision,
        );
        if (cursor && new Date(cursor.asOf) > now) throw invalidCursor();
        if (cursor && cursor.generation !== generation)
          throw fail(409, "Task view changed. Refresh from the first page");
        const key = digest(generation, cursor?.key, cursor?.after);
        const { counts, cards } = await cache.remember(
          {
            namespace: "tasks.view.v1",
            key: [key],
            ttlSeconds: 90,
            accept: (value): value is Projection => validProjection(value, key),
          },
          () => loadProjection(tx, key, parts, query, cursor),
        );
        const { total, statusCounts, priorityCounts, selected, after, take } =
          windows(counts, query, cursor);
        const asOf = cursor?.asOf ?? now.toISOString();
        const continuation = (key: string | null, count: number) =>
          after + take >= count
            ? null
            : Buffer.from(
                JSON.stringify({
                  scope,
                  generation,
                  key,
                  after: after + take,
                  asOf,
                } satisfies Cursor),
              ).toString("base64url");
        const nextCursor = query.groupBy ? null : continuation(null, total);
        return {
          items: await presentCards(tx, actor, projectId, cards, lifecycle),
          total,
          statusCounts,
          priorityCounts,
          asOf,
          boardRevision,
          workflowRevision,
          generation,
          hasMore: nextCursor !== null,
          nextCursor,
          ...(query.groupBy
            ? {
                columns: selected.map((g) => ({
                  key: g.key!,
                  nextCursor: continuation(g.key, g.count),
                })),
              }
            : {}),
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 10000,
        maxWait: 2000,
      },
    );
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw fail(503, "Task view is unavailable");
  }
}
