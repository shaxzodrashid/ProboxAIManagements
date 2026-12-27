import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { AuthenticatedUser } from "../auth/auth.types";
import { authenticationDependency } from "../auth/authentication-failures";
import { Permissions } from "../authorization/permission.catalog";
import { databaseOperationError } from "../openapi/operation-errors";
import { PrismaService } from "../prisma/prisma.service";
import { readDependency } from "../prisma/read-dependency";
import { lockWorkspace } from "../prisma/workspace-lock";
import { validateChecklistTree } from "./checklist-tree";
import {
  HumanTask,
  humanJson,
  humanTaskReadSelection,
  humanTaskReadSnapshot,
  humanTaskSelection,
  humanTaskSnapshot,
} from "./human-task-state";
import { ProjectTaskCreationDto } from "./project-task-creations.dto";
import { projectTaskAvatars } from "./task-avatars";
import { parseTaskDeadline } from "./task-deadline-value";
import { DeadlineInputDto } from "./task-deadlines.dto";

type Tx = Prisma.TransactionClient;

function civil(value?: DeadlineInputDto | null) {
  if (!value) return null;
  return {
    date: value.date,
    time: value.time ?? null,
    timeZone: value.timeZone ?? null,
    utcOffset: value.utcOffset ?? null,
  };
}

// Use submitted civil values for replay. Never reinterpret saved dates when
// runtime time-zone rules change. Assignees are a set, checklist order matters.
function normalize(draft: ProjectTaskCreationDto) {
  const assigneeIds = draft.assigneeIds.map((id) => id.toLowerCase()).sort();
  const checklist = draft.checklist.map((item) => ({
    id: item.itemId.toLowerCase(),
    parentId: item.parentId?.toLowerCase() ?? null,
    title: item.title,
    assigneeId: item.assigneeId.toLowerCase(),
    deadline: civil(item.deadline),
  }));
  if (
    new Set(assigneeIds).size !== assigneeIds.length ||
    new Set(checklist.map((item) => item.id)).size !== checklist.length
  )
    throw new BadRequestException(
      "Assignee IDs and checklist item IDs must be unique",
    );
  return {
    title: draft.title,
    description: draft.description,
    statusId: draft.statusId.toLowerCase(),
    priority: draft.priority ?? null,
    assigneeIds,
    deadline: civil(draft.deadline),
    checklist,
  };
}

function receipt(projectId: string, requestId: string, taskId: string) {
  return { projectId, requestId, taskId, revision: 1 };
}

async function scope(tx: Tx, actor: AuthenticatedUser, projectId: string) {
  const user = await authenticationDependency(() =>
    tx.user.findFirst({
      where: { id: actor.id, workspaceId: actor.workspaceId, status: "OPEN" },
      select: {
        roleAssignments: {
          select: {
            role: {
              select: { permissions: { select: { permissionKey: true } } },
            },
          },
        },
        projectMemberships: {
          where: { projectId, project: { workspaceId: actor.workspaceId } },
          select: { project: { select: { status: true, archivedAt: true } } },
        },
      },
    }),
  );
  const grants = new Set(
    user?.roleAssignments.flatMap(({ role }) =>
      role.permissions.map(({ permissionKey }) => permissionKey),
    ),
  );
  const requireGrant = (key: string) => {
    if (!grants.has(key))
      throw new ForbiddenException("Task creation permission is unavailable");
  };
  requireGrant(Permissions.TASKS_CREATE);
  const project = user?.projectMemberships[0]?.project;
  if (!project) throw new NotFoundException("Project task scope not found");
  return { project, requireGrant };
}

// All board writers take the workspace lock. Append after both local and
// shared cards without rewriting every existing position in the column.
async function placement(tx: Tx, projectId: string, statusId: string) {
  const [target] = await tx.$queryRaw<{ boardId: string; last: number }[]>`
    SELECT b.id AS "boardId",
      GREATEST(-1,
        (SELECT MAX(position) FROM "TaskBoardEntry" WHERE "boardId" = b.id AND "statusId" = s.id),
        (SELECT MAX(position) FROM "TaskSharedBoardEntry" WHERE "boardId" = b.id AND "statusId" = s.id)
      ) AS last
    FROM "TaskBoard" b JOIN "TaskBoardStatus" s ON s."boardId" = b.id
    WHERE b."projectId" = ${projectId} AND s.id = ${statusId}`;
  if (!target)
    throw new NotFoundException("Status not found on the project board");
  if (target.last >= 2147483647)
    throw new ConflictException("Card order is exhausted");
  return { boardId: target.boardId, statusId, position: target.last + 1 };
}

@Injectable()
export class ProjectTaskCreationsService {
  constructor(private readonly prisma: PrismaService) {}

  create(
    actor: AuthenticatedUser,
    projectId: string,
    body: ProjectTaskCreationDto,
  ) {
    projectId = projectId.toLowerCase();
    const requestId = body.requestId.toLowerCase();
    const { workspaceId, id: creatorId } = actor;
    const draft = normalize(body);
    const inputHash = createHash("sha256")
      .update(JSON.stringify([1, projectId, draft]))
      .digest("hex");
    return this.prisma
      .$transaction(
        async (tx) => {
          await lockWorkspace(tx, workspaceId);
          const { project, requireGrant } = await scope(tx, actor, projectId);
          const { assigneeIds, priority, deadline, checklist } = draft;
          if (priority) requireGrant(Permissions.TASK_DETAILS_MANAGE);
          if (assigneeIds.length !== 1 || assigneeIds[0] !== creatorId)
            requireGrant(Permissions.TASK_ASSIGNEES_MANAGE);
          if (deadline) requireGrant(Permissions.TASK_DEADLINES_MANAGE);
          if (checklist.length) requireGrant(Permissions.TASK_CHECKLIST_MANAGE);

          const previous = await tx.projectTaskCreationReceipt.findUnique({
            where: {
              workspaceId_creatorId_requestId: {
                workspaceId,
                creatorId,
                requestId,
              },
            },
            select: { inputHash: true, taskId: true },
          });
          if (previous) {
            if (previous.inputHash !== inputHash)
              throw new ConflictException(
                "Task creation requestId already used with different input",
              );
            return receipt(projectId, requestId, previous.taskId);
          }
          if (project.archivedAt || project.status === "DELETING")
            throw new ConflictException("Project is archived or deleting");
          const entry = await placement(tx, projectId, draft.statusId);
          if (
            assigneeIds.length &&
            (await tx.projectMember.count({
              where: {
                projectId,
                userId: { in: assigneeIds },
                user: { workspaceId, status: "OPEN" },
              },
            })) !== assigneeIds.length
          )
            throw new NotFoundException(
              "Assignees must be current OPEN project members",
            );
          const items = checklist.map((item, position) => {
            if (!assigneeIds.includes(item.assigneeId))
              throw new ConflictException(
                "A checklist item must belong to a task assignee",
              );
            const value = parseTaskDeadline(item.deadline);
            return {
              ...item,
              sectionBoardId: entry.boardId,
              position,
              deadline: value ? humanJson(value) : Prisma.DbNull,
            };
          });
          validateChecklistTree(items, entry.boardId);
          const due = parseTaskDeadline(deadline);
          const data: Prisma.TaskUncheckedCreateInput = {
            workspaceId,
            creatorId,
            managerId: creatorId,
            title: draft.title,
            description: draft.description,
            boardEntry: { create: entry },
            humanState: { create: { revision: 1, priority } },
            assignees: {
              createMany: { data: assigneeIds.map((userId) => ({ userId })) },
            },
            checklist: { createMany: { data: items } },
            ...(due
              ? {
                  deadline: {
                    create: { revision: 1, value: humanJson(due) },
                  },
                }
              : {}),
            projectCreation: {
              create: {
                workspaceId,
                creatorId,
                projectId,
                requestId,
                inputHash,
              },
            },
          };
          let task: HumanTask;
          let view: ReturnType<typeof humanTaskReadSnapshot> | undefined;
          if (body.includeTask) {
            const created = await tx.task.create({
              data,
              select: humanTaskReadSelection,
            });
            task = created;
            view = humanTaskReadSnapshot(created);
          } else {
            task = await tx.task.create({ data, select: humanTaskSelection });
          }
          const audit = {
            taskId: task.id,
            actorId: creatorId,
            requestId,
            inputHash,
            revision: 1,
          };
          await tx.taskHumanAudit.create({
            data: {
              ...audit,
              action: "LINK",
              before: Prisma.JsonNull,
              after: humanJson(humanTaskSnapshot(task)),
            },
            select: { id: true },
          });
          if (due) {
            await tx.taskDeadlineAudit.create({
              data: {
                ...audit,
                before: { taskId: task.id, revision: 0, deadline: null },
                after: humanJson({
                  taskId: task.id,
                  revision: 1,
                  deadline: due,
                }),
              },
              select: { id: true },
            });
          }
          const result = receipt(projectId, requestId, task.id);
          if (!view) return result;
          await projectTaskAvatars(tx, actor, [view]);
          const { revision } = await tx.taskBoardRevision.findUniqueOrThrow({
            where: { boardId: entry.boardId },
            select: { revision: true },
          });
          return { ...result, boardRevision: revision.toString(), task: view };
        },
        { timeout: 10000 },
      )
      .catch((error) => databaseOperationError(error, "createProjectTask"));
  }

  read(
    actor: AuthenticatedUser,
    projectId: string,
    requestId: string,
    query: Record<string, unknown>,
  ) {
    if (Object.keys(query).length)
      throw new BadRequestException(
        "Task creation readback accepts no query selectors",
      );
    projectId = projectId.toLowerCase();
    requestId = requestId.toLowerCase();
    return readDependency("readProjectTaskCreation", () =>
      this.prisma.$transaction(
        async (tx) => {
          await scope(tx, actor, projectId);
          const saved = await tx.projectTaskCreationReceipt.findFirst({
            where: {
              workspaceId: actor.workspaceId,
              creatorId: actor.id,
              projectId,
              requestId,
              task: { workspaceId: actor.workspaceId, creatorId: actor.id },
            },
            select: { taskId: true },
          });
          if (!saved)
            throw new NotFoundException("Task creation request not found");
          return receipt(projectId, requestId, saved.taskId);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      ),
    );
  }
}
