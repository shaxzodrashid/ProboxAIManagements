import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import { ConfigModule } from "@nestjs/config";
import { SessionsModule } from "../src/sessions/sessions.module";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { PrismaModule } from "../src/prisma/prisma.module";
import { StorageModule } from "../src/storage/storage.module";
import {
  ProboxAiRunner,
  RunnerOptions,
  RunnerEvent,
} from "../src/sessions/proboxai-runner.service";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { PrismaService } from "../src/prisma/prisma.service";
import { JwtAuthGuard, PermissionsGuard } from "../src/auth/auth.guards";
import { EmployeesController } from "../src/employees/employees.controller";
import { EmployeesService } from "../src/employees/employees.service";
import { EmployeeModel } from "../src/employees/employee-model";
import { EmployeeWorker } from "../src/employees/employee-worker";
import { SessionsService } from "../src/sessions/sessions.service";
import type { Interaction } from "../src/sessions/app-server-session";
import { validatePlan } from "../src/employees/employee-contract";
import { designTarget } from "../src/employees/employee-design-review";
import { LibraryStorage } from "../src/library/library-storage";
import { employeeToolConfig, mediaFile } from "../src/employees/employee-tools";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { topicContext } from "../src/employees/employee-runs";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
const request = require("supertest");
const url = process.env.EMPLOYEE_TEST_DATABASE_URL;
const integration =
  url &&
  new URL(url).hostname === "127.0.0.1" &&
  new URL(url).pathname === "/employee_test"
    ? describe
    : describe.skip;
const uuid = () => randomUUID();
it("validates bounded, topologically ordered work; exposes only the employee gateway methods", () => {
  expect(() =>
    validatePlan({
      steps: [
        {
          kind: "analysis",
          key: "a",
          title: "a",
          instruction: "b",
          dependencies: ["later"],
        },
      ],
    }),
  ).toThrow();
  expect(() =>
    validatePlan({
      steps: [
        {
          kind: "exec",
          key: "a",
          title: "a",
          instruction: "b",
          dependencies: [],
        },
      ],
    }),
  ).toThrow();
  const root = "projects/" + uuid() + "/employee";
  expect(browserProxyAllowed("GET", root + "/search")).toBe(true);
  expect(
    browserProxyAllowed("POST", root + "/work/" + uuid() + "/decisions"),
  ).toBe(true);
  expect(browserProxyAllowed("DELETE", root + "/messages")).toBe(false);
});
integration("project employee HTTP, PostgreSQL and model gateway", () => {
  const db = new PrismaService({ datasourceUrl: url });
  const owner = uuid(),
    peer = uuid(),
    p = uuid(),
    workspaceId = uuid();
  const grants = [
    "projects.read",
    "employees.manage-own",
    "tasks.create",
    "articles.create",
  ];
  const root = "/projects/" + p + "/employee";
  let app: INestApplication, worker: EmployeeWorker, model: Server;
  const env = {
    url: process.env.PROBOXAI_EMPLOYEE_MODEL_URL,
    model: process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL,
  };
  const settings = {
    name: "Mira",
    mandate: "Coordinate synthetic review work and draft in private.",
    capabilities: ["search", "analysis", "draft", "task"],
    maxCalls: 24,
    dailyCalls: 200,
    paused: false,
  };
  const captures: Array<{
    message: string;
    topic: Array<{ id: string; text: string }>;
  }> = [];
  let release: (() => void) | undefined, entered: (() => void) | undefined;
  let plan: unknown;
  const starts: RunnerOptions[] = [];
  let simulateChild:
    | ((
        opts: RunnerOptions,
        emit: (event: RunnerEvent) => Promise<void>,
      ) => Promise<void>)
    | undefined;
  const connections = new Map<
    string,
    {
      getInteractions: () => Interaction[];
      reply: (id: string, reply: unknown) => boolean;
      steer: (
        text: string,
        key: string,
        files: unknown,
        expectedTurn: string,
      ) => Promise<object> | null;
    }
  >();
  const runner = {
    connection: (session: string) => connections.get(session),
    start: async (
      options: RunnerOptions,
      emit: (ev: RunnerEvent) => Promise<void>,
    ) => {
      if (!(await options.beforeSpawn?.())) return -1;
      starts.push(options);
      if (simulateChild) await simulateChild(options, emit);
      await writeFile(
        join(options.cwd, "review.txt"),
        "Synthetic acceptance output.",
      );
      await emit({ type: "turn.completed", payload: {}, rawLine: "" });
      return 0;
    },
    stopObservation: () => "LOCAL_EXIT_OBSERVED",
  };
  function fixtureStep(
    kind: string,
    key: string,
    dependencies: string[] = [],
    instruction = "Check the synthetic brief",
  ) {
    return { kind, key, title: key, instruction, dependencies };
  }
  async function drain() {
    for (let i = 0; i < 32; i++) {
      const jobs = await Promise.all([
        worker.one(),
        worker.one(),
        worker.one(),
      ]);
      if (jobs.every((work) => !work)) return;
    }
    throw new Error("Queue did not settle");
  }
  const api = () => request(app.getHttpServer());
  const brief = async (text: string, other: Record<string, unknown> = {}) =>
    (
      await api()
        .post(root + "/messages")
        .send({ requestId: uuid(), text, ...other })
        .expect(201)
    ).body as {
      runId: string;
      messageId: string;
      topicId: string;
      revision: number;
    };
  beforeAll(async () => {
    model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const ctx = JSON.parse(payload.messages[1].content);
      captures.push(ctx);
      if (ctx.message === "hold at provider" && entered) {
        const ready = entered;
        entered = undefined;
        await new Promise<void>((ok) => {
          release = ok;
          ready();
        });
      }
      const value =
        ctx.step === "plan"
          ? (plan ?? { answer: "Acknowledged fixture." })
          : { text: "Verified fixture output for " + ctx.instruction };
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(value) },
            },
          ],
          usage: { prompt_tokens: 23, completion_tokens: 9 },
        }),
      );
    });
    await new Promise<void>((ok) => model.listen(0, "127.0.0.1", ok));
    process.env.PROBOXAI_EMPLOYEE_MODEL_URL =
      "http://127.0.0.1:" +
      (model.address() as AddressInfo).port +
      "/v1/chat/completions";
    process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = "fixture-model";
    await db.workspace.create({
      data: { id: workspaceId, slug: "employee-" + workspaceId },
    });
    await db.user.createMany({
      data: [owner, peer].map((id, i) => ({
        id,
        workspaceId,
        phoneNumber: "+99800000000" + i,
        fullName: "Synthetic " + i,
        status: "OPEN",
      })),
    });
    for (const key of grants)
      await db.permission.upsert({
        where: { key },
        create: {
          key,
          name: key,
          category: "Fixture",
          description: "Synthetic",
        },
        update: {},
      });
    const role = await db.role.create({
      data: {
        workspaceId,
        key: "employee-test",
        name: "Employee fixture",
        permissions: {
          create: grants.map((permissionKey) => ({ permissionKey })),
        },
      },
    });
    await db.userRoleAssignment.createMany({
      data: [owner, peer].map((userId) => ({
        userId,
        workspaceId,
        roleId: role.id,
      })),
    });
    const dept = await db.department.create({
      data: {
        workspaceId,
        slug: "fixture",
        name: "Fixture",
        homePath: "/fixture",
      },
    });
    await db.project.create({
      data: {
        id: p,
        name: "Test Project",
        directoryName: "employee-fixture",
        workspaceId,
        departmentId: dept.id,
        creatorId: owner,
        members: { create: [{ userId: owner }, { userId: peer }] },
      },
    });
    const board = await db.taskBoard.upsert({
      where: { projectId: p },
      create: { projectId: p },
      update: {},
    });
    if (!(await db.taskBoardStatus.count({ where: { boardId: board.id } })))
      await db.taskBoardStatus.create({
        data: {
          boardId: board.id,
          name: "Ready",
          color: "#aaaaaa",
          position: 0,
        },
      });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        PrismaModule,
        StorageModule,
        SessionsModule,
      ],
      controllers: [EmployeesController],
      providers: [
        EmployeesService,
        EmployeeWorker,
        EmployeeModel,
        PermissionsGuard,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(ProboxAiRunner)
      .useValue(runner)
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: any) {
          const req = ctx.switchToHttp().getRequest();
          req.user = {
            workspaceId,
            id: req.headers["x-peer"] ? peer : owner,
            permissions: grants,
            type: "access",
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL = app
      .get(ModelCatalogService)
      .resolve("openai", undefined, undefined).effectiveModel;
    worker = app.get(EmployeeWorker);
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: 0 })
      .expect(200);
  }, 60000);
  afterAll(async () => {
    release?.();
    await app?.close();
    await db.$disconnect();
    if (model) await new Promise<void>((ok) => model.close(() => ok()));
    for (const [k, v] of Object.entries({
      PROBOXAI_EMPLOYEE_MODEL_URL: env.url,
      PROBOXAI_EMPLOYEE_PLANNER_MODEL: env.model,
    }))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  it("publishes the keyed intake and inbox contracts in OpenAPI", () => {
    const spec = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle("Employee fixture")
        .setVersion("1")
        .build(),
    );
    expect(spec.components?.schemas?.EmployeeMessageDto).toMatchObject({
      required: expect.arrayContaining(["requestId", "text"]),
      properties: { replyToId: { format: "uuid" } },
    });
    expect(
      spec.paths["/projects/{projectId}/employee"]?.get?.responses["200"],
    ).toMatchObject({
      content: {
        "application/json": {
          schema: {
            oneOf: [
              {
                properties: {
                  messages: { type: "array" },
                  runs: { type: "array" },
                },
              },
              { properties: { unchanged: { type: "boolean" } } },
            ],
          },
        },
      },
    });
  });
  it("deduplicates concurrent intake; executes independent branches, reviews exact shared content, and produces real artifacts", async () => {
    plan = {
      steps: [
        fixtureStep("analysis", "contract"),
        fixtureStep("draft", "spec", ["contract"]),
        fixtureStep("task", "review", ["contract"]),
        fixtureStep("question", "pricing", [], "Are existing quotes frozen?"),
      ],
    };
    const dto = { requestId: uuid(), text: "Plan a synthetic pricing handoff" };
    const [a, b] = await Promise.all([
      api()
        .post(root + "/messages")
        .send(dto)
        .expect(201),
      api()
        .post(root + "/messages")
        .send(dto)
        .expect(201),
    ]);
    expect(a.body).toEqual(b.body);
    await api()
      .post(root + "/messages")
      .send({ ...dto, text: "changed" })
      .expect(409);
    await api()
      .post(root + "/messages")
      .send({ ...dto, ownerId: peer })
      .expect(400);
    await drain();
    let run = (await api().get(root).expect(200)).body.runs.find(
      (r: any) => r.id === a.body.runId,
    );
    expect(run.status).toBe("waiting");
    expect(run.work.find((s: any) => s.key === "spec").href).toContain(
      "spaces?draft=",
    );
    const q = run.work.find((s: any) => s.kind === "question"),
      task = run.work.find((s: any) => s.kind === "task");
    expect(task.state).toBe("review");
    expect(await db.task.count({ where: { employeeAuthorName: "Mira" } })).toBe(
      0,
    );
    await api()
      .post(root + "/work/" + q.id + "/decisions")
      .send({
        decision: "answer",
        answer: "Confirmed quotes keep their price.",
        expectedRevision: 1,
        expectedFence: q.fence,
      })
      .expect(201);
    const approval = {
      decision: "approve",
      expectedRevision: 1,
      expectedFence: task.fence,
    };
    const decisions = await Promise.all([
      api()
        .post(root + "/work/" + task.id + "/decisions")
        .send(approval),
      api()
        .post(root + "/work/" + task.id + "/decisions")
        .send(approval),
    ]);
    expect(decisions.map((x) => x.status).sort()).toEqual([201, 409]);
    await drain();
    run = (await api().get(root).expect(200)).body.runs.find(
      (r: any) => r.id === a.body.runId,
    );
    expect(run.status).toBe("completed");
    expect(run.work.find((s: any) => s.kind === "task").href).toContain(
      "tasks?task=",
    );
    expect(await db.task.count({ where: { employeeAuthorName: "Mira" } })).toBe(
      1,
    );
    expect(
      await db.articleDraftRevision.count({
        where: { employeeAuthorName: "Mira" },
      }),
    ).toBe(1);
    const taskId = (
      await db.task.findFirstOrThrow({ where: { employeeAuthorName: "Mira" } })
    ).id;
    expect(
      (
        await api()
          .get(root + "/search")
          .query({ q: taskId })
          .expect(200)
      ).body.items[0].id,
    ).toBe(taskId);
    expect(
      (
        await api()
          .get(root + "/search")
          .query({ q: "tasdiqlangan narx", type: "message" })
          .expect(200)
      ).body.items.some((s: any) => s.excerpt.includes("Confirmed quotes")),
    ).toBe(true);
    await api()
      .get(root + "/messages/" + a.body.messageId)
      .set("x-peer", "1")
      .expect(404);
    expect((await api().get(root).set("x-peer", "1")).body.employee).toBeNull();
  });
  it("uses the exact old reply, starts an unrelated topic lean, and pins an anchor in a long conversation", async () => {
    plan = { answer: "Source-aware response." };
    const a = await brief("Midnight release note");
    await drain();
    await db.employeeMessage.update({
      where: { id: a.messageId },
      data: { createdAt: new Date("2024-01-01") },
    });
    const independent = await brief("Prepare a new design review");
    await drain();
    expect(independent.topicId).not.toBe(a.topicId);
    expect(captures.at(-1)?.topic.some((x) => x.id === a.messageId)).toBe(
      false,
    );
    await db.employeeMessage.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        topicId: a.topicId,
        role: "owner",
        text: "Earlier discussion " + i + " " + "x".repeat(1400),
        authorName: "Owner",
        requestKey: uuid(),
      })),
    });
    const reply = await brief("What did we decide?", {
      replyToId: a.messageId,
    });
    expect(reply.topicId).toBe(a.topicId);
    const context = await db.$transaction(async (tx) =>
      topicContext(
        tx,
        await tx.employeeRun.findUniqueOrThrow({ where: { id: reply.runId } }),
      ),
    );
    expect(context.some((m) => m.id === a.messageId)).toBe(true);
    expect(context.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(
      22000,
    );
    await drain();
  });
  it("fences late provider results on pause and recovers after the owner resumes", async () => {
    plan = { answer: "A single fenced answer." };
    const r = await brief("hold at provider");
    const started = new Promise<void>((ok) => {
      entered = ok;
    });
    const inFlight = worker.one();
    await started;
    const current = (await api().get(root)).body.employee;
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: current.revision, paused: true })
      .expect(200);
    release!();
    await inFlight;
    expect(
      await db.employeeMessage.count({
        where: { replyToId: r.messageId, role: "employee" },
      }),
    ).toBe(0);
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: current.revision + 1 })
      .expect(200);
    await drain();
    expect(
      await db.employeeMessage.count({
        where: { replyToId: r.messageId, role: "employee" },
      }),
    ).toBe(1);
  });
  it("invalidates affected work and descendants while retaining an unrelated receipt", async () => {
    plan = {
      steps: [
        fixtureStep("analysis", "design"),
        fixtureStep("question", "rule"),
        fixtureStep("draft", "contract", ["rule"]),
      ],
    };
    const first = await brief("Plan draft and a pricing decision");
    await drain();
    const design = await db.employeeWork.findFirstOrThrow({
      where: { runId: first.runId, key: "design" },
    });
    const second = await brief("Confirmed quotes never change", {
      reviseRunId: first.runId,
      expectedRevision: 1,
      impactKeys: ["rule"],
    });
    await drain();
    expect(second.revision).toBe(2);
    const retained = await db.employeeWork.findUniqueOrThrow({
      where: { id: design.id },
    });
    expect(retained.runId).toBe(second.runId);
    expect(retained.digest).toBe(design.digest);
    const old = await db.employeeWork.findFirstOrThrow({
      where: { runId: first.runId, key: "rule" },
    });
    await api()
      .post(root + "/work/" + old.id + "/decisions")
      .send({
        decision: "answer",
        answer: "stale",
        expectedRevision: 1,
        expectedFence: old.fence,
      })
      .expect(409);
    await api()
      .post(root + "/runs/" + second.runId + "/control")
      .send({ action: "cancel", expectedRevision: 2 })
      .expect(201);
  });
  it("finds the local-night decision, revalidates linked evidence and fences an expired queue claimant", async () => {
    const old = await db.employeeMessage.findFirstOrThrow({
      where: { role: "decision" },
    });
    await db.$executeRaw`UPDATE "EmployeeMessage" SET "createdAt"=(((clock_timestamp() AT TIME ZONE 'Asia/Tashkent')::date-1+time '22:00') AT TIME ZONE 'Asia/Tashkent') WHERE id=${old.id}`;
    const recall = await brief("What did we decide last night?", {
      timezone: "Asia/Tashkent",
    });
    const search = await db.employeeWork.findFirstOrThrow({
      where: { runId: recall.runId, key: "recall" },
    });
    await db.employeeWork.update({
      where: { id: search.id },
      data: { state: "leased", fence: 6, leaseUntil: new Date(0) },
    });
    await drain();
    const sources = (await api().get(root).expect(200)).body.messages.find(
      (m: any) => m.replyToId === recall.messageId && m.sources?.length,
    )?.sources;
    expect(
      sources.some(
        (s: any) => s.id === old.id && s.href.includes("message=" + old.id),
      ),
    ).toBe(true);
    const newest = await db.employeeWork.findUniqueOrThrow({
      where: { id: search.id },
    });
    expect(newest.fence).toBe(7);
    await db.employeeMessage.delete({ where: { id: old.id } });
    const view = (await api().get(root)).body;
    expect(view.runs.find((r: any) => r.id === recall.runId).status).toBe(
      "stale",
    );
    expect(
      view.messages.some(
        (m: any) =>
          m.replyToId === recall.messageId && m.text === "Source unavailable",
      ),
    ).toBe(true);
  });
  it("shares evidence reads across the inbox without trusting a different version or dropping older results", async () => {
    const employee = (await api().get(root).expect(200)).body.employee;
    const topic = await db.employeeTopic.create({
      data: { employeeId: employee.id, title: "Synthetic evidence history" },
    });
    try {
      const rows = Array.from({ length: 11 }, () => ({
        id: uuid(),
        topicId: topic.id,
        requestKey: uuid(),
        role: "owner",
        authorName: "Fixture",
        text: "Synthetic brief",
      }));
      await db.employeeMessage.createMany({ data: rows });
      const original = await db.employeeMessage.findUniqueOrThrow({
        where: { id: rows[0]!.id },
      });
      const runs = rows.map((m, index) => ({
        id: uuid(),
        topicId: topic.id,
        messageId: m.id,
        initiativeId: uuid(),
        revision: 1,
        policyRevision: employee.revision,
        limit: 12,
        status: "completed",
        createdAt: new Date(Date.now() - (11 - index) * 1000),
      }));
      await db.employeeRun.createMany({ data: runs });
      const results = runs.map((r, index) => ({
        id: uuid(),
        runId: r.id,
        key: "report",
        kind: "analysis",
        title: "Synthetic report",
        state: "done",
        instruction: "Summarize",
        result: "Report " + index,
        sourceRefs: [
          {
            type: "message",
            id: original.id,
            version: index === 10 ? "obsolete" : String(original.sequence),
          },
        ],
      }));
      await db.employeeWork.createMany({ data: results });
      const replies = results.map((w) => ({
        id: uuid(),
        topicId: topic.id,
        requestKey: uuid(),
        role: "employee",
        authorName: "Fixture",
        text: "Receipt",
        resultWorkId: w.id,
      }));
      await db.employeeMessage.createMany({ data: replies });
      const snapshot = (await api().get(root).expect(200)).body;
      expect(snapshot.runs.some((r: any) => r.id === runs[0]!.id)).toBe(false);
      const findReply = (i: number) =>
        snapshot.messages.find((m: any) => m.id === replies[i]!.id);
      expect(findReply(0)).toMatchObject({
        text: "Report 0",
        sources: [{ id: original.id }],
      });
      expect(findReply(9)).toMatchObject({
        text: "Report 9",
        sources: [{ id: original.id }],
      });
      expect(findReply(10)).toMatchObject({
        text: "Source unavailable",
        sources: [],
      });
    } finally {
      await db.employeeTopic.delete({ where: { id: topic.id } });
    }
  });
  it("transmits only an unchanged receipt on a matching reauthorized read", async () => {
    const initial = await api().get(root).expect(200);
    const version = initial.body.version;
    const again = await api()
      .get(root)
      .query({ sinceVersion: version })
      .expect(200);
    expect(again.body).toEqual({ version, unchanged: true });
    expect(again.text.length * 10).toBeLessThan(initial.text.length);
    const other = await api()
      .get(root)
      .set("x-peer", "1")
      .query({ sinceVersion: version })
      .expect(200);
    expect(other.body.unchanged).toBeUndefined();
    expect(other.body.messages).toEqual([]);
  });
  it("keeps running across legacy employee and installation ceilings", async () => {
    plan = { answer: "Delivery is independent of call counters." };
    const current = (await api().get(root).expect(200)).body.employee;
    expect(current).toMatchObject({ maxCalls: 0, dailyCalls: 0 });
    await db.projectEmployee.update({
      where: { id: current.id },
      data: {
        budgetDay: new Date().toISOString().slice(0, 10),
        spentToday: 100000,
      },
    });
    process.env.PROBOXAI_EMPLOYEE_WORKSPACE_DAILY_CALLS = "1";
    try {
      const item = await brief("Cross legacy quotas");
      await db.employeeRun.update({
        where: { id: item.runId },
        data: { calls: 100, limit: 1 },
      });
      await drain();
      expect(
        await db.employeeRun.findUnique({ where: { id: item.runId } }),
      ).toMatchObject({ status: "completed", calls: 101 });
    } finally {
      delete process.env.PROBOXAI_EMPLOYEE_WORKSPACE_DAILY_CALLS;
    }
  });
  it("denies unmandated work without blocking independent specialist reservations", async () => {
    let settingsView = (await api().get(root)).body.employee;
    await api()
      .put(root)
      .send({
        ...settings,
        capabilities: ["analysis"],
        maxCalls: 2,
        expectedRevision: settingsView.revision,
      })
      .expect(200);
    plan = {
      steps: [
        fixtureStep("analysis", "a"),
        fixtureStep("analysis", "b"),
        fixtureStep("draft", "forbidden"),
      ],
    };
    const input = await brief("Bounded fan-out fixture");
    await drain();
    const work = await db.employeeWork.findMany({
      where: { runId: input.runId },
    });
    expect(
      work.filter((s) => s.kind === "analysis" && s.state === "done"),
    ).toHaveLength(2);
    expect(work.some((s) => s.result === "CALL_BUDGET_EXHAUSTED")).toBe(false);
    expect(work.find((s) => s.key === "forbidden")?.state).toBe("denied");
    await api()
      .post(root + "/runs/" + input.runId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    settingsView = (await api().get(root)).body.employee;
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: settingsView.revision })
      .expect(200);
  });
  it("binds design review to the owner's exact Figma frame and version", async () => {
    const current = (await api().get(root)).body.employee;
    await api()
      .put(root)
      .send({
        ...settings,
        capabilities: [...settings.capabilities, "design_review"],
        expectedRevision: current.revision,
      })
      .expect(200);
    const url =
      "https://www.figma.com/design/FixtureXYZ/Test?node-id=1-2&version-id=123";
    plan = {
      steps: [{ ...fixtureStep("design_review", "screen"), target: { url } }],
    };
    const refused = await brief("Review a design without a supplied link");
    await drain();
    expect(
      (
        await db.employeeWork.findFirstOrThrow({
          where: { runId: refused.runId, kind: "design_review" },
        })
      ).result,
    ).toBe("OWNER_DESIGN_LINK_REQUIRED");
    const allowed = await brief("Review this exact frame " + url);
    await drain();
    const gate = await db.employeeWork.findFirstOrThrow({
      where: { runId: allowed.runId, kind: "design_review" },
    });
    expect(gate.state).toBe("review");
    expect(designTarget(gate.target).url).toContain("version-id=123");
    await api()
      .post(root + "/work/" + gate.id + "/decisions")
      .send({
        decision: "approve",
        expectedRevision: 1,
        expectedFence: gate.fence,
      })
      .expect(201);
    expect(
      (await db.employeeRun.findUniqueOrThrow({ where: { id: allowed.runId } }))
        .status,
    ).toBe("completed");
    expect(() =>
      designTarget({
        url: "https://example.com/design/FixtureXYZ/?node-id=1-2&version-id=123",
      }),
    ).toThrow();
  });
  it("launches two real managed Session records through native dispatch and gates delivery on verified checkpoints", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    for (const key of [
      "sessions.create",
      "sessions.manage",
      "sessions.read",
      "projects.files.read",
      "projects.files.write",
    ]) {
      await db.permission.upsert({
        where: { key },
        create: {
          key,
          name: key,
          category: "Fixture",
          description: "Synthetic",
        },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId: role.id, permissionKey: key },
      });
    }
    const initial = (await api().get(root)).body.employee;
    const container = new PluginWorker().command(
      { projectId: p, userId: owner },
      ["app-server"],
      {
        employee: {
          image: process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE!,
          network: "employee-fixture",
        },
      },
    );
    expect(container.args).toEqual(
      expect.arrayContaining([
        "--read-only",
        "--cap-drop=ALL",
        "employee-fixture",
        "--memory",
        "1g",
      ]),
    );
    expect(
      container.args.some(
        (arg) => arg.includes("type=volume") || arg.includes("API_KEY"),
      ),
    ).toBe(false);
    await api()
      .put(root)
      .send({
        ...settings,
        capabilities: [...settings.capabilities, "session"],
        expectedRevision: initial.revision,
      })
      .expect(200);
    const task = await db.task.findFirstOrThrow({
      where: { employeeAuthorName: "Mira" },
    });
    await db.libraryEntry.create({
      data: {
        id: p,
        projectId: p,
        kind: "root",
        name: "Marketing",
        nameKey: "marketing",
        ownerId: owner,
      },
    });
    const jobs = await Promise.all(
      ["CRM QA", "Mobile QA"].map((name) =>
        db.libraryEntry.create({
          data: {
            name,
            nameKey: name.toLowerCase(),
            kind: "job",
            parentId: p,
            ancestors: [p],
            ownerId: owner,
            projectId: p,
          },
        }),
      ),
    );
    plan = {
      steps: jobs.map((j, i) => ({
        ...fixtureStep(
          "session",
          "review" + i,
          [],
          "Inspect the synthetic acceptance criteria.",
        ),
        target: { jobId: j.id, taskId: task.id, inputRevisionIds: [] },
      })),
    };
    const launchErrors: string[] = [];
    const service = app.get(SessionsService),
      start = service.startEmployeeSession.bind(service);
    const probe = jest
      .spyOn(service, "startEmployeeSession")
      .mockImplementation(async (...args) => {
        try {
          return await start(...args);
        } catch (err) {
          launchErrors.push(err instanceof Error ? err.message : String(err));
          throw err;
        }
      });
    const submission = await brief("Coordinate both managed reviews.");
    await drain();
    const steps = await db.employeeWork.findMany({
      where: { runId: submission.runId, kind: "session" },
    });
    expect(steps).toHaveLength(2);
    for (const w of steps)
      await api()
        .post(root + "/work/" + w.id + "/decisions")
        .send({
          decision: "approve",
          expectedRevision: 1,
          expectedFence: w.fence,
        })
        .expect(201);
    await drain();
    for (
      let i = 0;
      i < 80 &&
      (await db.proboxAiSession.count({
        where: {
          employeeWorkId: { in: steps.map((w) => w.id) },
          status: "COMPLETED",
        },
      })) < 2;
      i++
    )
      await delay(125);
    probe.mockRestore();
    expect(launchErrors).toEqual([]);
    const native = await db.proboxAiSession.findMany({
      where: { employeeWorkId: { in: steps.map((w) => w.id) } },
      include: { libraryBinding: true },
    });
    expect(native.map((s) => [s.status, s.recoveryReason])).toEqual([
      ["COMPLETED", null],
      ["COMPLETED", null],
    ]);
    expect(starts).toHaveLength(2);
    expect(
      starts.every(
        (s) =>
          s.employeeExecution &&
          s.managedWorkspaceId &&
          !s.pluginActor &&
          !s.imageEditorActor,
      ),
    ).toBe(true);
    for (const s of native)
      expect(s.libraryBinding?.checkpoint).toMatchObject({ files: 1 });
    await db.employeeWork.updateMany({
      where: { runId: submission.runId, kind: "session" },
      data: { dueAt: new Date(0) },
    });
    await drain();
    for (const w of await db.employeeWork.findMany({
      where: { runId: submission.runId, kind: "session" },
    })) {
      expect(w.result).toBe("VERIFY_SESSION_CHECKPOINT");
      await api()
        .post(root + "/work/" + w.id + "/decisions")
        .send({
          decision: "approve",
          expectedRevision: 1,
          expectedFence: w.fence,
        })
        .expect(201);
    }
    await drain();
    expect(
      (
        await db.employeeRun.findUniqueOrThrow({
          where: { id: submission.runId },
        })
      ).status,
    ).toBe("completed");
  });
  it("retries beyond three attempts with backoff and preserves the completed plan", async () => {
    plan = { steps: [fixtureStep("analysis", "independent")] };
    const run = await brief("Recover independently");
    await worker.one();
    const transport = jest.spyOn(global, "fetch");
    try {
      for (let i = 1; i <= 4; i++) {
        transport.mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { "retry-after": "65" } }),
        );
        await worker.one();
        const step = await db.employeeWork.findFirstOrThrow({
          where: { runId: run.runId, kind: "analysis" },
        });
        expect(step).toMatchObject({
          state: "queued",
          result: "MODEL_RATE_LIMITED",
          attempts: i,
        });
        expect(step.dueAt.getTime()).toBeGreaterThan(Date.now() + 60000);
        expect(await worker.one()).toBe(false);
        await db.employeeWork.update({
          where: { id: step.id },
          data: { dueAt: new Date(0) },
        });
      }
    } finally {
      transport.mockRestore();
    }
    await drain();
    expect(
      await db.employeeRun.findUnique({ where: { id: run.runId } }),
    ).toMatchObject({ status: "completed", calls: 6 });
    expect(
      await db.employeeMessage.count({ where: { replyToId: run.messageId } }),
    ).toBe(1);
  });
  it("uses a scoped Image Editor Session and delivers the reviewed PNG exactly once", async () => {
    const plugin = await db.projectPlugin.create({
      data: {
        projectId: p,
        selector: "image-editor@image-editor-local",
        version: "1",
        inventory: {
          digest: "test-image",
          dependencies: [{ name: "image-editor", kind: "none" }],
        },
        approvals: [
          { server: "image-editor", tool: "image_search", mode: "deny" },
        ],
      },
    });
    const storage = app.get(LibraryStorage);
    const objects = new Map<string, Buffer>();
    const create = jest
      .spyOn(storage, "createVerified")
      .mockImplementation(async (key, bytes) => {
        objects.set(key, bytes);
      });
    const verified = jest
      .spyOn(storage, "verified")
      .mockImplementation(async (key) => Buffer.from(objects.get(key)!));
    const jobs = await db.libraryEntry.count({
      where: { projectId: p, kind: "job" },
    });
    const sessionSteps = {
      steps: [
        {
          ...fixtureStep("session", "poster"),
          target: {
            plugin: "image-editor",
            taskId: "new",
            jobId: "new",
            inputRevisionIds: [],
          },
        },
      ],
    };
    plan = sessionSteps;
    const originalExecutor = process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE;
    try {
      delete process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE;
      const run = await brief("Export a synthetic poster PNG");
      await drain();
      const readStep = () =>
        db.employeeWork.findFirstOrThrow({
          where: { runId: run.runId, kind: "session" },
        });
      const waiting = await readStep();
      expect(waiting).toMatchObject({
        state: "queued",
        result: "EMPLOYEE_EXECUTOR_UNAVAILABLE",
        attempts: 0,
      });
      expect(captures.at(-1)).toMatchObject({
        sessionTools: [{ tool: "image-editor", disabled: ["image_search"] }],
      });
      process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE = originalExecutor;
      await db.employeeWork.update({
        where: { id: waiting.id },
        data: { dueAt: new Date(0) },
      });
      await drain();
      const pending = await readStep();
      expect(pending.state).toBe("review");
      const approve = (expectedFence: number) =>
        api()
          .post(root + "/work/" + pending.id + "/decisions")
          .send({ decision: "approve", expectedRevision: 1, expectedFence });
      await db.projectPlugin.update({
        where: { id: plugin.id },
        data: { approvals: [{ server: "image-editor", mode: "deny" }] },
      });
      await approve(pending.fence).expect(403);
      expect(
        await db.libraryEntry.count({ where: { projectId: p, kind: "job" } }),
      ).toBe(jobs);
      await db.projectPlugin.update({
        where: { id: plugin.id },
        data: { approvals: plugin.approvals! },
      });
      await approve(pending.fence).expect(201);
      let name = mediaFile("image-editor", pending.id);
      simulateChild = async (opts) => {
        expect(opts.pluginActor).toBeUndefined();
        expect(opts.employeeTool?.tool).toBe("image-editor");
        expect(opts.prompt).toContain(name);
        const args = employeeToolConfig(opts.employeeTool!).join(" ");
        expect(args).toContain("image-editor-mcp");
        expect(args).toContain("image_search");
        expect(args).not.toContain("API_KEY");
        await writeFile(
          join(opts.cwd, name),
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
          ),
        );
      };
      await drain();
      for (
        let i = 0;
        i < 80 &&
        !(await db.proboxAiSession.count({
          where: { employeeWorkId: pending.id, status: "COMPLETED" },
        }));
        i++
      )
        await delay(100);
      await drain();
      const review = await readStep();
      expect(review).toMatchObject({
        state: "review",
        result: "VERIFY_SESSION_CHECKPOINT",
      });
      expect(objects.size).toBe(0);
      await approve(review.fence).expect(201);
      await approve(review.fence).expect(409);
      await drain();
      expect(await readStep()).toMatchObject({ state: "done", result: name });
      const view = (await api().get(root).expect(200)).body;
      expect(view.messages.find((m: any) => m.text === name).sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "file", title: name }),
        ]),
      );
      expect(
        await db.libraryRevision.count({
          where: { sessionId: review.artifactId },
        }),
      ).toBe(1);
      const setAutonomous = async (autonomous: boolean) => {
        const { employee } = (await api().get(root).expect(200)).body;
        await api()
          .put(root)
          .send({
            ...settings,
            capabilities: employee.capabilities,
            autonomous,
            expectedRevision: employee.revision,
          })
          .expect(200);
      };
      await setAutonomous(true);
      try {
        const next = await brief("Create a second PNG unattended");
        await worker.one();
        const automatic = await db.employeeWork.findFirstOrThrow({
          where: { runId: next.runId, kind: "session" },
        });
        name = mediaFile("image-editor", automatic.id);
        await drain();
        for (
          let i = 0;
          i < 80 &&
          !(await db.proboxAiSession.count({
            where: { employeeWorkId: automatic.id, status: "COMPLETED" },
          }));
          i++
        )
          await delay(100);
        await drain();
        expect(
          await db.employeeWork.findUnique({ where: { id: automatic.id } }),
        ).toMatchObject({
          state: "done",
          decision: "delegated",
          reviewerId: view.employee.id,
          result: name,
        });
        expect(
          await db.employeeMessage.count({
            where: { replyToId: next.messageId },
          }),
        ).toBe(1);
        expect(
          await db.libraryRevision.count({ where: { requestedName: name } }),
        ).toBe(1);
        const initialEnv = process.env;
        try {
          // An existing queued image assignment must be claimable after an
          // operator activates the local worker, without replanning it.
          process.env = { ...initialEnv };
          delete process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE;
          const resume = await brief("Resume the queued Image Editor poster");
          await drain();
          const pendingImage = await db.employeeWork.findFirstOrThrow({
            where: { runId: resume.runId, kind: "session" },
          });
          expect(pendingImage.result).toBe("EMPLOYEE_EXECUTOR_UNAVAILABLE");
          name = mediaFile("image-editor", pendingImage.id);
          delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
          delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
          const image = "sha256:" + "a".repeat(64);
          Object.assign(process.env, {
            ANTHROPIC_API_KEY: "synthetic-claude",
            PROBOXAI_EMPLOYEE_IMAGE_WORKER: image,
            PROBOXAI_PLUGIN_IMAGE: image,
            PROBOXAI_PLUGIN_DOCKER_HOST: "unix:///run/user/1111/docker.sock",
          });
          const route = { providerId: "anthropic", id: "claude-sonnet-5-5" };
          await db.managedModel.upsert({
            where: { providerId_id: route },
            create: {
              ...route,
              displayName: "Fixture Sonnet",
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: ["high"],
              maxOutputTokens: 16000,
            },
            update: {},
          });
          await db.projectEmployee.update({
            where: { id: view.employee.id },
            data: {
              plannerModel: "anthropic:claude-opus-5-5",
              workerModel: "anthropic:claude-sonnet-5-5",
            },
          });
          expect(
            (await api().get(root).expect(200)).body.runtime,
          ).toMatchObject({ sessions: false, imageSessions: true });
          const output = simulateChild!;
          simulateChild = async (opts, emit) => {
            expect(opts.providerId).toBe("anthropic");
            expect(opts.model).toBe("claude-sonnet-5-5");
            expect(opts.employeeImage?.workId).toBe(pendingImage.id);
            expect(await opts.employeeImage!.beforeRequest(false)).toBe(true);
            expect(await opts.employeeImage!.beforeRequest(true)).toBe(true);
            await output(opts, emit);
          };
          await db.employeeWork.update({
            where: { id: pendingImage.id },
            data: { dueAt: new Date(0) },
          });
          await drain();
          for (
            let i = 0;
            i < 100 &&
            !(await db.proboxAiSession.count({
              where: { employeeWorkId: pendingImage.id, status: "COMPLETED" },
            }));
            i++
          )
            await delay(100);
          await drain();
          expect(
            await db.employeeWork.findUnique({
              where: { id: pendingImage.id },
            }),
          ).toMatchObject({
            state: "done",
            result: name,
            model: "anthropic:claude-sonnet-5-5",
          });
          expect(
            await db.employeeRun.findUnique({ where: { id: resume.runId } }),
          ).toMatchObject({ status: "completed", calls: 3 });
          expect(
            await db.libraryRevision.count({ where: { requestedName: name } }),
          ).toBe(1);
        } finally {
          process.env = initialEnv;
          await db.projectEmployee.update({
            where: { id: view.employee.id },
            data: { plannerModel: null, workerModel: null },
          });
        }
        plan = { steps: [fixtureStep("task", "handoff")] };
        const handoff = await brief("Create the delegated task");
        await drain();
        const assigned = await db.employeeWork.findFirstOrThrow({
          where: { runId: handoff.runId, kind: "task" },
        });
        expect(assigned).toMatchObject({
          state: "done",
          decision: "delegated",
          reviewerId: view.employee.id,
          attempts: 1,
        });
        expect(
          await db.task.findUnique({ where: { id: assigned.artifactId! } }),
        ).toMatchObject({ employeeAuthorId: view.employee.id });
      } finally {
        await setAutonomous(false);
      }
    } finally {
      process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE = originalExecutor;
      simulateChild = undefined;
      create.mockRestore();
      verified.mockRestore();
      await db.projectPlugin.delete({ where: { id: plugin.id } });
    }
  }, 45000);
  it("routes a known answer, denies escalation, escalates an unknown question, and steers the exact live turn once", async () => {
    const task = await db.task.findFirstOrThrow({
        where: { employeeAuthorName: "Mira" },
      }),
      job = await db.libraryEntry.findFirstOrThrow({
        where: { projectId: p, kind: "job" },
      });
    plan = {
      steps: [
        fixtureStep("question", "format", [], "Which format?"),
        {
          ...fixtureStep("session", "specialist", ["format"]),
          target: { taskId: task.id, jobId: job.id, inputRevisionIds: [] },
        },
      ],
    };
    const a = await brief("Supervise a managed specialist");
    await drain();
    const question = await db.employeeWork.findFirstOrThrow({
      where: { runId: a.runId, kind: "question" },
    });
    await api()
      .post(root + "/work/" + question.id + "/decisions")
      .send({
        expectedRevision: 1,
        expectedFence: question.fence,
        decision: "answer",
        answer: "Markdown",
      })
      .expect(201);
    await drain();
    const sessionStep = await db.employeeWork.findFirstOrThrow({
      where: { runId: a.runId, kind: "session" },
    });
    let ready!: () => void, finish!: () => void;
    const captured = new Promise<void>((r) => (ready = r)),
      finished = new Promise<void>((r) => (finish = r));
    const replies: unknown[] = [],
      steers: string[] = [];
    let ids: { session: string; turn: string } | undefined;
    simulateChild = async (opts, emit) => {
      const native = uuid(),
        thread = uuid(),
        expiration = new Date(Date.now() + 60000).toISOString();
      ids = { session: opts.sessionId, turn: opts.turnId! };
      const pending: Interaction[] = [
        {
          id: uuid(),
          kind: "question",
          threadId: thread,
          turnId: native,
          expiresAt: expiration,
          questions: [{ id: "format", question: "Which format?", options: [] }],
        },
        {
          id: uuid(),
          kind: "command",
          threadId: thread,
          turnId: native,
          expiresAt: expiration,
          summary: "Permission escalation outside the assignment",
          canApprove: false,
        },
        {
          id: uuid(),
          kind: "question",
          threadId: thread,
          turnId: native,
          expiresAt: expiration,
          questions: [
            {
              id: "policy",
              question: "Which synthetic policy applies?",
              options: [],
            },
          ],
        },
      ];
      connections.set(opts.sessionId, {
        getInteractions: () => pending,
        reply: (id, response) => {
          const i = pending.findIndex((q) => q.id === id);
          if (i < 0) return false;
          pending.splice(i, 1);
          replies.push(response);
          return true;
        },
        steer: (text, _key, _files, expected) => {
          if (expected !== native) return null;
          steers.push(text);
          return Promise.resolve({});
        },
      });
      await emit({
        type: "turn.started",
        payload: { codexTurnId: native },
        rawLine: "",
      });
      for (const it of pending)
        await emit({
          type: "interaction.requested",
          payload: { ...it },
          rawLine: "",
        });
      ready();
      await finished;
    };
    try {
      await api()
        .post(root + "/work/" + sessionStep.id + "/decisions")
        .send({
          expectedRevision: 1,
          expectedFence: sessionStep.fence,
          decision: "approve",
        })
        .expect(201);
      await drain();
      await captured;
      const pending = await db.employeeInteraction.findFirstOrThrow({
        where: { workId: sessionStep.id, state: "pending" },
      });
      await api()
        .post(root + "/interactions/" + pending.id + "/answer")
        .send({
          expectedRevision: 1,
          expectedVersion: pending.version,
          answers: { policy: "Synthetic B" },
        })
        .expect(201);
      const service = app.get(SessionsService);
      for (let i = 0; i < 3; i++)
        await service["renewLease"](ids!.session, ids!.turn);
      expect(replies).toEqual(
        expect.arrayContaining([
          { answers: { format: "Markdown" } },
          { decision: "decline" },
          { answers: { policy: "Synthetic B" } },
        ]),
      );
      const revised = await brief(
        "Existing confirmed quotes keep their price.",
        {
          reviseRunId: a.runId,
          expectedRevision: 1,
          impactKeys: ["specialist"],
        },
      );
      await service["renewLease"](ids!.session, ids!.turn);
      await service["renewLease"](ids!.session, ids!.turn);
      expect(steers).toEqual(["Existing confirmed quotes keep their price."]);
      const receipt = await db.employeeInteraction.findFirstOrThrow({
        where: { workId: sessionStep.id, kind: "steer" },
      });
      expect(receipt).toMatchObject({
        revision: 2,
        state: "acknowledged",
        turnId: ids!.turn,
      });
      finish();
      for (
        let i = 0;
        i < 80 &&
        (
          await db.proboxAiSession.findUniqueOrThrow({
            where: { id: ids!.session },
          })
        ).status !== "COMPLETED";
        i++
      )
        await delay(100);
      await db.employeeWork.update({
        where: { id: sessionStep.id },
        data: { dueAt: new Date(0) },
      });
      await drain();
      const w = await db.employeeWork.findUniqueOrThrow({
        where: { id: sessionStep.id },
      });
      expect(w).toMatchObject({
        runId: revised.runId,
        result: "VERIFY_SESSION_CHECKPOINT",
        state: "review",
      });
      await api()
        .post(root + "/work/" + w.id + "/decisions")
        .send({
          expectedRevision: 2,
          expectedFence: w.fence,
          decision: "approve",
        })
        .expect(201);
      await drain();
      expect(
        (
          await db.employeeRun.findUniqueOrThrow({
            where: { id: revised.runId },
          })
        ).status,
      ).toBe("completed");
    } finally {
      simulateChild = undefined;
      finish();
      connections.clear();
    }
  }, 45000);
  async function withWorker(
    check: (child: ReturnType<typeof spawn>) => Promise<void>,
  ) {
    const child = spawn(
      process.execPath,
      [
        "-r",
        "ts-node/register/transpile-only",
        "src/employees/employee-worker.main.ts",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          NODE_ENV: "development",
          PROBOXAI_EMPLOYEE_WORKER: "on",
        },
      },
    );
    const exit = new Promise<void>((ok, fail) => {
      child.once("exit", () => ok());
      child.once("error", fail);
    });
    try {
      await check(child);
    } finally {
      child.kill("SIGTERM");
      await exit;
    }
  }
  (process.env.EMPLOYEE_BENCHMARK ? it : it.skip)(
    "measures standalone worker delivery with a loopback gateway",
    async () => {
      async function deliver(text: string) {
        const start = performance.now();
        const item = await brief(text);
        while (performance.now() - start < 25000) {
          const run = await db.employeeRun.findUniqueOrThrow({
            where: { id: item.runId },
          });
          if (run.status === "completed")
            return {
              ms: Math.round(performance.now() - start),
              calls: run.calls,
            };
          expect(["queued", "running"]).toContain(run.status);
          await delay(10);
        }
        throw new Error("Employee benchmark timed out");
      }
      await withWorker(async () => {
        plan = { answer: "Ready" };
        await deliver("Warm up");
        plan = {
          steps: [
            fixtureStep("analysis", "first"),
            fixtureStep("analysis", "second", ["first"]),
            fixtureStep("analysis", "third", ["second"]),
          ],
        };
        const samples = [];
        for (let i = 0; i < 3; i++)
          samples.push(await deliver("Sequential analysis " + i));
        expect(samples.map((s) => s.calls)).toEqual([5, 5, 5]);
        console.info(
          "Employee benchmark (HTTP intake to persisted completion)",
          samples,
        );
      });
    },
    105000,
  );
  it("completes an admitted brief in a separate worker process with no browser connection", async () => {
    plan = { answer: "Offline handoff completed." };
    const item = await brief("Continue after disconnect");
    await withWorker(async (child) => {
      for (let i = 0; i < 200; i++) {
        if (
          await db.employeeMessage.count({
            where: {
              replyToId: item.messageId,
              text: "Offline handoff completed.",
            },
          })
        )
          break;
        if (child.exitCode !== null)
          throw new Error("Dedicated worker exited before delivery");
        await delay(150);
      }
      expect(
        await db.employeeMessage.count({
          where: {
            replyToId: item.messageId,
            text: "Offline handoff completed.",
          },
        }),
      ).toBe(1);
      expect(child.exitCode).toBeNull();
    });
  }, 40000);
  (process.env.EMPLOYEE_LIVE_MODEL ? it : it.skip)(
    "live scheduled delivery from a separate worker with synthetic inputs",
    async () => {
      const plannerModel = process.env.EMPLOYEE_LIVE_MODEL!;
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const current = (await api().get(root).expect(200)).body.employee;
      await api()
        .put(root)
        .send({
          ...settings,
          capabilities: ["analysis"],
          expectedRevision: current.revision,
          maxCalls: 2,
          dailyCalls: 2,
          plannerModel,
          workerModel: null,
        })
        .expect(200);
      const requestId = uuid();
      const marker = "REPORT-" + requestId.slice(0, 8);
      await api()
        .post(root + "/schedules")
        .send({
          requestId,
          timezone: "Asia/Tashkent",
          nextAt: new Date(Date.now() + 1500).toISOString(),
          brief:
            "Plan exactly one private analysis step with no dependencies. Have it deliver a one-sentence report containing " +
            marker +
            " and the total number of orders in two synthetic batches of 7 and 12. Use digits for the total.",
        })
        .expect(201);
      // No client or API polling during execution. Only observe the isolated test DB.
      await withWorker(async (child) => {
        for (let i = 0; i < 220; i++) {
          const run = await db.employeeRun.findFirst({
            where: { message: { role: "schedule" } },
            include: { work: true },
          });
          if (run && ["blocked", "completed", "waiting"].includes(run.status)) {
            if (run.status !== "completed")
              throw new Error(
                "Live worker " +
                  run.status +
                  " " +
                  run.work
                    .map(
                      (w) =>
                        w.kind +
                        "/" +
                        w.state +
                        (/^[A-Z_]+$/.test(w.result ?? "")
                          ? "/" + w.result
                          : ""),
                    )
                    .join(", "),
              );
            expect(run.calls).toBe(2);
            expect(run.work.map((w) => w.kind).sort()).toEqual([
              "analysis",
              "plan",
            ]);
            expect(
              run.work.every(
                (w) =>
                  w.model === plannerModel &&
                  w.state === "done" &&
                  (w.outputTokens ?? 0) > 0,
              ),
            ).toBe(true);
            return;
          }
          if (child.exitCode !== null)
            throw new Error("Dedicated worker exited before delivery");
          await delay(1000);
        }
        throw new Error("Timed out waiting for a scheduled report");
      });
      const view = (await api().get(root).expect(200)).body;
      const reports = view.messages.filter((m: any) => m.role === "employee");
      expect(reports).toHaveLength(1);
      expect(reports[0].text).toContain(marker);
      expect(reports[0].text).toMatch(/\b19\b/);
      expect(view.schedules).toHaveLength(0);
      expect(captures).toHaveLength(0);
    },
    240000,
  );
  (process.env.EMPLOYEE_BROWSER_CHECKOUT ? it : it.skip)(
    "serves the settings and inbox journey through Chrome",
    async () => {
      plan = { answer: "Confirmed browser fixture." };
      const priorEnv = process.env;
      process.env = {
        ...priorEnv,
        OPENAI_API_KEY: "synthetic-o",
        ANTHROPIC_API_KEY: "synthetic-a",
        GEMINI_API_KEY: "synthetic-g",
      };
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const transport = jest
        .spyOn(global, "fetch")
        .mockImplementation(async (url, init) => {
          if (
            String(url) !== "https://api.openai.com/v1/responses" ||
            !init?.body
          )
            return new Response(null, { status: 400 });
          const input = JSON.parse(String(init.body)).input;
          captures.push(JSON.parse(input));
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: JSON.stringify(plan) }],
              },
            ],
          });
        });
      await app.listen(0, "127.0.0.1");
      const timer = setInterval(() => {
        void worker.tick();
      }, 150);
      try {
        const checkout = process.env.EMPLOYEE_BROWSER_CHECKOUT!;
        const result = await promisify(execFile)(
          process.execPath,
          [join(checkout, "scripts", "test-employee-browser.mjs")],
          {
            cwd: checkout,
            timeout: 100000,
            windowsHide: true,
            env: {
              ...process.env,
              EMPLOYEE_BROWSER_API: await app.getUrl(),
              EMPLOYEE_BROWSER_PROJECT: p,
              EMPLOYEE_BROWSER_USER: peer,
              EMPLOYEE_BROWSER_WORKSPACE: workspaceId,
            },
          },
        );
        expect(result.stdout).toContain("Chrome passed");
        expect(transport).toHaveBeenCalled();
      } finally {
        clearInterval(timer);
        transport.mockRestore();
        process.env = priorEnv;
      }
    },
    115000,
  );
  it("accepts more than 40 open briefs and 20 recurring schedules and keeps old work accessible", async () => {
    const open: Awaited<ReturnType<typeof brief>>[] = [];
    for (let i = 0; i < 42; i++)
      open.push(await brief("Concurrent brief " + i));
    const deep = await api()
      .get(root + "/messages/" + open[0]!.messageId)
      .expect(200);
    expect(deep.body.runs.some((r: any) => r.id === open[0]!.runId)).toBe(true);
    await db.employeeRun.updateMany({
      where: { id: { in: open.map((r) => r.runId) } },
      data: { status: "cancelled" },
    });
    const ids = Array.from({ length: 21 }, uuid);
    for (const requestId of ids)
      await api()
        .post(root + "/schedules")
        .send({
          requestId,
          brief: "One minute recurring fixture",
          timezone: "UTC",
          nextAt: new Date(Date.now() + 3600000).toISOString(),
          intervalMinutes: 1,
        })
        .expect(201);
    const { employee } = deep.body;
    await api()
      .put(root)
      .send({
        ...settings,
        capabilities: employee.capabilities,
        mandate: "New approved instructions.",
        expectedRevision: employee.revision,
      })
      .expect(200);
    expect(
      await db.employeeSchedule.count({
        where: { id: { in: ids }, enabled: true },
      }),
    ).toBe(ids.length);
    await db.employeeSchedule.updateMany({
      where: { id: { in: ids } },
      data: { enabled: false },
    });
  }, 45000);
  it("skips duplicate schedule occurrences and rechecks revoked membership before effects and retrieval", async () => {
    plan = { answer: "Scheduled result." };
    const dto = {
      requestId: uuid(),
      brief: "Scheduled check",
      timezone: "Asia/Tashkent",
      nextAt: new Date(Date.now() + 60000).toISOString(),
      intervalMinutes: 60,
    };
    await api()
      .post(root + "/schedules")
      .send(dto)
      .expect(201);
    await api()
      .post(root + "/schedules")
      .send(dto)
      .expect(201);
    await db.employeeSchedule.update({
      where: { id: dto.requestId },
      data: { nextAt: new Date(Date.now() - 1000) },
    });
    const gateway = process.env.PROBOXAI_EMPLOYEE_MODEL_URL!;
    process.env.PROBOXAI_EMPLOYEE_MODEL_URL = "http://invalid.example";
    try {
      await worker.tick();
      const run = await db.employeeRun.findFirstOrThrow({
        where: { message: { role: "schedule" } },
        include: { work: true },
      });
      expect(run).toMatchObject({
        status: "queued",
        calls: 0,
        work: [{ state: "queued", attempts: 0, result: "MODEL_UNCONFIGURED" }],
      });
      await db.employeeSchedule.update({
        where: { id: dto.requestId },
        data: { nextAt: new Date(Date.now() - 2000) },
      });
      await worker.tick();
      expect(
        await db.employeeMessage.count({ where: { role: "schedule" } }),
      ).toBe(1);
      await db.employeeWork.update({
        where: { id: run.work[0]!.id },
        data: { dueAt: new Date(0) },
      });
    } finally {
      process.env.PROBOXAI_EMPLOYEE_MODEL_URL = gateway;
    }
    await drain();
    expect(
      await db.employeeMessage.count({ where: { text: "Scheduled result." } }),
    ).toBe(1);
    await Promise.all([
      worker.tick(),
      new EmployeeWorker(
        db,
        app.get(EmployeeModel),
        app.get(SessionsService),
      ).tick(),
    ]);
    await drain();
    expect(
      await db.employeeMessage.count({ where: { role: "schedule" } }),
    ).toBe(2);
    await api()
      .delete(root + "/schedules/" + dto.requestId)
      .expect(200);
    const last = await brief("Revoked before dispatch");
    await db.projectMember.deleteMany({
      where: { projectId: p, userId: owner },
    });
    await drain();
    expect(
      (await db.employeeRun.findUniqueOrThrow({ where: { id: last.runId } }))
        .status,
    ).toBe("blocked");
    await api()
      .get(root + "/search")
      .query({ q: "pricing" })
      .expect(404);
    await api().get(root).expect(404);
  });
  it("saves native routes, rejects injected endpoints, and retries only the failed stage after model repair", async () => {
    const priorEnv = process.env;
    process.env = {
      ...priorEnv,
      OPENAI_API_KEY: "synthetic-o",
      ANTHROPIC_API_KEY: "synthetic-a",
      GEMINI_API_KEY: "synthetic-g",
    };
    delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
    delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
    const requestAsPeer = () => api().get(root).set("x-peer", "1").expect(200);
    const put = (data: Record<string, unknown>) =>
      api().put(root).set("x-peer", "1").send(data);
    const plannerModel = "openai:gpt-5.2";
    const workerModel = "anthropic:claude-haiku-4-5-20251001";
    const transport = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url) => {
        if (String(url) === "https://api.openai.com/v1/responses")
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      steps: [fixtureStep("analysis", "report")],
                    }),
                  },
                ],
              },
            ],
          });
        if (String(url) === "https://api.anthropic.com/v1/messages")
          return new Response("synthetic-a", { status: 401 });
        if (
          String(url).startsWith("https://generativelanguage.googleapis.com/")
        )
          return Response.json({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        text: "Recovered synthetic report",
                      }),
                    },
                  ],
                },
              },
            ],
          });
        throw new Error("Unexpected endpoint");
      });
    try {
      const before = (await requestAsPeer()).body;
      const input = {
        ...settings,
        expectedRevision: before.employee?.revision ?? 0,
        plannerModel,
        workerModel,
      };
      await put({ ...input, modelUrl: "https://other.invalid" }).expect(400);
      await put({ ...input, plannerModel: "openai:missing" }).expect(409);
      await put({ ...input, plannerModel: "deepmind:../invalid" }).expect(400);
      const saved = (await put(input).expect(200)).body;
      expect(saved).toMatchObject({ plannerModel, workerModel });
      expect((await requestAsPeer()).body.runtime).toMatchObject({
        planner: true,
        plannerModel,
        workerModel,
      });
      const item = (
        await api()
          .post(root + "/messages")
          .set("x-peer", "1")
          .send({ requestId: uuid(), text: "Make a report" })
          .expect(201)
      ).body;
      await drain();
      const view = (await requestAsPeer()).body;
      expect(JSON.stringify(view)).not.toContain("synthetic-a");
      const blocked = view.runs.find((r: any) => r.id === item.runId);
      expect(blocked).toMatchObject({ status: "queued", calls: 2 });
      expect(
        blocked.work.find((w: any) => w.kind === "analysis"),
      ).toMatchObject({ model: workerModel, result: "MODEL_AUTH_FAILED" });
      expect(transport).toHaveBeenCalledTimes(2);
      const repaired = "deepmind:gemini-3.5-flash-lite";
      await put({
        ...input,
        expectedRevision: saved.revision,
        workerModel: repaired,
      }).expect(200);
      // Saving a repaired route wakes only the parked step.
      await drain();
      const done = (await requestAsPeer()).body;
      expect(done.runs.find((r: any) => r.id === item.runId)).toMatchObject({
        status: "completed",
        calls: 3,
      });
      expect(
        done.messages.filter((m: any) => m.replyToId === item.messageId),
      ).toMatchObject([{ text: "Recovered synthetic report" }]);
      expect(transport).toHaveBeenCalledTimes(3);
      delete process.env.GEMINI_API_KEY;
      const unavailable = (await requestAsPeer()).body;
      expect(unavailable.runtime.planner).toBe(false);
      expect(unavailable.employee.workerModel).toBe(repaired);
      expect(
        unavailable.runtime.models.some(
          (m: any) => m.providerId === "deepmind",
        ),
      ).toBe(false);
    } finally {
      transport.mockRestore();
      process.env = priorEnv;
    }
  });
});
