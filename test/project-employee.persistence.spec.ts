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
            properties: {
              messages: { type: "array" },
              runs: { type: "array" },
            },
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
  it("denies unmandated work and caps concurrent specialist reservations", async () => {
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
    ).toHaveLength(1);
    expect(work.some((s) => s.result === "CALL_BUDGET_EXHAUSTED")).toBe(true);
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
  it("completes an admitted brief in a separate worker process with no browser connection", async () => {
    plan = { answer: "Offline handoff completed." };
    const item = await brief("Continue after disconnect");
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
    } finally {
      child.kill("SIGTERM");
      await exit;
    }
  }, 40000);
  (process.env.EMPLOYEE_BROWSER_CHECKOUT ? it : it.skip)(
    "serves the settings and inbox journey through Chrome",
    async () => {
      plan = { answer: "Confirmed browser fixture." };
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
      } finally {
        clearInterval(timer);
      }
    },
    115000,
  );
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
    ).toBe(1);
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
});
