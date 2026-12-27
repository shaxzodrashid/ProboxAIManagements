import { ValidationPipe } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { configureArticleBodyParser } from "../src/articles/article-body-parser";
import { PrismaService } from "../src/prisma/prisma.service";
import { HumanTasksService } from "../src/tasks/human-tasks.service";
import { configureProjectTaskBodyParser } from "../src/tasks/project-task-body-parser";
import { ProjectTaskCreationsController } from "../src/tasks/project-task-creations.controller";
import { ProjectTaskCreationDto } from "../src/tasks/project-task-creations.dto";
import { ProjectTaskCreationsService } from "../src/tasks/project-task-creations.service";

const request = require("supertest");
const url =
  process.env.PROJECT_TASK_TEST_DATABASE_URL ??
  process.env.PROFILE_TEST_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (
    target.hostname !== "127.0.0.1" ||
    !["55439", "55527"].includes(target.port) ||
    target.pathname !== "/profile_test"
  )
    throw new Error("Requires isolated localhost profile_test");
}
const validation = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

const item = (assigneeId: string) => ({
  itemId: randomUUID(),
  assigneeId,
  title: "Check documents",
  deadline: null,
});
const draft = (
  creatorId: string,
  statusId: string,
): ProjectTaskCreationDto => ({
  requestId: randomUUID(),
  statusId,
  title: "New task",
  description: "Notes",
  assigneeIds: [creatorId],
  priority: null,
  deadline: null,
  checklist: [],
});

describe("project task submission DTO", () => {
  const creator = randomUUID();
  const validate = (override: object) =>
    validation.transform(
      {
        ...draft(creator, randomUUID()),
        ...override,
      },
      { type: "body", metatype: ProjectTaskCreationDto },
    );
  it("validates nested items before opening a database transaction", async () => {
    await expect(
      validate({ checklist: [item(creator)], includeTask: true }),
    ).resolves.toBeInstanceOf(ProjectTaskCreationDto);
    for (const change of [
      { title: "  " },
      { description: "x".repeat(16001) },
      { projectId: randomUUID() },
      { requestId: null },
      { includeTask: null },
      { includeTask: "true" },
      { includeTask: 1 },
      { deadline: [] },
      { assigneeIds: [creator, creator] },
      { checklist: [null] },
      { checklist: [{ ...item(creator), title: " " }] },
      { checklist: [{ ...item(creator), completed: true }] },
      {
        checklist: [
          { ...item(creator), deadline: { date: "2026-01-01", kind: "DATE" } },
        ],
      },
      { checklist: Array.from({ length: 201 }, () => item(creator)) },
    ])
      await expect(validate(change)).rejects.toMatchObject({ status: 400 });
  });
});

(url ? describe : describe.skip)(
  "atomic project task creation HTTP/PostgreSQL",
  () => {
    let app: NestExpressApplication,
      db: PrismaClient,
      workspaceId: string,
      departmentId: string,
      projectId: string,
      statusId: string,
      owner: string,
      limited: string,
      outside: string;
    const grants = [
      "tasks.create",
      "tasks.assignees.manage",
      "tasks.details.manage",
      "tasks.deadlines.manage",
      "tasks.checklists.manage",
    ];
    const http = () => request(app.getHttpServer());
    const base = () => "/api/v1/projects/" + projectId + "/task-creations";
    const post = (data: object, actor = owner) =>
      http()
        .post(base())
        .set("Authorization", "Bearer " + actor)
        .send(data);
    const read = (key: string, actor = owner) =>
      http()
        .get(base() + "/" + key)
        .set("Authorization", "Bearer " + actor);
    const count = () => db.task.count({ where: { workspaceId } });
    const boardRevision = async () =>
      (
        await db.taskBoardRevision.findFirst({
          where: { board: { projectId } },
          select: { revision: true },
        })
      )?.revision ?? 0n;
    const queries: string[] = [];

    beforeAll(async () => {
      const client = new PrismaClient({
        datasources: { db: { url } },
        log: [{ level: "query", emit: "event" }],
      });
      client.$on("query", (event) => queries.push(event.query));
      db = client;
      workspaceId = (
        await db.workspace.create({ data: { slug: randomUUID() } })
      ).id;
      await db.permission.createMany({
        data: grants.map((key) => ({
          key,
          name: key,
          description: key,
          category: "test",
        })),
        skipDuplicates: true,
      });
      async function user(keys: string[]) {
        const role = await db.role.create({
          data: {
            workspaceId,
            key: randomUUID(),
            name: "TEST",
            permissions: {
              create: keys.map((permissionKey) => ({ permissionKey })),
            },
          },
        });
        return (
          await db.user.create({
            data: {
              workspaceId,
              phoneNumber: randomUUID(),
              fullName: "Test",
              status: "OPEN",
              roleAssignments: { create: { roleId: role.id } },
            },
          })
        ).id;
      }
      owner = await user(grants);
      limited = await user(["tasks.create"]);
      outside = await user(grants);
      departmentId = (
        await db.department.create({
          data: {
            workspaceId,
            name: "Test",
            slug: "test",
            homePath: "/tmp/project-tasks",
          },
        })
      ).id;
      const mod = await Test.createTestingModule({
        controllers: [ProjectTaskCreationsController],
        providers: [
          ProjectTaskCreationsService,
          HumanTasksService,
          { provide: PrismaService, useValue: db },
          {
            provide: JwtService,
            useValue: { verify: (id: string) => ({ id, type: "access" }) },
          },
        ],
      }).compile();
      app = mod.createNestApplication<NestExpressApplication>({
        logger: false,
      });
      app.setGlobalPrefix("api/v1");
      configureProjectTaskBodyParser(app);
      configureArticleBodyParser(app);
      app.useGlobalPipes(validation);
      await app.init();
    });
    beforeEach(async () => {
      projectId = (
        await db.project.create({
          data: {
            workspaceId,
            departmentId,
            creatorId: owner,
            name: "Project",
            directoryName: randomUUID(),
            members: { create: [owner, limited].map((userId) => ({ userId })) },
          },
        })
      ).id;
      statusId = (
        await db.taskBoardStatus.findFirstOrThrow({
          where: { board: { projectId } },
        })
      ).id;
    });
    afterEach(async () => {
      if (!workspaceId) return;
      await db.task.deleteMany({ where: { workspaceId } });
      await db.project.deleteMany({ where: { workspaceId } });
    });
    afterAll(async () => {
      await app?.close();
      if (workspaceId) {
        await db.department.deleteMany({ where: { workspaceId } });
        await db.user.deleteMany({ where: { workspaceId } });
        await db.role.deleteMany({ where: { workspaceId } });
        await db.workspace.deleteMany({ where: { id: workspaceId } });
      }
      await db?.$disconnect();
    });

    it("converges concurrent retries to one linked task and one initial audit per resource", async () => {
      const parent = item(owner);
      const body: ProjectTaskCreationDto = {
        ...draft(owner, statusId),
        assigneeIds: [limited, owner],
        priority: "HIGH",
        deadline: {
          date: "2028-01-10",
          time: "12:00",
          timeZone: "Asia/Tashkent",
          utcOffset: "+05:00",
        },
        checklist: [
          parent,
          {
            ...item(limited),
            parentId: parent.itemId,
            deadline: { date: "2028-01-09" },
          },
        ],
      };
      const before = await boardRevision();
      const results = await Promise.all(
        Array.from({ length: 4 }, () => post(body)),
      );
      const { taskId } = results[0].body;
      const expected = {
        taskId,
        projectId,
        requestId: body.requestId,
        revision: 1,
      };
      for (const result of results) {
        expect(result.status).toBe(201);
        expect(result.body).toEqual(expected);
        expect(result.headers["cache-control"]).toBe("no-store");
      }
      expect(await count()).toBe(1);
      expect(await boardRevision()).toBe(before + 1n);
      const task = await db.task.findUniqueOrThrow({
        where: { id: taskId },
        include: {
          boardEntry: true,
          assignees: true,
          deadline: { include: { audits: true } },
          humanState: { include: { audits: true } },
          checklist: { orderBy: { position: "asc" } },
          sessions: true,
        },
      });
      expect(task).toMatchObject({
        creatorId: owner,
        managerId: owner,
        status: "QUEUED",
        sessions: [],
        boardEntry: { statusId, position: 0 },
        humanState: {
          revision: 1,
          priority: "HIGH",
          audits: [
            {
              revision: 1,
              before: null,
              after: {
                checklist: [{ id: parent.itemId }, { parentId: parent.itemId }],
              },
            },
          ],
        },
        deadline: {
          revision: 1,
          value: { instant: "2028-01-10T07:00:00.000Z" },
          audits: [{ revision: 1 }],
        },
        checklist: [
          { id: parent.itemId, position: 0 },
          {
            parentId: parent.itemId,
            position: 1,
            assigneeId: limited,
            deadline: { kind: "DATE" },
          },
        ],
      });
      expect(task.assignees.map((a) => a.userId).sort()).toEqual(
        [owner, limited].sort(),
      );
      await db.taskHumanState.update({
        where: { taskId },
        data: { revision: 2, priority: "LOW" },
      });
      expect((await read(body.requestId).expect(200)).body).toEqual(expected);
      expect(
        (await post({ ...body, assigneeIds: [owner, limited] }).expect(201))
          .body,
      ).toEqual(expected);
      await post({ ...body, checklist: [parent] }).expect(409);
      await read(body.requestId, limited).expect(404);
      await read(body.requestId + "?actorId=" + owner).expect(400);
      await db.projectMember.deleteMany({
        where: { projectId, userId: owner },
      });
      await read(body.requestId).expect(404);
      await post(body).expect(404);
    });

    it("returns an authorized current view only on the first opted-in write", async () => {
      const body = {
        ...draft(owner, statusId),
        priority: "HIGH",
        deadline: { date: "2028-01-10" },
        checklist: [item(owner)],
      };
      const before = await boardRevision();
      const result = await post({ ...body, includeTask: true }).expect(201);
      const { taskId, task } = result.body;
      const compact = {
        projectId,
        requestId: body.requestId,
        taskId,
        revision: 1,
      };
      const current = await app
        .get(HumanTasksService)
        .read(
          { id: owner, workspaceId, roles: [], permissions: grants },
          projectId,
          taskId,
        );
      expect(result.body).toEqual({
        ...compact,
        boardRevision: (before + 1n).toString(),
        task: JSON.parse(JSON.stringify(current)),
      });
      expect(task.assigneeIdentities).toEqual([
        {
          id: owner,
          displayName: "Test",
          firstName: null,
          lastName: null,
          username: null,
          avatar: null,
        },
      ]);
      for (const key of [
        "workspaceId",
        "managerId",
        "status",
        "criteria",
        "sessions",
      ])
        expect(task).not.toHaveProperty(key);
      const audit = await db.taskHumanAudit.findFirstOrThrow({
        where: { taskId },
      });
      for (const key of [
        "assigneeIdentities",
        "workflowStatus",
        "boardRevision",
        "includeTask",
      ])
        expect(audit.after).not.toHaveProperty(key);
      for (const retry of [
        body,
        { ...body, includeTask: true },
        { ...body, includeTask: false },
      ])
        expect((await post(retry).expect(201)).body).toEqual(compact);
      expect((await read(body.requestId).expect(200)).body).toEqual(compact);
      expect(await boardRevision()).toBe(before + 1n);
    });

    it("enforces existing action permissions separately and allows creator-only defaults", async () => {
      const body = draft(limited, statusId);
      await http().post(base()).send(body).expect(401);
      for (const change of [
        { priority: "MEDIUM" },
        { deadline: { date: "2028-02-05" } },
        { assigneeIds: [] },
        { checklist: [item(limited)] },
      ])
        await post({ ...body, ...change }, limited).expect(403);
      expect(await count()).toBe(0);
      const saved = await post(body, limited).expect(201);
      const second = await post({
        ...draft(owner, statusId),
        assigneeIds: [],
      }).expect(201);
      expect(
        (
          await db.taskBoardEntry.findUniqueOrThrow({
            where: { taskId: second.body.taskId },
          })
        ).position,
      ).toBe(1);
      expect(
        await db.taskAssignee.count({ where: { taskId: second.body.taskId } }),
      ).toBe(0);
      expect((await read(body.requestId, limited).expect(200)).body).toEqual(
        saved.body,
      );
    });

    it("rejects invalid scope, assignment, dates and trees without a partial task", async () => {
      const body = draft(owner, statusId),
        first = item(owner);
      await post(body, outside).expect(404);
      await db.user.update({
        where: { id: limited },
        data: { status: "BANNED" },
      });
      try {
        await post({ ...body, assigneeIds: [limited] }).expect(404);
      } finally {
        await db.user.update({
          where: { id: limited },
          data: { status: "OPEN" },
        });
      }
      await post({ ...body, statusId: randomUUID() }).expect(404);
      await post({ ...body, assigneeIds: [outside] }).expect(404);
      await post({ ...body, checklist: [item(limited)] }).expect(409);
      await post({ ...body, checklist: [first, first] }).expect(400);
      await post({
        ...body,
        checklist: [{ ...first, parentId: first.itemId }],
      }).expect(409);
      await post({
        ...body,
        checklist: [{ ...first, deadline: { date: "2027-02-29" } }],
      }).expect(400);
      await post({
        ...body,
        deadline: { date: "2026-01-06", time: "14:00" },
      }).expect(400);
      await db.project.update({
        where: { id: projectId },
        data: { archivedAt: new Date() },
      });
      await post(body).expect(409);
      expect(await count()).toBe(0);
      await read(body.requestId).expect(404);
    });

    it("rolls back every write on a checklist ID collision and accepts a corrected retry", async () => {
      const existing = item(owner);
      await post({ ...draft(owner, statusId), checklist: [existing] }).expect(
        201,
      );
      const body = {
        ...draft(owner, statusId),
        deadline: { date: "2028-02-01" },
        checklist: [item(owner), existing],
      };
      const before = await boardRevision();
      await post(body).expect(409);
      expect(await boardRevision()).toBe(before);
      expect(await count()).toBe(1);
      await read(body.requestId).expect(404);
      await post({ ...body, checklist: [body.checklist[0]] }).expect(201);
      expect(await count()).toBe(2);
    });

    it("writes 200 checklist items in one insert and keeps larger JSON scoped to the submission route", async () => {
      const body = {
        ...draft(owner, statusId),
        checklist: Array.from({ length: 200 }, () => ({
          ...item(owner),
          title: "🌟".repeat(200),
        })),
      };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(
        100 * 1024,
      );
      queries.length = 0;
      const submitted = await post(body).expect(201);
      expect(
        queries.filter((q) =>
          q.includes('INSERT INTO "public"."TaskChecklistItem"'),
        ),
      ).toHaveLength(1);
      expect(
        await db.taskChecklistItem.count({
          where: { taskId: submitted.body.taskId },
        }),
      ).toBe(200);
      // The browser proxy is not mounted by this fixture. Its path must
      // nevertheless clear the same parser on the first hop.
      await http()
        .post(base().replace("/api/v1/", "/api/v1/browser/api/"))
        .send(body)
        .expect(404);
      await http().post("/api/v1/tasks").send(body).expect(413);
      await post({ ...body, description: "x".repeat(1024 * 1024) }).expect(413);
    });
  },
);
