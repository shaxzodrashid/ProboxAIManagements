import { ConflictException } from "@nestjs/common";
import { EmployeeWork, ProjectEmployee, Prisma } from "@prisma/client";
import { Tx } from "./employee-access";
import { ArticlesService } from "../articles/articles.service";
import { placeTaskCard } from "../tasks/task-card-order";
import {
  humanJson,
  humanTaskSelection,
  humanTaskSnapshot,
} from "../tasks/human-task-state";
import { fingerprint } from "./employee-contract";

export async function createEmployeeTask(
  tx: Tx,
  e: ProjectEmployee,
  s: EmployeeWork,
  description: string,
) {
  const { digest, target } = await reviewTask(tx, e, s.title, description);
  if (s.digest !== digest || !s.reviewerId)
    throw new ConflictException("TASK_TARGET_CHANGED");
  const task = await tx.task.create({
    data: {
      workspaceId: e.workspaceId,
      creatorId: e.ownerId,
      managerId: e.ownerId,
      employeeAuthorId: e.id,
      employeeAuthorName: e.name,
      title: s.title,
      description,
      assignees: { create: { userId: e.ownerId } },
      humanState: { create: { revision: 1 } },
      boardEntry: {
        create: { boardId: target.boardId, statusId: target.statusId },
      },
    },
  });
  await placeTaskCard(tx, target.boardId, target.statusId, task.id, null);
  const linked = await tx.task.findUniqueOrThrow({
    where: { id: task.id },
    select: humanTaskSelection,
  });
  await tx.taskHumanAudit.create({
    data: {
      taskId: task.id,
      requestId: s.id,
      actorId: e.id,
      action: "LINK",
      revision: 1,
      inputHash: digest,
      before: Prisma.JsonNull,
      after: humanJson(humanTaskSnapshot(linked)),
    },
  });
  return task.id;
}
export async function reviewTask(
  tx: Tx,
  e: ProjectEmployee,
  title: string,
  body: string,
) {
  const board = await tx.taskBoard.findUnique({
    where: { projectId: e.projectId },
    select: {
      id: true,
      statuses: { orderBy: [{ position: "asc" }, { id: "asc" }], take: 1 },
    },
  });
  if (!board?.statuses[0])
    throw new ConflictException("TASK_BOARD_UNAVAILABLE");
  const target = {
    boardId: board.id,
    statusId: board.statuses[0].id,
    column: board.statuses[0].name,
  };
  return {
    target,
    digest: fingerprint([
      e.projectId,
      target.boardId,
      target.statusId,
      target.column,
      title,
      body,
    ]),
  };
}
export async function createEmployeeDraft(
  tx: Tx,
  e: ProjectEmployee,
  s: EmployeeWork,
  articleText: string,
) {
  const previous = s.replacesWorkId ? await priorDraft(tx, e, s) : null;
  return ArticlesService.appendEmployeeDraft(
    tx,
    e.projectId,
    e.ownerId,
    e.id,
    e.name,
    { id: previous?.id ?? s.id, title: s.title, text: articleText },
    previous ?? undefined,
  );
}

export async function priorDraft(tx: Tx, e: ProjectEmployee, s: EmployeeWork) {
  const run = await tx.employeeRun.findUniqueOrThrow({
    where: { id: s.runId },
  });
  if (!s.replacesWorkId) throw new ConflictException("SOURCE_CHANGED");
  const previous = await tx.employeeWork.findFirst({
    where: {
      id: s.replacesWorkId,
      kind: "draft",
      state: "done",
      run: {
        initiativeId: run.initiativeId,
        revision: { lt: run.revision },
        topic: { employeeId: e.id },
      },
    },
  });
  if (
    !previous?.artifactId ||
    !previous.result ||
    previous.digest !== fingerprint(["draft", previous.title, previous.result])
  )
    throw new ConflictException("SOURCE_CHANGED");
  return {
    id: previous.artifactId,
    title: previous.title,
    text: previous.result,
  };
}
