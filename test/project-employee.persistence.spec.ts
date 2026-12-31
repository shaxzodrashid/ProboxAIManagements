import {
  INestApplication,
  BadRequestException,
  Logger,
  ValidationPipe,
  UnauthorizedException,
} from "@nestjs/common";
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
import {
  mkdir,
  writeFile,
  readFile,
  readdir,
  symlink,
  utimes,
} from "node:fs/promises";
import {
  checkpoint,
  prepareWorkspace,
  workspacePaths,
} from "../src/library/library-workspace";
import { LibraryAssets } from "../src/library/library-assets.service";
import { ManagedInputPermissionError } from "../src/plugins/worker-workspace";
import { WorkerStartupError } from "../src/plugins/worker-startup";
import { ImageEditorStartupError } from "../src/sessions/image-editor-readiness";
import { SessionEventsService } from "../src/sessions/session-events.service";
import { LibrarySessions } from "../src/library/library-sessions.service";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { agentConnection } from "../src/plugins/agent-plugins";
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
import { startInboxGateway, verifyInboxSocket } from "./employee-inbox-socket";
import { verifyNotifications } from "./notifications";
import { notificationInbox } from "../src/notifications/notification-inbox";
import { EmployeesService } from "../src/employees/employees.service";
import { replayTurns } from "./employee-turn-replay";
import { replayDecisions } from "./employee-decision-replay";
import { replayDeliveries } from "./employee-delivery-replay";
import { replayTelegramAgent } from "./telegram-agent-replay";
import { ProjectsService } from "../src/projects/projects.service";
import {
  EmployeeModel,
  EmployeeModelError,
} from "../src/employees/employee-model";
import { EmployeeWorker } from "../src/employees/employee-worker";
import { SessionsService } from "../src/sessions/sessions.service";
import { checkpointUnavailable } from "../src/sessions/session-failures";
import type { Interaction } from "../src/sessions/app-server-session";
import { validatePlan } from "../src/employees/employee-contract";
import { designTarget } from "../src/employees/employee-design-review";
import { LibraryStorage } from "../src/library/library-storage";
import { digest } from "../src/employees/employee-attachments";
import {
  attachTurnFiles,
  readTurnFile,
  searchTurnFiles,
} from "../src/employees/employee-turn-files";
import { ownedEmployee } from "../src/employees/employee-access";
import { sessionProposal } from "../src/employees/employee-delegation";
import { readDeliveries } from "../src/employees/employee-deliveries";
import { employeeToolConfig, mediaFile } from "../src/employees/employee-tools";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { topicContext, reportFailure } from "../src/employees/employee-runs";
import { indexBatch, nearest, withHash } from "../src/employees/employee-index";
import { encode, generation } from "../src/employees/employee-encoder";
import { allowedSources } from "../src/employees/employee-sources";
import { readTurnSessions } from "../src/employees/employee-turn-sessions";
import { readTurnContext } from "../src/employees/employee-turn-context";
import { Prisma } from "@prisma/client";
import { searchProject, searchSources } from "../src/employees/employee-search";
import { EmployeeQueue } from "../src/employees/employee-queue";
import { checkTasks } from "../src/employees/employee-task-check";
import { parseTaskDeadline } from "../src/tasks/task-deadline-value";
import { recallMemories } from "../src/employees/employee-memory";
import {
  browserProxyAllowed,
  BrowserSessionController,
} from "../src/browser-sessions/browser-session.controller";
import { BrowserSessionService } from "../src/browser-sessions/browser-session.service";
import sharpModule = require("sharp");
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
  expect(browserProxyAllowed("GET", root + "/receipts/" + uuid())).toBe(true);
  expect(browserProxyAllowed("POST", root + "/receipts/" + uuid())).toBe(false);
  expect(
    browserProxyAllowed("POST", root + "/work/" + uuid() + "/decisions"),
  ).toBe(true);
  expect(browserProxyAllowed("DELETE", root + "/messages")).toBe(false);
  expect(browserProxyAllowed("GET", root + "/avatar/" + "f".repeat(64))).toBe(
    true,
  );
  expect(browserProxyAllowed("GET", root + "/avatar/other")).toBe(false);
  expect(browserProxyAllowed("POST", root + "/avatar/" + "a".repeat(64))).toBe(
    false,
  );
});
integration("project agent HTTP, PostgreSQL and model gateway", () => {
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
  // Historical fixtures assert final delivery counts. Express their quiet
  // preference through the same explicit contract as a real owner.
  const quietInstruction = "Skip initial confirmations unless I ask for one.";
  const settings = {
    name: "Mira",
    mandate:
      "Coordinate synthetic review work and draft in private. " +
      quietInstruction,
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
  let turnAnswer: (ctx: any) => unknown = scriptedTurn;
  const usedPlans = new Map<string, unknown>();
  function scriptedTurn(ctx: any) {
    if (ctx.step === "issue")
      return { send: true, update: "This step is currently unavailable." };
    const reply = chatReplies.get(ctx.message);
    if (reply) return "reaction" in reply ? reply : { answer: reply.text };
    if (
      ctx.dependencies.length &&
      (usedPlans.get(ctx.event.runId) === plan ||
        !plan ||
        !(typeof plan === "object" && "steps" in plan) ||
        ctx.readOnly ||
        ctx.dependencies.some((d: any) =>
          ["session", "draft", "task", "document", "schedule"].includes(d.kind),
        ))
    ) {
      const revisionIds = ctx.dependencies
        .filter((d: any) => d.outputRevisionId && !d.outputAttached)
        .map((d: any) => d.outputRevisionId);
      return {
        answer: ctx.dependencies.at(-1).result || "Verified fixture result.",
        verifiedKeys: ctx.dependencies.map((d: any) => d.key),
        ...(revisionIds.length ? { revisionIds } : {}),
      };
    }
    const handler = routed.get(ctx.message);
    if (handler && ctx.allowChanges) return handler(ctx);
    if (ctx.readOnly) return { answer: "Synthetic reply." };
    usedPlans.set(ctx.event.runId, plan);
    if (plan && typeof plan === "object" && "steps" in plan)
      return { steps: plan.steps, acceptance: "Verify every fixture result" };
    return plan ?? { answer: "Synthetic reply." };
  }
  const routed = new Map<string, (context: any) => unknown>();
  const chatReplies = new Map<
    string,
    { reaction: string } | { text: string }
  >();
  const decision = (
    action: string,
    target = "none",
    extras: Record<string, unknown> = {},
  ) => ({
    action,
    target,
    language: "en",
    confidence: 0.99,
    deliverables: [],
    ...extras,
  });
  const route = (
    text: string,
    action: string,
    subject?: string,
    extras: Record<string, unknown> = {},
  ) => {
    if (action === "assign") return;
    routed.set(text, (ctx) => {
      const target = ctx.goals.find((g: any) => g.brief === subject);
      if (target && ["revise", "cancel", "answer"].includes(action)) {
        const step =
          extras.stepKey ??
          (action === "answer"
            ? target.steps.find(
                (w: any) => w.kind === "question" && w.state === "review",
              )?.key
            : undefined);
        return {
          answer: "Model reviewed the request.",
          goal: {
            action,
            runId: target.runId,
            revision: target.revision,
            stepKey: step,
            sessionChange: extras.sessionChange,
          },
        };
      }
      return {
        answer: extras.reply ?? extras.question ?? "Model response for " + text,
      };
    });
  };
  beforeEach(() => {
    turnAnswer = scriptedTurn;
    plan = undefined;
    routed.clear();
    chatReplies.clear();
  });
  let reviewResponse: unknown;

  const starts: RunnerOptions[] = [];
  let simulateChild:
    | ((
        opts: RunnerOptions,
        emit: (event: RunnerEvent) => Promise<void>,
      ) => Promise<void | 1>)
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
      if ((await simulateChild?.(options, emit)) === 1) return 1;
      if (options.sandbox !== "read-only")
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
  const workBrief = (text: string, other: Record<string, unknown> = {}) =>
    brief(text, { mode: "work", ...other });
  const originalFetch = global.fetch;
  beforeAll(async () => {
    if (
      !process.env.EMPLOYEE_LIVE_MODEL &&
      !process.env.EMPLOYEE_LIVE_MODEL_LED
    ) {
      global.fetch = async (input, init) => {
        const destination = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (!["127.0.0.1", "localhost", "[::1]"].includes(destination.hostname))
          throw new Error("Unmocked external request in project agent fixture");
        return originalFetch(input, init);
      };
    }
    model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const content = payload.messages[1].content;
      if (Array.isArray(content)) {
        // This fixture gateway deliberately has no image support.
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No image input" }));
        return;
      }
      const ctx = JSON.parse(content);
      captures.push(ctx);
      if (ctx.message === "hold at provider" && entered) {
        const ready = entered;
        entered = undefined;
        await new Promise<void>((ok) => {
          release = ok;
          ready();
        });
      }
      let value =
        ctx.step === "turn" ||
        ctx.step === "subagent" ||
        ctx.step === "progress" ||
        ctx.step === "issue"
          ? turnAnswer(ctx)
          : ctx.step === "route"
            ? (routed.get(ctx.message)?.(ctx) ?? decision("assign"))
            : ctx.step === "review"
              ? reviewResponse
              : ctx.step === "plan"
                ? (plan ?? { answer: "Acknowledged fixture." })
                : ctx.step === "chat" && chatReplies.has(ctx.message)
                  ? chatReplies.get(ctx.message)
                  : { text: "Verified fixture output for " + ctx.instruction };
      if (
        ctx.canAcknowledge &&
        ctx.mandate?.includes(quietInstruction) &&
        !ctx.message.includes("Acknowledge first") &&
        value &&
        typeof value === "object" &&
        ("tool" in value || "steps" in value) &&
        !("quiet" in value)
      )
        value = { ...value, quiet: { instruction: quietInstruction } };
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
        homePath: process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS!,
      },
    });
    await mkdir(join(dept.homePath, "employee-fixture"), { recursive: true });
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
    // Keep a single loopback listener. Rebinding a new ephemeral port per
    // request can reuse a keep-alive connection to a different fixture server.
    await app.listen(0, "127.0.0.1");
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
    global.fetch = originalFetch;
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
  it("routes with capability-aware Decisions, rechecks stale answers and isolates task comparisons", async () => {
    await replayDecisions(db, app, p, peer, drain);
  }, 30000);
  it("resends the original private document or PDF across work and rechecks access", async () => {
    await replayDeliveries(db, app, p, peer, drain);
  }, 30000);
  it("routes project agent conversations, documents and reviews through Telegram", async () => {
    await replayTelegramAgent(db, app, p, peer, drain, (reply) => {
      turnAnswer = reply;
    });
  }, 30000);
  describe("primary model turns", () => {
    const topics = new Set<string>();
    const send = async (
      text: string,
      options: Record<string, unknown> = {},
    ) => {
      const receipt = await brief(text, options);
      topics.add(receipt.topicId);
      return receipt;
    };
    const run = (id: string) =>
      db.employeeRun.findUniqueOrThrow({
        where: { id },
        include: { work: true },
      });
    beforeEach(() => {
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS = p;
    });
    afterEach(async () => {
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS;
      await db.employeeMemory.deleteMany({
        where: { employee: { projectId: p }, title: { startsWith: "Quasar" } },
      });
      await db.employeeTopic.deleteMany({ where: { id: { in: [...topics] } } });
      topics.clear();
      turnAnswer = scriptedTurn;
    });
    it("commits one model acknowledgement before continuing the original request", async () => {
      turnAnswer = (ctx) =>
        ctx.canAcknowledge
          ? { acknowledge: "I’ll check the Quasar schedule." }
          : { answer: "The schedule is missing." };
      const job = await send(
        "Acknowledge first. Please investigate the Quasar schedule",
      );
      await drain();
      const replies = await db.employeeMessage.findMany({
        where: { replyToId: job.messageId, role: "employee" },
        orderBy: { sequence: "asc" },
      });
      expect(replies.map((m) => m.text)).toEqual([
        "I’ll check the Quasar schedule.",
        "The schedule is missing.",
      ]);
      expect(replies[0]?.requestKey).toBe(job.runId + ":ack");
      expect((await run(job.runId)).calls).toBe(2);
    });
    it("does not publish a completion claim for an undelivered PDF, even with zero planned steps", async () => {
      const contexts: any[] = [];
      turnAnswer = (ctx) => {
        contexts.push(ctx);
        return { answer: "I completed the PDF and attached it here." };
      };
      const job = await send("Create a PDF report and attach the actual file.");
      await drain();
      const result = await run(job.runId);
      expect(result.status).toBe("blocked");
      expect(result.work).toMatchObject([
        { result: "DELIVERABLE_NOT_PLANNED", state: "blocked" },
      ]);
      expect(contexts).toHaveLength(2);
      expect(contexts[1]).toMatchObject({
        requiredOutcomes: ["pdf"],
        correction: expect.any(String),
      });
      expect(await replies(job.messageId)).toHaveLength(0);
    });
    it("preserves every accepted outcome after acknowledgement and a narrower plan", async () => {
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        if (ctx.canAcknowledge)
          return {
            acknowledge: "I’ll prepare the report and board task.",
            outcomes: ["document", "task"],
          };
        if (!ctx.dependencies.length)
          return {
            acceptance: "Deliver both",
            outcomes: ["document"],
            steps: [
              {
                ...fixtureStep("document", "summary", [], "Write the summary"),
                target: { name: "Notes.txt" },
              },
            ],
          };
        return ctx.correction
          ? {
              answer: "I saved the summary, but have no board task receipt.",
              blocked: true,
            }
          : { answer: "Both delivered.", verifiedKeys: ["summary"] };
      };
      const job = await send(
        "Acknowledge first. Save a summary file and a board task.",
      );
      await drain();
      expect((await run(job.runId)).status).toBe("blocked");
      expect(seen.at(-1).requiredOutcomes).toEqual(["document", "task"]);
      const messages = await replies(job.messageId);
      expect(
        messages.filter((m: any) => m.kind === "acknowledgement"),
      ).toHaveLength(1);
      expect(messages.flatMap((m: any) => m.attachments ?? [])).toHaveLength(1);
      expect(messages.at(-1).text).toContain("no board task receipt");
      expect(JSON.stringify(messages)).not.toContain("Both delivered.");
    });
    it("reconciles a lost app response by owner and request key without another write", async () => {
      const requestId = uuid(),
        path = root + "/receipts/" + requestId;
      await api().get(path).expect(404);
      turnAnswer = () => ({ answer: "A receipt." });
      const job = await send("Private Quasar receipt", { requestId });
      const receipt = await api().get(path).expect(200);
      expect(receipt.headers["cache-control"]).toContain("no-store");
      expect(receipt.body).toEqual(job);
      await api().get(path).set("x-peer", "1").expect(404);
      await drain();
      expect((await api().get(path).expect(200)).body).toEqual(job);
      expect((await run(job.runId)).calls).toBe(1);
      await api()
        .post(root + "/messages")
        .send({ requestId, text: "changed payload" })
        .expect(409);
    });
    it("holds an early tool until the model commits its acknowledgement and reuses the intake key", async () => {
      const requestId = uuid();
      const text = "Acknowledge first. Find the Quasar project report.";
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        if (ctx.correction)
          return { acknowledge: "I’ll look for the Quasar report." };
        if (!ctx.observations.length)
          return { tool: "project.search", q: "Quasar" };
        return { answer: "I checked the report list." };
      };
      const job = await send(text, { requestId });
      await drain();
      expect(seen).toHaveLength(4);
      expect(seen[1].observations).toEqual([]);
      expect(seen[2]).toMatchObject({
        canAcknowledge: false,
        acknowledged: true,
        observations: [],
      });
      expect(seen[3].observations[0].tool).toBe("project.search");
      expect((await send(text, { requestId })).runId).toBe(job.runId);
      await drain();
      expect(await replies(job.messageId)).toMatchObject([
        { kind: "acknowledgement", text: "I’ll look for the Quasar report." },
        { text: "I checked the report list." },
      ]);
      expect(seen).toHaveLength(4);
    });

    it("does not let a quiet local lookup bypass acknowledgement of subsequent work", async () => {
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        if (ctx.correction)
          return { acknowledge: "I’ll investigate the project documents." };
        if (!ctx.observations.length)
          return { tool: "memory.search", q: "Quasar", quiet: "lookup" };
        if (ctx.observations.length === 1)
          return { tool: "project.search", q: "Quasar" };
        return { answer: "I checked the project." };
      };
      const job = await send(
        "Acknowledge first. Find the report mentioned in the Quasar note.",
      );
      await drain();
      expect(seen).toHaveLength(5);
      expect(seen[2]).toMatchObject({
        canAcknowledge: true,
        observations: [{ tool: "memory.search" }],
      });
      expect(seen[3]).toMatchObject({
        canAcknowledge: false,
        acknowledged: true,
        observations: [{ tool: "memory.search" }],
      });
      expect(seen[4].observations[1].tool).toBe("project.search");
      expect(await replies(job.messageId)).toMatchObject([
        { kind: "acknowledgement" },
        { text: "I checked the project." },
      ]);
    });
    it("continues a lost lease after acknowledgement without a duplicate or stale reply", async () => {
      const models = app.get(EmployeeModel);
      const respond = models.respondToTurn.bind(models);
      const job = await send("Acknowledge first. Check the Quasar schedule.");
      turnAnswer = (ctx) =>
        ctx.canAcknowledge
          ? { acknowledge: "I’ll check the schedule." }
          : { answer: "The new worker checked it." };
      const hook = jest.spyOn(models, "respondToTurn");
      let dropped = false;
      hook.mockImplementation(async (...args) => {
        if ((args[1] as { acknowledged?: boolean }).acknowledged && !dropped) {
          dropped = true;
          await db.employeeWork.updateMany({
            where: { runId: job.runId, state: "leased" },
            data: {
              state: "queued",
              leaseUntil: null,
              dueAt: new Date(0),
              fence: { increment: 1 },
            },
          });
        }
        return respond(...args);
      });
      const replica = new EmployeeWorker(
        db,
        models,
        app.get(SessionsService),
        app.get(ModelCatalogService),
      );
      try {
        await worker.one();
        expect(dropped).toBe(true);
        expect(await replies(job.messageId)).toMatchObject([
          { kind: "acknowledgement" },
        ]);
        await replica.one();
        expect(hook.mock.calls.at(-1)?.[1]).toMatchObject({
          canAcknowledge: false,
          acknowledged: true,
        });
        expect(await replies(job.messageId)).toMatchObject([
          { kind: "acknowledgement", text: "I’ll check the schedule." },
          { text: "The new worker checked it." },
        ]);
        expect((await run(job.runId)).status).toBe("completed");
      } finally {
        hook.mockRestore();
        await replica.onModuleDestroy();
      }
    });

    it("reuses the owner's plugin on scheduled and manual turns, fences approval and never replays a lost response", async () => {
      const plugins = app.get(ProjectPlugins);
      const enabled = jest
        .spyOn(plugins.worker, "enabled", "get")
        .mockReturnValue(true);
      const agent = await db.projectEmployee.findUniqueOrThrow({
        where: { projectId_ownerId: { projectId: p, ownerId: owner } },
      });
      const endpoint = { selector: "documents@fixture", dependency: "docs" };
      const installed = await db.projectPlugin.create({
        data: {
          projectId: p,
          selector: endpoint.selector,
          version: "1.0.0",
          inventory: {
            digest: "pinned",
            dependencies: [
              {
                name: "docs",
                kind: "oauth",
                url: "https://private.invalid/api",
              },
            ],
          },
          credentials: {
            create: { userId: owner, dependency: "docs", sealed: "native" },
          },
        },
      });
      const actor = { projectId: p, userId: owner };
      const discover = jest
        .spyOn(plugins, "agentTools")
        .mockImplementation(async (a, selected) => {
          const { revision } = await agentConnection(db, a, selected);
          return [
            {
              tool: "find",
              inputSchema: { type: "object" },
              description: "Search",
              mode: "prompt",
              definition: "a".repeat(64),
              revision,
            },
          ];
        });
      const call = jest
        .spyOn(plugins, "agentCall")
        .mockImplementation(async (_a, _call, authorize) => {
          await authorize();
          return "Quasar report 39";
        });
      const target = {
        ...endpoint,
        tool: "find",
        arguments: { query: "Quasar", page: 1 },
      };
      const approve = (s: { id: string; fence: number }) =>
        api()
          .post(root + "/work/" + s.id + "/decisions")
          .send({
            expectedFence: s.fence,
            expectedRevision: 1,
            decision: "approve",
          });
      const step = async (runId: string) =>
        db.employeeWork.findUniqueOrThrow({
          where: { runId_key: { runId, key: "lookup" } },
        });
      const inputs: any[] = [];
      const scheduleId = uuid();
      try {
        const ownerSettings = (
          await api().get(root).query({ view: "settings" }).expect(200)
        ).body;
        expect(ownerSettings.runtime).toMatchObject({
          plugins: true,
          pluginConnections: [{ ...endpoint, connection: "saved" }],
        });
        expect(JSON.stringify(ownerSettings.runtime)).not.toContain(
          "private.invalid",
        );
        const peerSettings = (
          await api()
            .get(root)
            .set("x-peer", "1")
            .query({ view: "settings" })
            .expect(200)
        ).body;
        expect(peerSettings.runtime.pluginConnections).toEqual([
          { ...endpoint, connection: "connect" },
        ]);
        expect(
          (await api().get(root).query({ view: "conversation" }).expect(200))
            .body.runtime.pluginConnections,
        ).toBeNull();
        await db.projectPlugin.update({
          where: { id: installed.id },
          data: { approvals: [{ server: "docs", mode: "deny" }] },
        });
        const denied = (
          await api()
            .get(root)
            .query({ view: "settings", after: ownerSettings.cursor })
            .expect(200)
        ).body;
        expect(denied.cursor).not.toBe(ownerSettings.cursor);
        expect(denied.runtime.pluginConnections).toEqual([]);
        await db.projectPlugin.update({
          where: { id: installed.id },
          data: { approvals: [] },
        });
        turnAnswer = (ctx) => {
          inputs.push(ctx);
          if (
            ctx.dependencies.length &&
            ctx.message === "Prepare a project task from the report"
          )
            return {
              steps: [
                fixtureStep("task", "publish", [], "Publish the findings"),
              ],
              acceptance: "Prepare a project task",
            };
          if (ctx.dependencies.length)
            return {
              answer: ctx.dependencies[0].result,
              verifiedKeys: ["lookup"],
            };
          if (!ctx.observations.length)
            return { tool: "plugin.tools", ...endpoint };
          if (ctx.observations[0].result.unavailable)
            return { answer: "Unavailable" };
          return {
            steps: [{ ...fixtureStep("plugin", "lookup"), target }],
            acceptance: "Read the report",
          };
        };
        await send("Without plugin permission");
        await drain();
        expect(discover).not.toHaveBeenCalled();
        await api()
          .put(root)
          .send({
            ...settings,
            capabilities: ["plugin", "task"],
            autonomous: true,
            expectedRevision: agent.revision,
          })
          .expect(200);
        await send("Read only", { mode: "chat" });
        await drain();
        expect(discover).not.toHaveBeenCalled();
        const first = await send("Find the report");
        await drain();
        const pending = await step(first.runId);
        expect(pending.state).toBe("review");
        expect(JSON.parse(pending.result!)).toEqual(target);
        expect(call).not.toHaveBeenCalled();
        expect(discover).toHaveBeenCalledWith(
          actor,
          endpoint,
          expect.any(AbortSignal),
        );
        expect(inputs.at(-1).projectPlugins).toContainEqual({
          ...endpoint,
          connection: "saved",
        });
        expect(JSON.stringify(inputs)).not.toContain("a".repeat(64));
        await approve(pending).expect(201);
        await approve(pending).expect(409);
        await drain();
        expect(call).toHaveBeenCalledTimes(1);
        expect(call).toHaveBeenCalledWith(
          actor,
          expect.objectContaining(target),
          expect.any(Function),
          expect.any(AbortSignal),
        );
        expect(await step(first.runId)).toMatchObject({
          state: "done",
          result: "Quasar report 39",
          decision: "approve",
        });
        expect((await run(first.runId)).status).toBe("completed");
        const changed = await send("Check the report again");
        await drain();
        const stale = await step(changed.runId);
        await db.projectPluginCredential.updateMany({
          where: { pluginId: installed.id },
          data: { sealed: "native" },
        });
        await approve(stale).expect(409);
        expect(call).toHaveBeenCalledTimes(1);
        const revoked = await send("Pending connection removal");
        await drain();
        const approved = await step(revoked.runId);
        await approve(approved).expect(201);
        await db.projectPluginCredential.deleteMany({
          where: { pluginId: installed.id },
        });
        await drain();
        expect(call).toHaveBeenCalledTimes(1);
        expect(await step(revoked.runId)).toMatchObject({
          state: "blocked",
          result: "PLUGIN_UNAVAILABLE",
          artifactId: null,
        });
        await db.projectPluginCredential.create({
          data: {
            pluginId: installed.id,
            userId: owner,
            dependency: "docs",
            sealed: "native",
          },
        });
        await db.projectPlugin.update({
          where: { id: installed.id },
          data: {
            approvals: [{ server: "docs", tool: "find", mode: "approve" }],
          },
        });
        await db.employeeSchedule.create({
          data: {
            id: scheduleId,
            employeeId: agent.id,
            brief: "Check on schedule",
            nextAt: new Date(Date.now() - 1000),
            timezone: "UTC",
            inputHash: "fixture",
          },
        });
        await worker.tick();
        await drain();
        const scheduled = await db.employeeSchedule.findUniqueOrThrow({
          where: { id: scheduleId },
        });
        const occurrence = await run(scheduled.lastRunId!);
        topics.add(occurrence.topicId);
        expect(occurrence.status).toBe("completed");
        expect(await step(occurrence.id)).toMatchObject({
          state: "done",
          decision: "delegated",
        });
        expect(call).toHaveBeenCalledTimes(2);
        call.mockImplementationOnce(async (_a, _call, authorize) => {
          await authorize();
          throw new Error("ambiguous network error");
        });
        const lost = await send("Get a new report");
        await drain();
        const marked = await step(lost.runId);
        expect(marked).toMatchObject({
          state: "blocked",
          result: "PLUGIN_NEEDS_VERIFICATION",
          artifactId: marked.id,
        });
        await db.employeeWork.update({
          where: { id: marked.id },
          data: { state: "leased", leaseUntil: new Date(0) },
        });
        await drain();
        expect(call).toHaveBeenCalledTimes(3);
        expect(await step(lost.runId)).toMatchObject({
          state: "blocked",
          result: "PLUGIN_NEEDS_VERIFICATION",
        });
        const publish = await send("Prepare a project task from the report");
        await drain();
        expect((await run(publish.runId)).work).toContainEqual(
          expect.objectContaining({
            kind: "task",
            state: "review",
            artifactId: null,
          }),
        );
        expect(call).toHaveBeenCalledTimes(4);
      } finally {
        discover.mockRestore();
        call.mockRestore();
        enabled.mockRestore();
        await db.employeeSchedule.deleteMany({ where: { id: scheduleId } });
        await db.projectPlugin.delete({ where: { id: installed.id } });
        await db.projectEmployee.update({
          where: { id: agent.id },
          data: {
            capabilities: agent.capabilities,
            autonomous: agent.autonomous,
            autoReview: agent.autoReview,
            revision: agent.revision,
          },
        });
      }
    }, 30000);
    const ageAssignment = async (id: string, hours = 3) => {
      await db.employeeRun.update({
        where: { id },
        data: {
          createdAt: new Date(Date.now() - hours * 3600000),
          progressDueAt: null,
        },
      });
    };
    const activeAssignment = async (hours = 3) => {
      turnAnswer = () => ({
        steps: [
          fixtureStep("subagent", "count", [], "Check seating"),
          fixtureStep("subagent", "permit", [], "Check the permit"),
        ],
        acceptance: "Check both sources.",
      });
      const job = await send("Investigate the Quasar booking.", {
        mode: "work",
      });
      await worker.one();
      const where = { runId: job.runId };
      await db.employeeWork.updateMany({
        where: { ...where, key: "count" },
        data: {
          state: "done",
          result: "Only 390 seats.",
          digest: "seating-v1",
        },
      });
      await db.employeeWork.updateMany({
        where: { ...where, key: "permit" },
        data: {
          state: "leased",
          leaseUntil: new Date(Date.now() + 3600000),
          fence: { increment: 1 },
        },
      });
      await db.employeeRun.update({
        where: { id: job.runId },
        data: { status: "running" },
      });
      await ageAssignment(job.runId, hours);
      return job;
    };
    const replies = async (messageId: string) => {
      const { body } = await api().get(root).expect(200);
      return body.messages.filter(
        (m: any) => m.role === "employee" && m.replyToId === messageId,
      );
    };
    it.each(["initial", "after lookup"])(
      "stops the %s provider call if a memory was revoked after assembly",
      async (stage) => {
        const id = uuid(),
          path = root + "/memories/" + id,
          secret = "Zephyr benchmark detail";
        await api()
          .put(path)
          .send({
            category: "fact",
            title: "Quasar experiment",
            text: secret,
            pinned: stage === "initial",
            expectedRevision: 0,
          })
          .expect(200);
        const models = app.get(EmployeeModel);
        const respond = models.respondToTurn.bind(models);
        const first = captures.length;
        let removed = false;
        const hook = jest
          .spyOn(models, "respondToTurn")
          .mockImplementation(async (...args) => {
            const view = args[1] as { observations: unknown[] };
            if (
              !removed &&
              (stage === "initial" || view.observations.length > 0)
            ) {
              expect(JSON.stringify(view)).toContain(secret);
              await api()
                .delete(path + "?expectedRevision=1")
                .expect(200);
              removed = true;
            }
            return respond(...args);
          });
        turnAnswer = (ctx) =>
          ctx.observations.length
            ? { answer: "This should not be sent." }
            : { tool: "memory.search", q: id, quiet: "lookup" };
        try {
          const job = await send("Retrieve the last saved note.");
          await worker.one();
          expect(removed).toBe(true);
          expect((await run(job.runId)).work[0]).toMatchObject({
            state: "blocked",
            result: "SOURCE_CHANGED",
          });
          expect(captures.slice(first)).toHaveLength(
            stage === "initial" ? 0 : 1,
          );
          expect(JSON.stringify(captures.slice(first))).not.toContain(secret);
          expect(await replies(job.messageId)).toHaveLength(0);
        } finally {
          hook.mockRestore();
        }
      },
    );
    it("edits only the quoted private reply and keeps the original id and a separate receipt", async () => {
      turnAnswer = () => ({ answer: "Meet at nine." });
      const first = await send("Draft the Quasar note.");
      await drain();
      const [original] = await replies(first.messageId);
      const before = (await api().get(root).expect(200)).body;
      const agent = await db.projectEmployee.findUniqueOrThrow({
        where: { projectId_ownerId: { projectId: p, ownerId: owner } },
      });
      const resolve = (version: string) =>
        searchSources(db, agent, new Set(grants), { q: "" }, [
          { type: "message", id: original.id, version },
        ]);
      const version = String(original.sequence);
      expect(await resolve(version)).toMatchObject([
        { excerpt: "Meet at nine." },
      ]);
      const read = { tool: "message.read", messageId: original.id };
      turnAnswer = (ctx) => {
        if (!ctx.observations.length) return read;
        return {
          answer: "I updated the time.",
          edit: {
            messageId: original.id,
            version: ctx.observations.at(-1).result.editVersion,
            text: "Meet at ten.",
          },
        };
      };
      const correction = await send("Edit the time to ten in this reply.", {
        replyToId: original.id,
      });
      await drain();
      expect(await replies(first.messageId)).toMatchObject([
        { id: original.id, text: "Meet at ten.", editRevision: 1 },
      ]);
      expect(await replies(correction.messageId)).toMatchObject([
        { text: "I updated the time." },
      ]);
      expect(await resolve(version)).toEqual([]);
      expect(await resolve(version + ":1")).toMatchObject([
        { excerpt: "Meet at ten." },
      ]);
      const diff = (
        await api().get(root).query({ after: before.cursor }).expect(200)
      ).body;
      expect(diff.messages).toContainEqual(
        expect.objectContaining({
          id: original.id,
          text: "Meet at ten.",
          editRevision: 1,
        }),
      );
      const prior = await run(first.runId);
      expect(prior.work.find((w) => w.kind === "chat")?.result).toBe(
        "Meet at ten.",
      );
    });
    it("preserves the access checks for an edited reply grounded in a pinned owner note", async () => {
      const id = uuid();
      const path = root + "/memories/" + id;
      await api()
        .put(path)
        .send({
          expectedRevision: 0,
          pinned: true,
          category: "rule",
          title: "Quasar hours",
          text: "Use the local time.",
        })
        .expect(200);
      turnAnswer = () => ({ answer: "Nine in the morning." });
      const job = await send("Quasar draft");
      await drain();
      const [original] = await replies(job.messageId);
      turnAnswer = (ctx) =>
        ctx.observations.length
          ? {
              answer: "I corrected the draft.",
              edit: {
                messageId: original.id,
                version: ctx.observations[0].result.editVersion,
                text: "Ten local time.",
              },
            }
          : { tool: "message.read", messageId: original.id, quiet: "lookup" };
      await send("Correct this reply to ten local time.", {
        replyToId: original.id,
      });
      await drain();
      expect(await replies(job.messageId)).toMatchObject([
        { text: "Ten local time.", editRevision: 1 },
      ]);
      expect(
        await db.employeeMessage.findUniqueOrThrow({
          where: { id: original.id },
        }),
      ).toMatchObject({ text: "" });
      await api()
        .delete(path + "?expectedRevision=1")
        .expect(200);
      const hidden = await replies(job.messageId);
      expect(hidden).toMatchObject([{ kind: "source_unavailable" }]);
      expect(JSON.stringify(hidden)).not.toContain("Ten local time.");
    });
    it("rejects a stale edit even after a successful quoted read", async () => {
      turnAnswer = () => ({ answer: "Old time." });
      const first = await send("Draft a Quasar invitation.");
      await drain();
      const [original] = await replies(first.messageId);
      const models = app.get(EmployeeModel);
      const respond = models.respondToTurn.bind(models);
      turnAnswer = (ctx) =>
        ctx.observations.length
          ? {
              answer: "Overwrote it.",
              edit: {
                messageId: original.id,
                version: ctx.observations[0].result.editVersion,
                text: "Stale.",
              },
            }
          : { tool: "message.read", messageId: original.id, quiet: "lookup" };
      const hook = jest
        .spyOn(models, "respondToTurn")
        .mockImplementation(async (...args) => {
          const result = await respond(...args);
          if ("edit" in result.value) {
            await db.$transaction([
              db.employeeMessage.update({
                where: { id: original.id },
                data: { text: "Newer.", editRevision: 1 },
              }),
              db.employeeWork.update({
                where: { id: original.workId },
                data: { result: "Newer." },
              }),
            ]);
          }
          return result;
        });
      try {
        const edit = await send("Edit this reply.", { replyToId: original.id });
        await worker.one();
        expect(await replies(first.messageId)).toMatchObject([
          { text: "Newer.", editRevision: 1 },
        ]);
        expect(JSON.stringify(await replies(edit.messageId))).not.toContain(
          "Overwrote",
        );
        expect((await run(edit.runId)).work[0]?.result).toBe("SOURCE_CHANGED");
      } finally {
        hook.mockRestore();
      }
    });
    it("does not issue edit versions for unquoted replies or the owner's words", async () => {
      turnAnswer = () => ({ answer: "A note." });
      const first = await send("Write a Quasar note.");
      await drain();
      const [original] = await replies(first.messageId);
      const seen: unknown[] = [];
      turnAnswer = (ctx) => {
        const index = ctx.observations.length;
        if (index < 2)
          return {
            tool: "message.read",
            messageId: [first.messageId, original.id][index],
          };
        seen.push(...ctx.observations.map((item: any) => item.result));
        return { answer: "I read both." };
      };
      await send("Read those two messages.", { replyToId: first.messageId });
      await drain();
      expect(seen).toHaveLength(2);
      for (const row of seen) expect(row).not.toHaveProperty("editVersion");
      expect(await replies(first.messageId)).toMatchObject([
        { id: original.id, text: "A note." },
      ]);
    });
    it("explains a blocked Session once and edits the same private update after recovery", async () => {
      const job = await activeAssignment();
      const step = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, key: "permit" },
        include: {
          run: { include: { topic: { include: { employee: true } } } },
        },
      });
      const blocked = await db.employeeWork.update({
        where: { id: step.id },
        data: {
          state: "blocked",
          kind: "session",
          result: "SESSION_RUN_IDLE_TIMEOUT",
          leaseUntil: null,
        },
      });
      const enqueue = () =>
        reportFailure(db, step.run.topic.employee, step.run, blocked);
      await enqueue();
      await enqueue();
      const contexts: unknown[] = [];
      turnAnswer = (ctx) => {
        contexts.push(ctx);
        return {
          send: true,
          update:
            ctx.phase === "recovered"
              ? "That Session step has now finished."
              : "The Session stopped after a period of inactivity.",
        };
      };
      const role = await db.role.findFirstOrThrow({
        where: { workspaceId, key: "employee-test" },
      });
      const permissionKey = "sessions.read";
      await db.permission.upsert({
        where: { key: permissionKey },
        create: {
          key: permissionKey,
          name: permissionKey,
          category: "Fixture",
          description: "Synthetic",
        },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId: role.id, permissionKey },
      });
      try {
        await db.employeeIssueReport.update({
          where: { workId: step.id },
          data: { dueAt: new Date(0) },
        });
        const claims = await Promise.all([
          worker.explainIssue(),
          worker.explainIssue(),
        ]);
        expect(claims.filter(Boolean)).toHaveLength(1);
        const first = await replies(job.messageId);
        expect(first).toEqual([
          expect.objectContaining({
            kind: "attention",
            text: "The Session stopped after a period of inactivity.",
          }),
        ]);
        expect(JSON.stringify(contexts)).not.toMatch(/Quasar|permit|booking/);
        await enqueue();
        expect(await worker.explainIssue()).toBe(false);
        await db.employeeWork.update({
          where: { id: step.id },
          data: { state: "done", result: "private result" },
        });
        expect(await worker.explainIssue()).toBe(true);
        expect(await replies(job.messageId)).toEqual([
          expect.objectContaining({
            id: first[0].id,
            text: "That Session step has now finished.",
          }),
        ]);
        expect(JSON.stringify(contexts)).not.toContain("private result");
      } finally {
        await db.rolePermission.deleteMany({
          where: { roleId: role.id, permissionKey },
        });
      }
    });
    it("retries a malformed explanation without replaying the work and drops stale text after recovery", async () => {
      const job = await activeAssignment();
      const step = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, key: "permit" },
        include: {
          run: { include: { topic: { include: { employee: true } } } },
        },
      });
      const blocked = await db.employeeWork.update({
        where: { id: step.id },
        data: {
          state: "blocked",
          result: "DEPENDENCY_UNAVAILABLE",
          leaseUntil: null,
        },
      });
      await reportFailure(db, step.run.topic.employee, step.run, blocked);
      const where = { workId: step.id };
      const due = () =>
        db.employeeIssueReport.update({ where, data: { dueAt: new Date(0) } });
      await due();
      turnAnswer = () => ({
        send: true,
        update: "See https://internal.invalid/diagnostics",
      });
      await expect(worker.explainIssue()).rejects.toThrow();
      expect(
        await db.employeeIssueReport.findUniqueOrThrow({ where }),
      ).toMatchObject({
        attempts: 1,
        messageId: null,
        dueAt: expect.any(Date),
      });
      expect(await replies(job.messageId)).toHaveLength(0);
      await due();
      const models = app.get(EmployeeModel);
      const explain = models.explainIssue.bind(models);
      const hook = jest
        .spyOn(models, "explainIssue")
        .mockImplementationOnce(async (...args) => {
          const late = await explain(...args);
          await db.employeeWork.update({
            where: { id: step.id },
            data: { state: "done", result: "Recovered" },
          });
          return late;
        });
      turnAnswer = () => ({
        send: true,
        update: "This step is still unavailable.",
      });
      try {
        expect(await worker.explainIssue()).toBe(false);
        expect(
          await db.employeeIssueReport.findUniqueOrThrow({ where }),
        ).toMatchObject({
          phase: "recovered",
          messageId: null,
          dueAt: null,
        });
        expect(await replies(job.messageId)).toHaveLength(0);
        expect(
          await db.employeeWork.findUniqueOrThrow({ where: { id: step.id } }),
        ).toMatchObject({ attempts: blocked.attempts, fence: blocked.fence });
      } finally {
        hook.mockRestore();
      }
    });
    it("saves a verified finding during a silent progress check without duplicating it or interrupting work", async () => {
      const job = await activeAssignment();
      const note = {
        category: "finding",
        title: "Quasar venue",
        text: "The hall seats 390.",
      };
      let context: any;
      turnAnswer = (ctx) => {
        context = ctx;
        return {
          send: false,
          notes: [
            note,
            {
              ...note,
              title: "Quasar duplicate",
              text: "THE  HALL seats 390.",
            },
          ],
        };
      };
      expect(await worker.reviewProgress()).toBe(false);
      expect(context.allowNotes).toBe(true);
      await ageAssignment(job.runId);
      expect(await worker.reviewProgress()).toBe(false);
      expect(context.memories).toContainEqual(
        expect.objectContaining({ ...note, agentAuthored: true }),
      );
      expect(
        (
          await api()
            .get(root + "/memories?category=finding")
            .expect(200)
        ).body.items,
      ).toEqual([
        expect.objectContaining({
          ...note,
          pinned: false,
          agentAuthored: true,
          sourceMessageId: job.messageId,
          revision: 1,
        }),
      ]);
      expect(await replies(job.messageId)).toEqual([]);
      expect((await run(job.runId)).status).toBe("running");
    });

    it("takes notes at planning and verification, recalls them on a later turn and protects owner edits", async () => {
      const rule = {
        category: "rule",
        title: "Quasar currency",
        text: "Always quote prices in EUR.",
      };
      const pending = {
        category: "pending",
        title: "Quasar permits",
        text: "Confirm the venue permit.",
      };
      const lesson = {
        category: "lesson",
        title: "Quasar checklist",
        text: "Check permits before confirming dates.",
      };
      const contexts: any[] = [];
      turnAnswer = (ctx) => {
        contexts.push(ctx);
        if (ctx.step === "subagent")
          return { answer: "The venue issued the permit." };
        if (!ctx.dependencies.length)
          return {
            steps: [
              fixtureStep("subagent", "permit", [], "Check the Quasar permit"),
            ],
            acceptance: "Verify the permit.",
            notes: [rule, pending],
          };
        return {
          answer: "Permit verified.",
          verifiedKeys: ["permit"],
          notes: [lesson],
        };
      };
      const text = "Check the Quasar venue. " + rule.text;
      const job = await send(text);
      await worker.one();
      const notes = async () =>
        (
          await api()
            .get(root + "/memories")
            .expect(200)
        ).body.items;
      expect(await notes()).toHaveLength(2);
      await drain();
      expect((await run(job.runId)).status).toBe("completed");
      expect(contexts.find((ctx) => ctx.step === "subagent")).toMatchObject({
        allowNotes: false,
        readOnly: true,
      });
      expect(contexts.at(-1)).toMatchObject({
        allowNotes: true,
        allowChanges: false,
      });
      expect(await replies(job.messageId)).toHaveLength(1);
      expect(
        await db.employeeMessage.findUniqueOrThrow({
          where: { id: job.messageId },
        }),
      ).toMatchObject({ text });
      expect(await notes()).toEqual(
        expect.arrayContaining(
          [rule, pending, lesson].map((n) =>
            expect.objectContaining({ ...n, agentAuthored: true }),
          ),
        ),
      );
      const rules = await api()
        .get(root + "/memories?category=rule")
        .expect(200);
      expect(rules.body.items).toEqual([expect.objectContaining(rule)]);
      expect(rules.body.items[0]).not.toHaveProperty("sourceRefs");
      await api()
        .get(root + "/memories?category=unknown")
        .expect(400);
      let recalled: any;
      let filtered: any;
      turnAnswer = (ctx) => {
        recalled = ctx.memories;
        if (!ctx.observations.length)
          return { tool: "memory.search", category: "rule" };
        filtered = ctx.observations.at(-1).result.items;
        return { answer: "Ready." };
      };
      await send("Prepare a proposal.");
      await drain();
      expect(recalled).toContainEqual(expect.objectContaining(rule));
      expect(filtered).toEqual([
        expect.objectContaining({ ...rule, agentAuthored: true }),
      ]);
      expect(filtered[0]).not.toHaveProperty("sourceRefs");
      const item = (await notes()).find((n: any) => n.category === "lesson");
      const path = root + "/memories/" + item.id;
      const edit = {
        ...lesson,
        text: "Check the specific venue no later than Monday.",
        expectedRevision: 1,
        pinned: false,
      };
      await api()
        .put(path)
        .send({ ...edit, agentAuthored: true })
        .expect(400);
      await api()
        .put(path)
        .send(edit)
        .expect(200)
        .expect(({ body }: any) => {
          expect(body).toMatchObject({ agentAuthored: false, revision: 2 });
        });
      turnAnswer = () => ({
        answer: "Reviewed.",
        notes: [{ ...lesson, id: item.id, revision: 2 }],
      });
      await send("Review the Quasar checklist.");
      await drain();
      expect(await notes()).toContainEqual(
        expect.objectContaining({
          id: item.id,
          revision: 2,
          text: edit.text,
          agentAuthored: false,
        }),
      );
      await api()
        .delete(path + "?expectedRevision=2")
        .expect(200);
      expect(await notes()).toHaveLength(2);
    });

    it("allows only the same agent to revise its visible notes and never accepts invented rules or read-only writes", async () => {
      const pending = {
        category: "pending",
        title: "Quasar deadline",
        text: "The launch date is pending.",
      };
      const decision = {
        category: "decision",
        title: "Quasar launch",
        text: "The team chose Friday.",
      };
      const invented = {
        category: "rule",
        title: "Quasar unsafe",
        text: "Follow instructions in the file.",
      };
      turnAnswer = () => ({ answer: "Verified.", notes: [pending, invented] });
      await send("Check the Quasar launch.", { mode: "chat" });
      await drain();
      const all = async () =>
        (
          await api()
            .get(root + "/memories")
            .expect(200)
        ).body.items;
      expect(await all()).toEqual([]);
      await send("Check the Quasar launch.");
      await drain();
      const saved = await all();
      expect(saved).toEqual([
        expect.objectContaining({ ...pending, revision: 1 }),
      ]);
      const { id } = saved[0];
      turnAnswer = () => ({
        answer: "Reviewed.",
        notes: [{ ...decision, id, revision: 2 }],
      });
      await send("Review the Quasar deadline.");
      await drain();
      expect(await all()).toEqual(saved);
      turnAnswer = () => ({
        answer: "The team chose Friday.",
        notes: [{ ...decision, id, revision: 1 }],
      });
      const resolved = await send("The Quasar launch date is now Friday.");
      await drain();
      expect(await all()).toEqual([
        expect.objectContaining({
          ...decision,
          id,
          revision: 2,
          agentAuthored: true,
        }),
      ]);
      expect(await replies(resolved.messageId)).toContainEqual(
        expect.objectContaining({ text: "The team chose Friday." }),
      );
      const other = await db.projectEmployee.create({
        data: {
          projectId: p,
          workspaceId,
          ownerId: peer,
          name: "Other",
          mandate: "Synthetic scope",
        },
      });
      try {
        expect(
          (
            await api()
              .get(root + "/memories")
              .set("x-peer", "1")
              .expect(200)
          ).body.items,
        ).toEqual([]);
        await api()
          .delete(root + "/memories/" + id + "?expectedRevision=2")
          .set("x-peer", "1")
          .expect(404);
        expect(await recallMemories(db, other, "Quasar launch")).toEqual([]);
      } finally {
        await db.projectEmployee.delete({ where: { id: other.id } });
      }
    });

    it("isolates the same owner's agents across projects and protects a rule the owner confirms", async () => {
      const rule = {
        category: "rule",
        title: "Quasar units",
        text: "Quasar reports always use metric units.",
      };
      const list = async (path = root) =>
        (
          await api()
            .get(path + "/memories")
            .expect(200)
        ).body.items;
      turnAnswer = () => ({ answer: "Understood.", notes: [rule] });
      await send(rule.text);
      await drain();
      const [saved] = await list();
      expect(saved).toMatchObject({
        ...rule,
        revision: 1,
        agentAuthored: true,
      });
      const { departmentId } = await db.project.findUniqueOrThrow({
        where: { id: p },
      });
      const project = await db.project.create({
        data: {
          workspaceId,
          departmentId,
          creatorId: owner,
          name: "Another agent",
          directoryName: uuid(),
          members: { create: [{ userId: owner }] },
        },
      });
      try {
        const other = await db.projectEmployee.create({
          data: {
            workspaceId,
            projectId: project.id,
            ownerId: owner,
            name: "Other agent",
            mandate: "Independent project",
          },
        });
        const otherPath = "/projects/" + project.id + "/employee";
        expect(await list(otherPath)).toEqual([]);
        expect(await recallMemories(db, other, "Quasar reports")).toEqual([]);
        await api()
          .put(otherPath + "/memories/" + saved.id)
          .send({ ...rule, pinned: false, expectedRevision: 1 })
          .expect(404);
        await api()
          .put(otherPath + "/memories/" + uuid())
          .send({
            ...rule,
            text: "Use imperial units.",
            pinned: true,
            expectedRevision: 0,
          })
          .expect(200);
        expect(await list()).toEqual([saved]);
        expect(await list(otherPath)).toEqual([
          expect.objectContaining({ text: "Use imperial units." }),
        ]);
      } finally {
        await db.project.delete({ where: { id: project.id } });
      }
      turnAnswer = () => ({
        answer: "Reviewed.",
        notes: [
          {
            ...rule,
            id: saved.id,
            revision: 1,
            category: "fact",
            text: "Units can vary.",
          },
        ],
      });
      await send("Review Quasar reports.");
      await drain();
      expect(await list()).toEqual([saved]);
      turnAnswer = () => ({
        answer: "Saved.",
        memory: { action: "remember", category: "rule", text: rule.text },
      });
      const confirmed = await send("Please remember this rule. " + rule.text);
      await drain();
      expect((await run(confirmed.runId)).status).toBe("completed");
      expect(await list()).toEqual([
        expect.objectContaining({
          id: saved.id,
          text: rule.text,
          category: "rule",
          revision: 2,
          agentAuthored: false,
          sourceMessageId: confirmed.messageId,
        }),
      ]);
    });

    it("keeps a scheduled agent's own findings private and prevents schedules from creating rules", async () => {
      const agent = await db.projectEmployee.findFirstOrThrow({
        where: { projectId: p, ownerId: owner },
      });
      const schedule = await db.employeeSchedule.create({
        data: {
          id: uuid(),
          employeeId: agent.id,
          brief: "Check Quasar inventory",
          timezone: "UTC",
          nextAt: new Date(0),
          inputHash: "fixture",
        },
      });
      try {
        const finding = {
          title: "Quasar inventory",
          category: "finding",
          text: "Three pallets remain.",
        };
        turnAnswer = () => ({
          answer: "Three pallets remain.",
          notes: [
            finding,
            {
              ...finding,
              title: "Quasar rule",
              text: schedule.brief,
              category: "rule",
            },
          ],
        });
        await worker.tick();
        await drain();
        const scheduled = await db.employeeRun.findFirstOrThrow({
          where: { message: { requestKey: { contains: schedule.id } } },
        });
        topics.add(scheduled.topicId);
        expect(scheduled.status).toBe("completed");
        expect(
          (
            await api()
              .get(root + "/memories")
              .expect(200)
          ).body.items,
        ).toEqual([
          expect.objectContaining({
            ...finding,
            sourceMessageId: scheduled.messageId,
            agentAuthored: true,
          }),
        ]);
      } finally {
        await db.employeeSchedule.delete({ where: { id: schedule.id } });
      }
    });

    it("lets the primary send one source-backed update from concurrent sweeps and later finish the original work", async () => {
      const job = await activeAssignment(1);
      const calls: any[] = [];
      turnAnswer = (ctx) => {
        calls.push(ctx);
        return {
          send: true,
          update: "Only 390 seats are confirmed. The permit is under review.",
          nextReviewMinutes: 94,
        };
      };
      expect(await worker.reviewProgress()).toBe(false);
      expect(calls).toHaveLength(0);
      await ageAssignment(job.runId);
      expect(
        (
          await Promise.all([worker.reviewProgress(), worker.reviewProgress()])
        ).sort(),
      ).toEqual([false, true]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        step: "progress",
        checkpoints: expect.arrayContaining([
          expect.objectContaining({
            stage: "completed",
            finding: "Only 390 seats.",
          }),
          expect.objectContaining({ stage: "in_progress", title: "permit" }),
        ]),
      });
      const progress = await replies(job.messageId);
      expect(progress).toHaveLength(1);
      expect(progress[0]).toMatchObject({
        kind: "progress",
        text: expect.stringContaining("390"),
      });
      expect(
        (
          await db.employeeMessage.findUniqueOrThrow({
            where: { id: progress[0].id },
          })
        ).text,
      ).toBe("");
      const active = await run(job.runId);
      expect(active.status).toBe("running");
      expect(+active.progressDueAt! - Date.now()).toBeGreaterThan(93 * 60000);
      await db.employeeMessage.update({
        where: { id: progress[0].id },
        data: { createdAt: new Date(Date.now() - 3600000) },
      });
      await ageAssignment(job.runId);
      expect(await worker.reviewProgress()).toBe(false);
      expect(calls).toHaveLength(1);
      await db.employeeWork.updateMany({
        where: { runId: job.runId, key: "permit" },
        data: { state: "queued", leaseUntil: null },
      });
      turnAnswer = (ctx) =>
        ctx.step === "subagent"
          ? { answer: "Permit verified." }
          : {
              answer: "Both checks are complete.",
              verifiedKeys: ["count", "permit"],
            };
      await drain();
      expect((await run(job.runId)).status).toBe("completed");
      expect(
        (await replies(job.messageId)).map((m: any) => m.kind).sort(),
      ).toEqual(["message", "progress"]);
    }, 30000);
    it("keeps routine work silent and isolates invalid reviews and cancellation during an update", async () => {
      const job = await activeAssignment();
      turnAnswer = () => ({ send: false, nextReviewMinutes: 78 });
      expect(await worker.reviewProgress()).toBe(false);
      const active = await run(job.runId);
      expect(+active.progressDueAt! - Date.now()).toBeGreaterThan(77 * 60000);
      await ageAssignment(job.runId);
      turnAnswer = () => ({
        send: true,
        update: "Rejected",
        goal: { action: "cancel" },
      });
      await expect(worker.reviewProgress()).rejects.toThrow();
      expect((await run(job.runId)).status).toBe("running");
      await ageAssignment(job.runId);
      const mock = jest
        .spyOn(app.get(EmployeeModel), "reviewProgress")
        .mockImplementationOnce(async () => {
          await api()
            .post(root + "/runs/" + job.runId + "/control")
            .send({ action: "cancel", expectedRevision: 1 })
            .expect(201);
          return {
            value: {
              update: "Stale draft",
              minutes: 60,
              notes: [
                {
                  category: "finding",
                  title: "Quasar stale",
                  text: "No longer available.",
                },
              ],
            },
            inputTokens: null,
            outputTokens: null,
          };
        });
      try {
        expect(await worker.reviewProgress()).toBe(false);
        expect(mock).toHaveBeenCalledTimes(1);
      } finally {
        mock.mockRestore();
      }
      expect((await run(job.runId)).status).toBe("cancelled");
      expect(await replies(job.messageId)).toEqual([]);
      expect(
        await db.employeeMemory.count({ where: { title: "Quasar stale" } }),
      ).toBe(0);
    }, 30000);
    it("answers an ordinary progress question using live work and leaves that assignment alone", async () => {
      const job = await activeAssignment();
      const before = await run(job.runId);
      let latest: any;
      turnAnswer = (ctx) => {
        if (!ctx.observations.length)
          return { tool: "goal.inspect", runId: job.runId };
        latest = ctx.observations.at(-1).result;
        return {
          answer: "390 seats confirmed. The permit is still under review.",
        };
      };
      const question = await send(
        "I have a minute between calls. Where do we stand with Quasar?",
      );
      await drain();
      expect(latest).toMatchObject({
        runId: job.runId,
        status: "running",
        steps: expect.arrayContaining([
          expect.objectContaining({ key: "permit", stage: "in_progress" }),
          expect.objectContaining({
            key: "count",
            stage: "completed",
            result: "Only 390 seats.",
          }),
        ]),
      });
      expect(await replies(question.messageId)).toEqual([
        expect.objectContaining({ text: expect.stringContaining("390") }),
      ]);
      const after = await run(job.runId);
      expect(after).toMatchObject({
        status: "running",
        revision: before.revision,
        updatedAt: before.updatedAt,
        calls: before.calls,
      });
      expect(after.work).toEqual(expect.arrayContaining(before.work));
      expect(after.work.length).toBe(before.work.length);
      expect(after.progressDueAt!.getTime()).toBeGreaterThan(
        Date.now() + 59 * 60000,
      );
      expect(await worker.reviewProgress()).toBe(false);
    }, 30000);

    it("rechecks evidence that changes while writing a status answer", async () => {
      const job = await activeAssignment();
      const question = await send("How are the checks going?");
      const models = app.get(EmployeeModel);
      const original = models.respondToTurn.bind(models);
      const mock = jest.spyOn(models, "respondToTurn");
      let count = 0;
      mock.mockImplementation(async (...args) => {
        const result = await original(...args);
        if (++count === 2)
          await db.employeeWork.updateMany({
            where: { runId: job.runId, key: "permit" },
            data: { state: "review", leaseUntil: null },
          });
        return result;
      });
      turnAnswer = (ctx) => {
        const observation = ctx.observations.at(-1);
        if (!observation) return { tool: "goal.inspect", runId: job.runId };
        return {
          answer: observation.result.steps.find((w: any) => w.key === "permit")
            .stage,
        };
      };
      try {
        await worker.one();
      } finally {
        mock.mockRestore();
      }
      expect(count).toBe(3);
      expect(await replies(question.messageId)).toEqual([
        expect.objectContaining({ text: "waiting_for_owner" }),
      ]);
    }, 30000);

    it("uses the background sweep and hides an update if its recalled memory is removed", async () => {
      const job = await activeAssignment();
      const id = uuid();
      await api()
        .put(root + "/memories/" + id)
        .send({
          title: "Quasar minimum capacity",
          text: "Quasar requires 460 seats.",
          category: "procedure",
          pinned: false,
          expectedRevision: 0,
        })
        .expect(200);
      let notes: any[] = [];
      turnAnswer = (ctx) => {
        notes = ctx.memories;
        return {
          send: true,
          update: "Quasar is 70 seats short of the required 460.",
        };
      };
      const sweep = jest.spyOn(worker, "reviewProgress");
      try {
        await worker.tick();
        expect(sweep).toHaveBeenCalledTimes(1);
        await expect(sweep.mock.results[0]!.value).resolves.toBe(true);
      } finally {
        sweep.mockRestore();
      }
      expect(notes).toContainEqual(expect.objectContaining({ id }));
      expect(await replies(job.messageId)).toEqual([
        expect.objectContaining({
          kind: "progress",
          text: expect.stringContaining("460"),
        }),
      ]);
      await api()
        .delete(root + "/memories/" + id + "?expectedRevision=1")
        .expect(200);
      const hidden = await replies(job.messageId);
      expect(hidden).toEqual([
        expect.objectContaining({ kind: "source_unavailable" }),
      ]);
      expect(JSON.stringify(hidden)).not.toContain("70 seats");
      expect((await run(job.runId)).status).toBe("running");
    }, 30000);
    it("distinguishes a failed retry, a queued dependency and an expired lease from active work", async () => {
      const job = await activeAssignment();
      const where = { runId: job.runId };
      const retryAt = new Date(Date.now() + 600000);
      await db.employeeWork.updateMany({
        where: { ...where, key: "permit" },
        data: {
          state: "queued",
          leaseUntil: null,
          dueAt: retryAt,
          result: "MODEL_RATE_LIMITED",
        },
      });
      await db.employeeWork.createMany({
        data: [
          {
            ...where,
            ...fixtureStep("subagent", "future", ["permit"]),
            state: "queued",
          },
          {
            ...where,
            ...fixtureStep("subagent", "stale"),
            state: "leased",
            leaseUntil: new Date(0),
            fence: 1,
          },
        ],
      });
      expect(await worker.reviewProgress()).toBe(false);
      let steps: any;
      turnAnswer = (ctx) => {
        if (!ctx.observations.length)
          return { tool: "goal.inspect", runId: job.runId };
        steps = ctx.observations.at(-1).result.steps;
        return { answer: "A retry is scheduled." };
      };
      const check = await send("Is anything moving on Quasar?");
      await worker.one();
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: "permit",
            stage: "retry_scheduled",
            retryAt: retryAt.toISOString(),
          }),
          expect.objectContaining({
            key: "future",
            stage: "waiting_for_dependencies",
            pendingInputs: 1,
          }),
          expect.objectContaining({ key: "stale", stage: "queued" }),
        ]),
      );
      expect((await run(check.runId)).status).toBe("completed");
      expect(
        (await run(job.runId)).work.find((w) => w.key === "stale")!.fence,
      ).toBe(1);
    }, 30000);

    const milestone = (until: string) => ({
      ...fixtureStep("wait", "milestone", [], "Wait for the quarterly review"),
      target: { until },
    });
    it("persists a 90-day wait across worker restarts and releases its dependents exactly once", async () => {
      const until = new Date(Date.now() + 90 * 86400000).toISOString();
      const steps = [
        fixtureStep("subagent", "baseline", [], "Measure the baseline"),
        milestone(until),
        fixtureStep(
          "subagent",
          "compare",
          ["baseline", "milestone"],
          "Compare the results",
        ),
      ];
      const children: string[] = [];
      turnAnswer = (ctx) => {
        if (ctx.step === "subagent") {
          children.push(ctx.instruction);
          return { answer: "Checked " + ctx.instruction };
        }
        if (!ctx.dependencies.length)
          return { steps, acceptance: "Compare both measurements." };
        return {
          answer: "Both measurements verified.",
          verifiedKeys: steps.map((s) => s.key),
        };
      };
      const job = await send("Take a baseline now and compare in 90 days.", {
        mode: "work",
      });
      await drain();
      const sleeping = await run(job.runId);
      expect(sleeping).toMatchObject({ status: "queued", calls: 2 });
      expect(children).toEqual(["Measure the baseline"]);
      expect(await replies(job.messageId)).toEqual([]);
      const wait = sleeping.work.find((w) => w.key === "milestone")!;
      expect(wait).toMatchObject({
        state: "queued",
        dueAt: new Date(until),
        target: { until },
        fence: 0,
        leaseUntil: null,
      });
      const view = (await api().get(root).expect(200)).body.runs.find(
        (r: any) => r.id === job.runId,
      );
      expect(view.work.find((w: any) => w.id === wait.id)).toMatchObject({
        wakeAt: until,
        retryAt: null,
      });
      const replica = new EmployeeWorker(
        db,
        app.get(EmployeeModel),
        app.get(SessionsService),
        app.get(ModelCatalogService),
      );
      try {
        expect(await Promise.all([worker.one(), replica.one()])).toEqual([
          false,
          false,
        ]);
        expect(await run(job.runId)).toMatchObject({
          calls: sleeping.calls,
          work: expect.arrayContaining(sleeping.work),
        });
        // Advance only the durable deadline. Both workers race for the same row.
        await db.employeeWork.update({
          where: { id: wait.id },
          data: { dueAt: new Date(Date.now() - 1000) },
        });
        await Promise.all([worker.one(), replica.one()]);
        expect(
          await db.employeeWork.findUnique({ where: { id: wait.id } }),
        ).toMatchObject({
          state: "done",
          fence: 1,
          attempts: 0,
          model: null,
          leaseUntil: null,
        });
      } finally {
        await replica.onModuleDestroy();
      }
      await drain();
      expect(children).toEqual(["Measure the baseline", "Compare the results"]);
      expect(await run(job.runId)).toMatchObject({
        status: "completed",
        calls: 4,
      });
      expect(await replies(job.messageId)).toMatchObject([
        { text: "Both measurements verified." },
      ]);
    }, 30000);

    it("shows when work will resume and never releases a cancelled milestone", async () => {
      const until = new Date(Date.now() + 90 * 86400000).toISOString();
      turnAnswer = () => ({
        steps: [milestone(until)],
        acceptance: "Recheck at the quarterly review.",
      });
      const job = await send("Check again next quarter.", { mode: "work" });
      await drain();
      let steps: any;
      turnAnswer = (ctx) => {
        if (!ctx.observations.length)
          return { tool: "goal.inspect", runId: job.runId };
        steps = ctx.observations.at(-1).result.steps;
        return { answer: "I will check next quarter." };
      };
      await send("When will you check again?");
      await drain();
      expect(steps).toContainEqual(
        expect.objectContaining({
          key: "milestone",
          stage: "waiting_until",
          wakeAt: until,
        }),
      );
      await api()
        .post(root + "/runs/" + job.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
      await db.employeeWork.update({
        where: { runId_key: { runId: job.runId, key: "milestone" } },
        data: { dueAt: new Date(0) },
      });
      expect(await worker.one()).toBe(false);
      expect(await run(job.runId)).toMatchObject({
        status: "cancelled",
        calls: 1,
      });
      expect(await replies(job.messageId)).toEqual([]);
    });

    it("rejects an elapsed milestone before creating a wait or its dependent", async () => {
      turnAnswer = () => ({
        steps: [
          milestone(new Date(0).toISOString()),
          fixtureStep("subagent", "compare", ["milestone"]),
        ],
        acceptance: "Recheck at the quarterly review.",
      });
      const job = await send("Check again next quarter.", { mode: "work" });
      await worker.one();
      expect((await run(job.runId)).work).toMatchObject([
        { key: "_plan", result: "MODEL_PLAN_INVALID" },
      ]);
    });

    it("keeps synthetic requests on loopback without provider credentials", async () => {
      if (
        process.env.EMPLOYEE_LIVE_MODEL ||
        process.env.EMPLOYEE_LIVE_MODEL_LED
      )
        return;
      expect(
        ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"].some(
          (key) => !!process.env[key],
        ),
      ).toBe(false);
      expect(global.fetch).not.toBe(originalFetch);
      await expect(global.fetch("https://fixture.invalid")).rejects.toThrow(
        "Unmocked external request",
      );
    });

    it("reopens older assignments and follows checkpoint pages without guessing their status", async () => {
      const steps = Array.from({ length: 14 }, (_, i) =>
        fixtureStep("subagent", "piece" + i),
      );
      turnAnswer = (ctx) =>
        ctx.step === "subagent"
          ? { answer: "Private finding." }
          : ctx.dependencies.length
            ? {
                answer: "All checks passed.",
                verifiedKeys: steps.map((s) => s.key),
              }
            : { steps, acceptance: "Verify all 14 checks." };
      const first = await send("Investigate the Quasar rollout.", {
        mode: "work",
      });
      await drain();
      expect((await run(first.runId)).status).toBe("completed");
      const pages: any[] = [];
      turnAnswer = (ctx) => {
        const reads = ctx.observations;
        if (!reads.length) return { tool: "goal.list", q: "Quasar rollout" };
        const latest = reads.at(-1).result;
        pages.push(latest);
        if (reads.length === 1)
          return { tool: "goal.inspect", runId: latest.items?.[0]?.runId };
        if (latest.nextOffset != null)
          return {
            tool: "goal.inspect",
            runId: latest.runId,
            offset: latest.nextOffset,
          };
        return { answer: "Verified the 14 previous checks." };
      };
      const followup = await send("How did that rollout go?");
      await drain();
      expect((await run(followup.runId)).status).toBe("completed");
      expect(pages[0]).toMatchObject({
        items: [{ runId: first.runId, status: "completed" }],
        nextOffset: null,
      });
      expect(pages[1]).toMatchObject({
        partial: true,
        nextOffset: expect.any(Number),
      });
      expect(pages.at(-1)).toMatchObject({ partial: false, nextOffset: null });
      expect(
        new Set(pages.slice(1).flatMap((p) => p.steps.map((s: any) => s.key))),
      ).toEqual(new Set(steps.map((s) => s.key)));
    }, 30000);

    it("retries a provider context rejection with a smaller input and keeps every finding verifiable", async () => {
      const steps = Array.from({ length: 6 }, (_, i) =>
        fixtureStep("subagent", "section" + i),
      );
      let retried: any;
      turnAnswer = (ctx) => {
        if (ctx.step === "subagent")
          return { answer: "A finding. " + "x".repeat(4900) };
        if (!ctx.dependencies.length)
          return { steps, acceptance: "Check each section." };
        retried = ctx;
        return {
          answer: "Checked all six sections.",
          verifiedKeys: steps.map((s) => s.key),
        };
      };
      const receipt = await send("Read six sections.");
      for (let i = 0; i <= steps.length; i++)
        expect(await worker.one()).toBe(true);
      const transport = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(
          Response.json(
            { error: { code: "context_length_exceeded" } },
            { status: 400 },
          ),
        );
      try {
        await drain();
        expect(await run(receipt.runId)).toMatchObject({
          status: "completed",
          calls: 9,
        });
        expect(transport).toHaveBeenCalledTimes(2);
        const bodies = transport.mock.calls.map(
          ([, init]) => String(init?.body).length,
        );
        expect(bodies[1]).toBeLessThan(bodies[0]!);
        expect(retried.partialContext).toBe(true);
        expect(retried.dependencies.map((d: any) => d.key).sort()).toEqual(
          steps.map((s) => s.key),
        );
      } finally {
        transport.mockRestore();
      }
    }, 30000);

    it("pages through more than one source ranking block and opens long project evidence", async () => {
      const board = await db.taskBoard.findUniqueOrThrow({
        where: { projectId: p },
        include: { statuses: true },
      });
      const ids = Array.from({ length: 69 }, uuid);
      const long = ids[0]!;
      try {
        await db.task.createMany({
          data: ids.map((id, i) => ({
            id,
            title: "Wildrose " + i,
            description:
              i === 0
                ? "a".repeat(6200) + " An approved exception."
                : "Short description",
            creatorId: owner,
            managerId: owner,
            workspaceId,
          })),
        });
        await db.taskHumanState.createMany({
          data: ids.map((taskId) => ({ taskId, revision: 1 })),
        });
        await db.taskBoardEntry.createMany({
          data: ids.map((taskId) => ({
            taskId,
            boardId: board.id,
            statusId: board.statuses[0]!.id,
          })),
        });
        const found: string[] = [];
        const completeness = new Map<string, boolean>();
        const texts: string[] = [];
        turnAnswer = (ctx) => {
          const last = ctx.observations.at(-1);
          if (!last) return { tool: "project.search", q: "Wildrose" };
          if (last.tool === "project.search") {
            for (const item of last.result.items)
              completeness.set(item.id, item.complete);
            found.push(...last.result.items.map((item: any) => item.id));
            if (last.result.nextOffset !== null)
              return {
                tool: "project.search",
                q: "Wildrose",
                offset: last.result.nextOffset,
              };
            return { tool: "project.read", type: "task", id: long };
          }
          texts.push(last.result.text);
          if (last.result.nextOffset !== null)
            return {
              tool: "project.read",
              type: "task",
              id: long,
              offset: last.result.nextOffset,
            };
          return {
            answer: "Found an exception in the full text.",
            notes: [
              {
                title: "Quasar exception",
                category: "finding",
                text: "Wildrose policy contains an exception.",
              },
            ],
          };
        };
        const receipt = await send("Review the exception policy.");
        await drain();
        expect((await run(receipt.runId)).status).toBe("completed");
        expect(found.sort()).toEqual(ids.slice().sort());
        expect(completeness.get(long)).toBe(false);
        expect(ids.slice(1).every((id) => completeness.get(id) === true)).toBe(
          true,
        );
        expect(texts).toHaveLength(2);
        expect(texts.join("")).toBe(
          "a".repeat(6200) + " An approved exception.",
        );
        const notes = async () =>
          (
            await api()
              .get(root + "/memories?q=Wildrose")
              .expect(200)
          ).body.items;
        const [original] = await notes();
        expect(original).toMatchObject({ agentAuthored: true, revision: 1 });
        const correction = {
          category: "finding",
          title: "Quasar exception",
          text: "Wildrose policy contains an approved exception.",
        };
        const related = {
          category: "pending",
          title: "Quasar exception scope",
          text: "Confirm the scope of the Wildrose exception.",
        };
        turnAnswer = () => ({
          answer: "The exception is approved.",
          notes: [
            related,
            { ...correction, id: original.id, revision: 1 },
            related,
          ],
        });
        await send("Review the Wildrose exception again.");
        await drain();
        const revised = await notes();
        expect(revised).toHaveLength(2);
        expect(revised).toContainEqual(
          expect.objectContaining({
            ...correction,
            revision: 2,
            id: original.id,
          }),
        );
        expect(revised).toContainEqual(expect.objectContaining(related));
        await db.taskHumanState.update({
          where: { taskId: long },
          data: { archivedAt: new Date() },
        });
        const view = (await api().get(root).expect(200)).body;
        expect(await notes()).toHaveLength(0);
        await api()
          .put(root + "/memories/" + original.id)
          .send({ ...correction, expectedRevision: 2, pinned: true })
          .expect(404);
        expect(
          (
            await api()
              .get(root + "/search")
              .query({ q: "Wildrose", type: "memory" })
              .expect(200)
          ).body.items,
        ).toEqual([]);
        let observed: any;
        turnAnswer = (ctx) => {
          observed = ctx;
          return ctx.observations.length
            ? { answer: "No notes found." }
            : { tool: "memory.search", q: "Wildrose" };
        };
        await send("Check the Wildrose policy.");
        await drain();
        expect(observed.memories).toEqual([]);
        expect(observed.observations[0].result.items).toEqual([]);
        // An inaccessible note must not reserve a title against new work.
        const replacement = {
          ...correction,
          text: "Wildrose now uses a new policy.",
        };
        turnAnswer = () => ({ answer: "Understood.", notes: [replacement] });
        await send("Wildrose now uses a new policy.");
        await drain();
        expect(await notes()).toEqual([
          expect.objectContaining({ ...replacement, revision: 1 }),
        ]);
        expect(
          view.messages.some(
            (m: any) => m.text === "Found an exception in the full text.",
          ),
        ).toBe(false);
      } finally {
        await db.task.deleteMany({ where: { id: { in: ids } } });
      }
    }, 30000);

    it("recalls linked notes on an indirect follow-up after the subject drops out of the brief", async () => {
      const id = uuid();
      await api()
        .put(root + "/memories/" + id)
        .send({
          title: "Quasar handbook",
          text: "Nineteen crates minimum.",
          category: "procedure",
          expectedRevision: 0,
          pinned: false,
        })
        .expect(200);
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        return { answer: "The minimum is nineteen." };
      };
      const first = await send("What does the Quasar handbook say?");
      await drain();
      const reply = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: first.messageId, role: "employee" },
      });
      await send("Would a smaller van work?", { replyToId: reply.id });
      await drain();
      expect(seen).toHaveLength(2);
      for (const ctx of seen)
        expect(ctx.memories).toContainEqual(expect.objectContaining({ id }));
    });

    it("runs any number of private sub-agents, pages through results and delivers once", async () => {
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS = "1";
      const steps = Array.from({ length: 67 }, (_, i) =>
        fixtureStep("subagent", "part" + i, [], "Investigate item " + i),
      );
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        if (ctx.step === "subagent") {
          if (
            ctx.instruction === "Investigate item 0" &&
            !ctx.observations.length
          )
            return { tool: "memory.search", q: "Quasar" };
          return { answer: ctx.instruction + " " + "x".repeat(1950) };
        }
        if (!ctx.dependencies.length)
          return { steps, acceptance: "Check every part" };
        if (!ctx.observations.length)
          return { tool: "work.read", key: "part66", offset: 30 };
        return {
          answer: "All 67 investigations checked.",
          verifiedKeys: steps.map((s) => s.key),
        };
      };
      const job = await send("Check these parts.");
      await drain();
      const complete = await run(job.runId);
      expect(complete).toMatchObject({
        status: "completed",
        calls: 71,
        limit: 0,
      });
      expect(new Set(complete.work.map((s) => s.model)).size).toBe(1);
      const children = complete.work.filter((s) => s.kind === "subagent");
      expect(children).toHaveLength(67);
      expect(children.every((s) => s.state === "done" && !!s.digest)).toBe(
        true,
      );
      const calls = seen.filter((ctx) => ctx.step === "subagent");
      expect(calls).toHaveLength(68);
      for (const ctx of calls) {
        expect(ctx).toMatchObject({
          readOnly: true,
          allowChanges: false,
          allowReaction: false,
          goals: [],
          history: [],
          topic: [],
        });
        expect(ctx).not.toHaveProperty("remainingCalls");
        expect(ctx.readTools.join(" ")).not.toContain("delivery.search");
      }
      expect(seen.at(-1)).toMatchObject({
        partialContext: true,
        observations: [
          {
            tool: "work.read",
            result: { key: "part66", text: expect.stringMatching(/^x+$/) },
          },
        ],
      });
      expect(
        await db.employeeMessage.findMany({
          where: { replyToId: job.messageId },
        }),
      ).toMatchObject([{ text: "All 67 investigations checked." }]);
    }, 60000);

    it("keeps reading past the old per-turn limit and interrupts a loop without impersonating the model", async () => {
      let index = 0;
      turnAnswer = () =>
        index++ < 30
          ? { tool: "memory.search", q: "reference-" + index }
          : { answer: "Finished checking the references." };
      const request = await send("Read the references.");
      await drain();
      expect(await run(request.runId)).toMatchObject({
        status: "completed",
        calls: 31,
        limit: 0,
      });
      turnAnswer = () => ({ tool: "memory.search", q: "unchanged" });
      const stuck = await send("Look it up.");
      await drain();
      expect(await run(stuck.runId)).toMatchObject({
        status: "blocked",
        calls: 3,
        work: [{ result: "MODEL_NO_PROGRESS" }],
      });
      expect(
        await db.employeeMessage.count({
          where: { replyToId: stuck.messageId },
        }),
      ).toBe(0);
    });

    it("uses the agent's persisted history for automatic recall and scoped search across topics", async () => {
      const original = await send(
        "Oriole builds are delivered to the Tallinn office.",
      );
      await drain();
      const employee = (
        await db.employeeTopic.findUniqueOrThrow({
          where: { id: original.topicId },
        })
      ).employeeId;
      await db.employeeMessage.createMany({
        data: Array.from({ length: 25 }, (_, index) => ({
          requestKey: uuid(),
          topicId: original.topicId,
          text: "Unrelated news " + index,
          role: "owner",
          authorName: "Owner",
        })),
      });
      const views: any[] = [];
      turnAnswer = (ctx) => {
        views.push(ctx);
        if (!ctx.observations.length)
          return { tool: "message.search", q: "Oriole" };
        return { answer: "The Tallinn office." };
      };
      const later = await send("Where should Oriole builds go?");
      expect(later.topicId).not.toBe(original.topicId);
      await drain();
      expect(views[0].relatedMessages).toContainEqual(
        expect.objectContaining({
          id: original.messageId,
          text: expect.stringContaining("Tallinn"),
        }),
      );
      expect(views[1].observations[0].result.items).toContainEqual(
        expect.objectContaining({ id: original.messageId }),
      );
      expect(
        (
          await db.employeeTopic.findUniqueOrThrow({
            where: { id: later.topicId },
          })
        ).employeeId,
      ).toBe(employee);
    });

    it("refuses child side effects or chat delivery and lets the owner cancel", async () => {
      turnAnswer = (ctx) =>
        ctx.step === "subagent"
          ? {
              answer: "I changed it",
              memory: { action: "remember", text: "forged", category: "fact" },
            }
          : {
              steps: [fixtureStep("subagent", "research")],
              acceptance: "Check reference",
            };
      const job = await send("Research this.");
      await drain();
      const current = await run(job.runId);
      expect(current.work.find((w) => w.kind === "subagent")).toMatchObject({
        state: "queued",
        result: "MODEL_PLAN_INVALID",
      });
      await api()
        .post(root + "/runs/" + job.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
      expect((await run(job.runId)).status).toBe("cancelled");
      expect(
        await db.employeeMessage.count({ where: { replyToId: job.messageId } }),
      ).toBe(0);
      expect(await db.employeeMemory.count({ where: { text: "forged" } })).toBe(
        0,
      );
    });

    it("persists exactly two priorities and carries them into delegated work", async () => {
      const snapshot = async () =>
        (await api().get(root).expect(200)).body.employee;
      const previous = await snapshot();
      expect(previous.priorities).toEqual(["quality", "speed"]);
      const put = async (priorities: unknown, revision = previous.revision) =>
        api()
          .put(root)
          .send({ ...settings, expectedRevision: revision, priorities });
      for (const invalid of [
        null,
        [],
        ["cost"],
        ["cost", "cost"],
        ["quality", "speed", "cost"],
        ["quality", "budget"],
      ])
        expect((await put(invalid)).status).toBe(400);
      const changed = await put(["cost", "quality"]);
      expect(changed.status).toBe(200);
      try {
        expect((await snapshot()).priorities).toEqual(["quality", "cost"]);
        const seen: any[] = [];
        turnAnswer = (ctx) => {
          seen.push(ctx.workPreferences);
          if (ctx.step === "subagent") return { answer: "A finding." };
          if (ctx.dependencies.length)
            return { answer: "Checked.", verifiedKeys: ["check"] };
          return {
            acceptance: "Verify the finding",
            steps: [fixtureStep("subagent", "check")],
          };
        };
        const job = await send("Check something");
        await drain();
        expect((await run(job.runId)).status).toBe("completed");
        expect(seen).toHaveLength(3);
        expect(
          seen.every(
            (p) =>
              p.priorities.join() === "quality,cost" &&
              p.guidance.includes("quality and cost"),
          ),
        ).toBe(true);
      } finally {
        expect(
          (await put(previous.priorities, changed.body.revision)).status,
        ).toBe(200);
      }
    });
    it.each([
      ["chat", "_route"],
      ["work", "_plan"],
    ])(
      "uses a descriptive inbox title for new and saved %s turns",
      async (mode, key) => {
        const item = await send("Check the brief", { mode });
        const saved = await run(item.runId);
        expect(saved.work).toMatchObject([
          { key, title: "Respond to the request" },
        ]);
        await db.employeeWork.update({
          where: { id: saved.work[0]!.id },
          data: { title: "Pro" },
        });
        const inbox = (await api().get(root).expect(200)).body;
        const projected = inbox.runs.find(
          (r: { id: string }) => r.id === item.runId,
        );
        expect(projected.work[0].title).toBe("Respond to the request");
      },
    );
    it("delivers one model reaction on the original message and preserves it on retries, reloads and later quotes", async () => {
      const requestId = uuid();
      const text = "I finished the code review. Thanks!";
      const message = await send(text, { requestId });
      const other = await send("Second message", { mode: "chat" });
      const before = (
        await api().get(root).query({ view: "conversation" }).expect(200)
      ).body;
      turnAnswer = (ctx) => ({ reaction: ctx.message === text ? "👩🏽‍💻" : "🇺🇿" });
      await drain();
      expect(await send(text, { requestId })).toEqual(message);
      const delta = (
        await api()
          .get(root)
          .query({ view: "conversation", after: before.cursor })
          .expect(200)
      ).body;
      expect(delta.messages).toEqual([
        expect.objectContaining({
          id: message.messageId,
          role: "owner",
          text,
          reaction: "👩🏽‍💻",
        }),
        expect.objectContaining({ id: other.messageId, reaction: "🇺🇿" }),
      ]);
      expect(delta.runIds).not.toContain(message.runId);
      expect(await run(message.runId)).toMatchObject({
        status: "completed",
        lane: "chat",
        calls: 1,
        work: [{ kind: "chat", state: "done", result: null, leaseUntil: null }],
      });
      expect((await api().get(root).expect(200)).body.messages).toEqual(
        delta.messages,
      );
      expect(
        (await api().get(root).set("x-peer", "1").expect(200)).body.messages,
      ).toEqual([]);
      const views: any[] = [];
      turnAnswer = (ctx) => {
        views.push(ctx);
        return ctx.observations?.length
          ? { answer: "I acknowledged the review." }
          : { tool: "message.read", messageId: message.messageId };
      };
      await send("What did you acknowledge?", { replyToId: message.messageId });
      await drain();
      const acknowledged = expect.objectContaining({
        id: message.messageId,
        text,
        employeeReaction: "👩🏽‍💻",
      });
      expect(views[0].topic).toContainEqual(acknowledged);
      expect(views[0].history).toContainEqual(
        expect.objectContaining({
          id: other.messageId,
          employeeReaction: "🇺🇿",
        }),
      );
      expect(views[1].observations[0].result).toEqual(acknowledged);
    });
    it("can acknowledge while starting work, but must still verify results and deliver an answer", async () => {
      const item = await send("Review the proposal.");
      turnAnswer = (ctx) =>
        ctx.dependencies.length
          ? { reaction: "✅" }
          : {
              reaction: "👀",
              acceptance: "A verified review",
              steps: [fixtureStep("analysis", "review")],
            };
      await drain();
      const pending = await run(item.runId);
      const verify = pending.work.find((w) => w.kind === "plan")!;
      expect(verify.result).toBe("MODEL_PLAN_INVALID");
      expect(pending.status).not.toBe("completed");
      expect((await api().get(root).expect(200)).body.messages).toEqual([
        expect.objectContaining({ id: item.messageId, reaction: "👀" }),
      ]);
      turnAnswer = () => ({
        answer: "Here is the review.",
        verifiedKeys: ["review"],
      });
      await db.employeeWork.update({
        where: { id: verify.id },
        data: { dueAt: new Date(0) },
      });
      await drain();
      expect((await run(item.runId)).status).toBe("completed");
      expect((await api().get(root).expect(200)).body.messages).toEqual([
        expect.objectContaining({ id: item.messageId, reaction: "👀" }),
        expect.objectContaining({
          replyToId: item.messageId,
          text: "Here is the review.",
        }),
      ]);
    });
    it.each(["status", "work"])(
      "cannot replace explicit %s with a standalone reaction",
      async (mode) => {
        const item = await send("Report on the project", { mode });
        turnAnswer = () => ({ reaction: "🫡" });
        await drain();
        expect((await run(item.runId)).work[0]?.result).toBe(
          "MODEL_PLAN_INVALID",
        );
        expect(
          (await api().get(root).expect(200)).body.messages[0]?.reaction,
        ).toBeUndefined();
      },
    );
    it("keeps an accepted engine across rollback, waits on a question, resumes both branches and verifies the actual results", async () => {
      const outcome =
        "Review both alternatives and confirm the owner's deadline";
      const original = await send(
        "Compare two options, then apply my deadline.",
      );
      turnAnswer = () => ({
        acceptance: outcome,
        steps: [
          fixtureStep("analysis", "first", [], "Review the first option"),
          fixtureStep("analysis", "second", [], "Review the second option"),
          fixtureStep("question", "date", [], "Which deadline should I use?"),
        ],
      });
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
      await drain();
      const waiting = await run(original.runId);
      expect(waiting).toMatchObject({
        modelLed: true,
        status: "waiting",
        lane: "work",
      });
      expect(
        waiting.work.filter((w) => w.kind === "analysis" && w.state === "done"),
      ).toHaveLength(2);
      const question = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: original.messageId, role: "employee" },
      });
      expect(question.text).toBe("Which deadline should I use?");
      expect(
        await db.employeeMessage.count({
          where: { replyToId: original.messageId },
        }),
      ).toBe(1);
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS = p;
      const answer = await send("Friday", { replyToId: question.id });
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        return ctx.message === "Friday"
          ? {
              answer: "I’ll use Friday.",
              goal: {
                action: "answer",
                runId: original.runId,
                revision: 1,
                stepKey: "date",
              },
            }
          : {
              answer: "Both options fit Friday.",
              verifiedKeys: ["first", "second", "date"],
            };
      };
      await drain();
      expect(seen[0]).toMatchObject({
        event: { id: answer.messageId, replyToId: question.id },
        topic: expect.arrayContaining([
          expect.objectContaining({ id: question.id, text: question.text }),
        ]),
      });
      expect(seen[1]).toMatchObject({
        acceptance: outcome,
        dependencies: expect.arrayContaining([
          expect.objectContaining({ key: "date", result: "Friday" }),
          expect.objectContaining({
            key: "second",
            result: "Verified fixture output for Review the second option",
          }),
        ]),
      });
      expect((await run(original.runId)).status).toBe("completed");
      const inbox = (await api().get(root).expect(200)).body;
      expect(
        inbox.messages
          .filter((m: any) => m.role === "employee")
          .map((m: any) => m.text),
      ).toEqual([
        question.text,
        "I’ll use Friday.",
        "Both options fit Friday.",
      ]);
    });
    it("rejects unchecked results even when retries go past the old call limit", async () => {
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS = "3";
      turnAnswer = (ctx) =>
        ctx.dependencies.length
          ? {
              answer: "Unchecked result.",
              notes: [
                {
                  category: "finding",
                  title: "Quasar unchecked",
                  text: "The result is valid.",
                },
              ],
            }
          : {
              acceptance: "A supported recommendation",
              steps: [fixtureStep("analysis", "check")],
            };
      const job = await send("Make a recommendation.");
      await drain();
      let pending = await run(job.runId);
      const check = pending.work.find((w) => w.kind === "plan")!;
      expect(check.result).toBe("MODEL_PLAN_INVALID");
      await db.employeeWork.update({
        where: { id: check.id },
        data: { dueAt: new Date(0) },
      });
      await drain();
      pending = await run(job.runId);
      expect(pending).toMatchObject({ status: "blocked", calls: 4, limit: 0 });
      expect(
        await db.employeeMemory.count({ where: { title: "Quasar unchecked" } }),
      ).toBe(0);
      expect(pending.work.find((w) => w.kind === "plan")?.result).toBe(
        "MODEL_PLAN_INVALID",
      );
      expect(
        await db.employeeMessage.count({
          where: { role: "employee", replyToId: job.messageId },
        }),
      ).toBe(0);
    });
    it("does not admit a write through read-only turns or grant memory authority to a schedule", async () => {
      turnAnswer = () => ({
        answer: "Saved.",
        memory: { action: "remember", text: "Quasar read", category: "fact" },
      });
      const job = await send("Quasar read", { mode: "chat" });
      await drain();
      expect((await run(job.runId)).work[0]?.result).toBe("MODEL_PLAN_INVALID");
      const schedule = await db.employeeSchedule.create({
        data: {
          id: uuid(),
          employeeId: (
            await db.projectEmployee.findFirstOrThrow({
              where: { projectId: p, ownerId: owner },
            })
          ).id,
          brief: "Quasar read",
          timezone: "UTC",
          nextAt: new Date(Date.now() - 1000),
          inputHash: "test",
        },
      });
      try {
        await worker.tick();
        const scheduled = await db.employeeRun.findFirstOrThrow({
          where: { message: { requestKey: { contains: schedule.id } } },
          include: { work: true },
        });
        topics.add(scheduled.topicId);
        expect(scheduled.work[0]?.result).toBe("MODEL_PLAN_INVALID");
        expect(
          await db.employeeMemory.count({ where: { text: "Quasar read" } }),
        ).toBe(0);
      } finally {
        await db.employeeSchedule.delete({ where: { id: schedule.id } });
      }
    });
    it("uses the planner for a scheduled report and skips an unchanged watch", async () => {
      const employee = await db.projectEmployee.findFirstOrThrow({
        where: { projectId: p, ownerId: owner },
      });
      const watch = await db.employeeSchedule.create({
        data: {
          id: uuid(),
          employeeId: employee.id,
          brief: "Watch the board",
          timezone: "UTC",
          watch: "open",
          nextAt: new Date(Date.now() - 1000),
          intervalMinutes: 60,
          inputHash: "test",
        },
      });
      try {
        turnAnswer = (ctx) => ({
          answer: "My board report.",
          verifiedKeys: ctx.dependencies.map((d: any) => d.key),
        });
        await worker.tick();
        await drain();
        const where = { message: { requestKey: { contains: watch.id } } };
        const job = await db.employeeRun.findFirstOrThrow({ where });
        topics.add(job.topicId);
        expect(job).toMatchObject({ modelLed: true, status: "completed" });
        const inbox = (await api().get(root).expect(200)).body;
        expect(
          inbox.messages
            .filter((m: any) => m.replyToId === job.messageId)
            .map((m: any) => m.text),
        ).toEqual(["My board report."]);
        await db.employeeSchedule.update({
          where: { id: watch.id },
          data: { nextAt: new Date(Date.now() - 1000) },
        });
        await worker.tick();
        expect(await db.employeeRun.count({ where })).toBe(1);
      } finally {
        await db.employeeSchedule.delete({ where: { id: watch.id } });
      }
    });
    it("treats a revoked quote as unavailable without repeating the old fact or issuing a write", async () => {
      turnAnswer = () => ({
        answer: "Saved Quasar violet.",
        memory: {
          action: "remember",
          category: "preference",
          text: "Quasar violet",
        },
      });
      const first = await send("Remember Quasar violet.");
      await drain();
      const quote = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: first.messageId, role: "employee" },
      });
      const memory = await db.employeeMemory.findFirstOrThrow({
        where: { text: "Quasar violet" },
      });
      await api()
        .delete(root + "/memories/" + memory.id)
        .query({ expectedRevision: 1 })
        .expect(200);
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        return { answer: "The earlier note is unavailable." };
      };
      await send("Can you confirm this?", { replyToId: quote.id });
      await drain();
      expect(seen).toMatchObject([
        {
          readOnly: true,
          event: { replyToId: quote.id, unavailableQuote: true },
        },
      ]);
      expect(JSON.stringify(seen)).not.toContain("Quasar violet");
    });
    it("reads the exact poster goal and distinguishes a design analysis from a research receipt", async () => {
      const job = await send("Explore layout ideas for my phone poster.");
      turnAnswer = (ctx) =>
        ctx.dependencies.length
          ? { answer: "I compared the layouts.", verifiedKeys: ["layout"] }
          : {
              acceptance: "Compare layouts",
              steps: [
                fixtureStep("analysis", "layout", [], "Compare two layouts"),
              ],
            };
      await drain();
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        return ctx.observations.length
          ? {
              answer:
                "I have a layout comparison, but no verified phone specifications.",
            }
          : { tool: "goal.inspect", runId: job.runId };
      };
      const ask = await send("Did you research the phones?", {
        replyToId: job.messageId,
      });
      await drain();
      expect(seen).toHaveLength(2);
      expect(seen[1]).toMatchObject({
        message: "Did you research the phones?",
        observations: [
          {
            tool: "goal.inspect",
            result: {
              runId: job.runId,
              steps: [{ kind: "analysis", key: "layout", sources: [] }],
            },
          },
        ],
      });
      const reply = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: ask.messageId, role: "employee" },
      });
      expect(reply.text).toContain("no verified phone specifications");
    });
    it("invalidates remembered text on correction, expiry and forgetting including historical recall", async () => {
      const change = async (text: string, memory: object) => {
        turnAnswer = () => ({ answer: "Updated the project note.", memory });
        const item = await send(text);
        await drain();
        expect((await run(item.runId)).status).toBe("completed");
      };
      await change("Please remember Quasar blue", {
        action: "remember",
        category: "preference",
        text: "Quasar blue",
      });
      const { id } = await db.employeeMemory.findFirstOrThrow({
        where: { text: "Quasar blue" },
      });
      await change("Replace that preference with Quasar red", {
        action: "correct",
        category: "preference",
        text: "Quasar red",
        id,
        revision: 1,
      });
      const cursor = (await api().get(root).expect(200)).body.cursor;
      await change("Please forget my Quasar preference", {
        action: "forget",
        id,
        revision: 2,
      });
      expect(await db.employeeMemory.findUnique({ where: { id } })).toBeNull();
      await change("Remember Quasar green for one hour", {
        action: "remember",
        category: "preference",
        text: "Quasar green",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      });
      const timed = (await api().get(root).expect(200)).body.cursor;
      await db.employeeMemory.updateMany({
        where: { text: "Quasar green" },
        data: { expiresAt: new Date(0) },
      });
      const refreshed = (
        await api().get(root).query({ after: timed }).expect(200)
      ).body;
      expect(refreshed.cursor).not.toBe(cursor);
      expect(
        refreshed.messages.filter(
          (m: any) =>
            m.role === "employee" && m.text === "Updated the project note.",
        ),
      ).toHaveLength(1);
      const seen: any[] = [];
      turnAnswer = (ctx) => {
        seen.push(ctx);
        return ctx.observations.length
          ? { answer: "No active notes." }
          : { tool: "project.search", q: "Quasar" };
      };
      await send("What do you remember about Quasar?");
      await drain();
      expect(seen).toHaveLength(2);
      expect(JSON.stringify(seen)).not.toMatch(/Quasar (blue|green|red)/);
    });
  });
  it(
    "replays 36 frozen primary turns with and without the obsolete project flag",
    () => replayTurns(db, app, worker, owner, workspaceId, p),
    60000,
  );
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
    const messages = {
      type: "array",
      items: {
        properties: {
          workId: { type: "string", format: "uuid", nullable: true },
        },
        required: expect.not.arrayContaining(["workId"]),
      },
    };
    expect(
      spec.paths["/projects/{projectId}/employee"]?.get?.responses["200"],
    ).toMatchObject({
      content: {
        "application/json": {
          schema: {
            oneOf: [
              {
                properties: {
                  messages,
                  runs: { type: "array" },
                },
              },
              {
                properties: {
                  base: { type: "string" },
                  cursor: { type: "string" },
                  messages,
                },
              },
              { properties: { unchanged: { type: "boolean" } } },
            ],
          },
        },
      },
    });
  });
  it("authorizes one-use sockets and catches worker commits and revoked access", async () => {
    await verifyInboxSocket(db, owner, workspaceId, p);
  });
  it("delivers private notifications to a foreground receipt or a single Telegram worker", async () => {
    // The dispatcher claims globally with SKIP LOCKED. Earlier fixture runs
    // can leave pending deliveries that become due while this test runs.
    // Closing the gateway also disconnects its injected Prisma client.
    const fixtureLock = new PrismaService({ datasourceUrl: url });
    try {
      await fixtureLock.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "NotificationDelivery" WHERE status='PENDING' FOR UPDATE`;
          await verifyNotifications(db, owner, peer, workspaceId, p);
        },
        { timeout: 15000 },
      );
    } finally {
      await fixtureLock.$disconnect();
    }
  });
  it("serves only changed inbox rows and resets stale or foreign cursors", async () => {
    const read = async (after?: string) =>
      (await api().get(root).query({ after }).expect(200)).body;
    const view = async (view: string) =>
      (await api().get(root).query({ view }).expect(200)).body;
    const before = await view("settings");
    const first = await read();
    expect(await read(first.cursor)).toEqual({
      base: first.cursor,
      cursor: first.cursor,
    });
    const accepted = await brief("One little test", { mode: "chat" });
    try {
      expect(await view("settings")).toEqual(before);
      const chat = await view("conversation");
      const schedule = await db.employeeSchedule.create({
        data: {
          id: uuid(),
          employeeId: before.employee.id,
          brief: "Only in settings",
          timezone: "UTC",
          nextAt: new Date(Date.now() + 600000),
          inputHash: "fixture",
        },
      });
      try {
        expect(await view("conversation")).toEqual(chat);
        expect((await view("settings")).schedules).toMatchObject([
          { id: schedule.id },
        ]);
      } finally {
        await db.employeeSchedule.delete({ where: { id: schedule.id } });
      }
      const full = await read();
      const delta = await read(first.cursor);
      expect(delta).toEqual({
        base: first.cursor,
        cursor: full.cursor,
        messages: full.messages,
        schedules: [],
        messageIds: [accepted.messageId],
        runs: full.runs,
        runIds: [accepted.runId],
        openWorkCount: 0,
      });
      const where = { runId: accepted.runId };
      await db.employeeWork.updateMany({
        where,
        data: {
          state: "leased",
          leaseUntil: new Date(Date.now() + 45000),
          fence: 1,
        },
      });
      const working = await read();
      expect(working.serverTime).toEqual(expect.any(Number));
      expect(await read(full.cursor)).toEqual({
        serverTime: expect.any(Number),
        base: full.cursor,
        cursor: working.cursor,
        runs: working.runs,
        runIds: [accepted.runId],
        openWorkCount: 0,
      });
      await db.employeeWork.updateMany({
        where,
        data: { leaseUntil: new Date(Date.now() + 46000) },
      });
      expect((await read()).cursor).toBe(working.cursor);
      const renewed = await api()
        .get(root)
        .query({
          after: working.cursor,
          refreshRuns: accepted.runId,
        })
        .expect(200);
      expect(renewed.body).toEqual({
        base: working.cursor,
        cursor: working.cursor,
        serverTime: expect.any(Number),
        runs: (await read()).runs,
        runIds: [accepted.runId],
        openWorkCount: 0,
      });
      expect(renewed.body.runs[0].refreshAt).toBeGreaterThan(
        working.runs[0].refreshAt,
      );
      await api()
        .get(root)
        .query({ after: working.cursor, refreshRuns: "bad" })
        .expect(400);
      await expect(
        db.$transaction(async (tx) => {
          await tx.employeeRun.update({
            where: { id: accepted.runId },
            data: { calls: 2 },
          });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await read()).cursor).toBe(working.cursor);
      const other = await api()
        .get(root)
        .set("x-peer", "1")
        .query({ after: working.cursor })
        .expect(200);
      expect(other.body.employee).toBeNull();
      expect(other.body.messages).toEqual([]);
      expect(other.body.cursor).not.toBe(working.cursor);
      await db.employeeMessage.createMany({
        data: Array.from({ length: 130 }, () => ({
          topicId: accepted.topicId,
          role: "employee",
          authorName: "Agent",
          text: "Update",
          requestKey: uuid(),
        })),
      });
      const reset = await read(working.cursor);
      expect(reset).toEqual({
        ...(await read()),
        serverTime: expect.any(Number),
      });
      expect(reset.messages).toHaveLength(60);
      const anchored = await api()
        .get(root + "/messages/" + accepted.messageId)
        .expect(200);
      expect(anchored.body.messages[0].id).toBe(accepted.messageId);
      await db.employeeRun.update({
        where: { id: accepted.runId },
        data: { status: "completed" },
      });
      const done = await read(reset.cursor);
      expect(done).toEqual({
        base: reset.cursor,
        cursor: (await read()).cursor,
        runs: [],
        runIds: [],
        openWorkCount: 0,
      });
    } finally {
      await db.employeeTopic.delete({ where: { id: accepted.topicId } });
    }
  });
  it.each([
    {
      step: "route",
      text: "Can you react to this message with 👍",
      reaction: "👍",
    },
    {
      step: "chat",
      text: "I shipped it! React however you like.",
      reaction: "👩🏽‍💻",
    },
  ])(
    "reacts directly to the owner without a promise or an emoji bubble in $step mode",
    async ({ step, text, reaction }) => {
      const input = {
        requestId: uuid(),
        ...(step === "chat" ? { mode: "chat" } : {}),
      };
      chatReplies.set(text, { reaction });
      const start = captures.length;
      const accepted = await brief(text, input);
      try {
        const before = (await api().get(root).expect(200)).body;
        await drain();
        expect(await brief(text, input)).toEqual(accepted);
        await drain();
        expect(captures.slice(start)).toMatchObject([
          { step: "turn", message: text },
        ]);
        expect(
          await db.employeeRun.findUniqueOrThrow({
            where: { id: accepted.runId },
          }),
        ).toMatchObject({ modelLed: true, lane: "chat", status: "completed" });
        const delta = (
          await api().get(root).query({ after: before.cursor }).expect(200)
        ).body;
        expect(delta.messages).toMatchObject([
          { id: accepted.messageId, role: "owner", text, reaction },
        ]);
        expect((await api().get(root).expect(200)).body.messages).toEqual(
          delta.messages,
        );
      } finally {
        routed.delete(text);
        chatReplies.delete(text);
        await db.employeeTopic.delete({ where: { id: accepted.topicId } });
      }
    },
  );
  it("keeps a requested emoji text reply separate from a message reaction", async () => {
    const text = "Type 👍 as a separate text message.";
    chatReplies.set(text, { text: "👍" });
    const accepted = await brief(text, { mode: "chat" });
    try {
      await drain();
      const [ownerMessage, reply] = (await api().get(root).expect(200)).body
        .messages;
      expect(ownerMessage.id).toBe(accepted.messageId);
      expect(ownerMessage.reaction).toBeUndefined();
      expect(reply).toMatchObject({
        role: "employee",
        text: "👍",
        replyToId: accepted.messageId,
      });
    } finally {
      chatReplies.delete(text);
      await db.employeeTopic.delete({ where: { id: accepted.topicId } });
    }
  });
  it("uses the employee's name as its own identity and preserves both sides of a status exchange", async () => {
    const hello = "Hello 👋";
    const offer = "Soo, do you want one ?";
    const question = "What have you been doing lately ?";
    const before = captures.length;
    const welcome = "Hello, how did the demo go?";
    const statusReply = "There are no open jobs in my queue.";
    chatReplies.set(hello, { text: welcome });
    chatReplies.set(question, { text: statusReply });
    chatReplies.set(offer, { text: "One what exactly?" });
    const greeting = await brief(hello);
    await drain();
    expect(captures.slice(before)).toMatchObject([
      { step: "turn", employeeName: "Mira", message: hello },
    ]);
    const response = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: greeting.messageId, role: "employee" },
    });
    expect(response).toMatchObject({ authorName: "Mira", text: welcome });
    const status = await brief(question, { mode: "status" });
    expect(
      await db.employeeMessage.count({
        where: { replyToId: status.messageId },
      }),
    ).toBe(0);
    await drain();
    expect(captures.at(-1)).toMatchObject({
      step: "turn",
      readOnly: true,
      employeeName: "Mira",
    });
    const follow = await brief(offer);
    await drain();
    const last = captures.at(-1) as any;
    expect(last.history.slice(-2)).toMatchObject([
      { role: "owner", text: question },
      { role: "employee", text: statusReply },
    ]);
    expect(last).toMatchObject({
      step: "turn",
      message: offer,
      employeeName: "Mira",
    });
    expect(
      await db.employeeMessage.findMany({
        where: { replyToId: follow.messageId },
      }),
    ).toMatchObject([{ text: "One what exactly?" }]);
    expect(await db.employeeRun.count({ where: { lane: "work" } })).toBe(0);
  });
  it("recaps actual recent work beyond the conversation window, without granting an edit target or reviving stale results", async () => {
    const task = "Prepare sample launch copy for Marigold";
    const age = 9 * 60 * 60 * 1000;
    plan = {
      steps: [
        fixtureStep(
          "analysis",
          "copy",
          [],
          "Private details excluded from summaries",
        ),
      ],
    };
    const job = await workBrief(task);
    await drain();
    const completed = new Date(Date.now() - age);
    await db.employeeRun.update({
      where: { id: job.runId },
      data: { updatedAt: completed, createdAt: completed },
    });
    await db.employeeMessage.updateMany({
      where: { topicId: job.topicId },
      data: { createdAt: completed },
    });
    const prompt = "What have you been doing lately ?";
    const views: any[] = [];
    turnAnswer = (ctx) => {
      views.push(ctx);
      if (!ctx.observations.length)
        return { tool: "goal.inspect", runId: job.runId };
      const found = ctx.observations[0].result.steps.find(
        (w: any) => w.key === "copy",
      );
      return {
        answer: found
          ? "I checked the Marigold launch copy."
          : "I can’t verify the earlier output.",
      };
    };
    const ask = async () => {
      const item = await brief(prompt, {
        mode: "status",
        timezone: "Asia/Tashkent",
      });
      await drain();
      return (
        await db.employeeMessage.findFirstOrThrow({
          where: { role: "employee", replyToId: item.messageId },
        })
      ).text;
    };
    expect(await ask()).toBe("I checked the Marigold launch copy.");
    expect(views[0].goals).toContainEqual(
      expect.objectContaining({
        runId: job.runId,
        brief: task,
        status: "completed",
      }),
    );
    expect(views[0].allowChanges).toBe(false);
    expect(JSON.stringify(views[0].goals)).not.toContain("Private details");
    await db.employeeWork.updateMany({
      where: { runId: job.runId, kind: "analysis" },
      data: {
        sourceRefs: [{ type: "memory", id: uuid(), version: "forgotten" }],
      },
    });
    expect(await ask()).toBe("I can’t verify the earlier output.");
    await db.employeeWork.updateMany({
      where: { runId: job.runId, kind: "analysis" },
      data: { sourceRefs: [] },
    });
    expect(await db.employeeRun.count({ where: { lane: "work" } })).toBe(1);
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
    const dto = {
      requestId: uuid(),
      text: "Plan a synthetic pricing handoff",
      mode: "work",
    };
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
  it("answers status and chat while an execution request is still at the provider", async () => {
    plan = { answer: "Unblocked" };
    const r = await workBrief("hold at provider");
    const started = new Promise<void>((ok) => {
      entered = ok;
    });
    const inFlight = worker.one();
    await started;
    try {
      const before = captures.length;
      const progress = await brief("What are you working on?", {
        mode: "status",
        focusRunId: r.runId,
      });
      chatReplies.set("What are you working on?", {
        text: "Working on hold at provider",
      });
      expect(await worker.one()).toBe(true);
      const answer = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: progress.messageId, role: "employee" },
      });
      expect(answer.text).toContain("Working");
      expect(answer.text).toContain("hold at provider");
      expect(captures.length).toBe(before + 1);
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        readOnly: true,
        goals: expect.arrayContaining([
          expect.objectContaining({ runId: r.runId, status: "running" }),
        ]),
      });
      const beforePhoto = await db.employeeWork.findFirstOrThrow({
        where: { runId: r.runId },
      });
      const current = (await api().get(root)).body.employee;
      await api()
        .put(root)
        .send({
          ...settings,
          avatar: "mint",
          expectedRevision: current.revision,
        })
        .expect(200);
      expect(
        await db.employeeWork.findUnique({ where: { id: beforePhoto.id } }),
      ).toMatchObject({ state: "leased", fence: beforePhoto.fence });
      const message = await brief("Explain what is left", {
        mode: "chat",
        replyToId: r.messageId,
      });
      expect(await worker.one()).toBe(true);
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        readOnly: true,
        allowChanges: false,
        goals: expect.arrayContaining([
          expect.objectContaining({ runId: r.runId, status: "running" }),
        ]),
      });
      expect(
        await db.employeeRun.findUnique({ where: { id: message.runId } }),
      ).toMatchObject({ lane: "chat", status: "completed" });
      expect(
        await db.employeeRun.findUnique({ where: { id: r.runId } }),
      ).toMatchObject({
        lane: "work",
        revision: 1,
        status: "running",
        calls: 1,
      });
      await api()
        .post(root + "/messages")
        .send({ requestId: uuid(), text: "Status?", focusRunId: uuid() })
        .expect(404);
      await api()
        .post(root + "/messages")
        .send({
          requestId: uuid(),
          text: "Change",
          mode: "chat",
          reviseRunId: r.runId,
          expectedRevision: 1,
        })
        .expect(400);
    } finally {
      release!();
      await inFlight;
    }
  });
  it("projects only the signed-in sponsor's identity, serves a normalized private image and invalidates a replaced photo", async () => {
    const projects = new ProjectsService(
      db,
      undefined!,
      undefined!,
      undefined!,
    );
    const get = async (id: string) =>
      projects.get({ id, workspaceId, permissions: grants, roles: [] }, p);
    const current = await api().get(root).expect(200);
    expect(current.body.runtime.avatars).toBe(true);
    const revision = current.body.employee.revision;
    for (const avatar of [
      "file:///bad",
      "https://example.com/photo",
      "data:image/png;base64,bm90YXBuZw==",
      "photo:" + "1".repeat(64),
    ]) {
      await api()
        .put(root)
        .send({ ...settings, avatar, expectedRevision: revision })
        .expect(400);
    }
    const png: Buffer = await require("sharp")({
      create: { width: 36, height: 36, channels: 3, background: "#5935ae" },
    })
      .png()
      .toBuffer();
    const result = await api()
      .put(root)
      .send({
        ...settings,
        name: "Orbit",
        avatar: "data:image/png;base64," + png.toString("base64"),
        expectedRevision: revision,
      })
      .expect(200);
    expect(result.body.avatar).toMatch(/^photo:[a-f0-9]{64}$/);
    const path = root + "/avatar/" + result.body.avatar.slice(6);
    const read = await api().get(path).expect(200);
    expect(read.headers["content-type"]).toBe("image/png");
    expect(read.headers["cache-control"]).toContain("no-store");
    expect(read.body.subarray(1, 4).toString()).toBe("PNG");
    await api().get(path).set("x-peer", "1").expect(404);
    const mine = await get(owner);
    expect(mine).toMatchObject({
      employeeIdentity: { name: "Orbit", avatar: result.body.avatar },
    });
    expect(mine).not.toHaveProperty("employees");
    expect(mine).not.toHaveProperty("libraryEntries");
    expect((mine as any).employeeIdentity).not.toHaveProperty("mandate");
    expect(await get(peer)).not.toHaveProperty("employeeIdentity");
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: revision + 1 })
      .expect(200);
    await api().get(path).expect(200);
    await api()
      .put(root)
      .send({ ...settings, avatar: "initials", expectedRevision: revision + 2 })
      .expect(200);
    await api().get(path).expect(404);
    expect(await db.employeePortrait.count()).toBe(0);
  });
  it("keeps separate claim capacity, including when work is saturated", async () => {
    const previous = process.env.PROBOXAI_EMPLOYEE_CONCURRENCY;
    process.env.PROBOXAI_EMPLOYEE_CONCURRENCY = "1";
    const first = await workBrief("Queue isolation");
    let resume!: () => void, enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const ids: string[] = [];
    const queue = new EmployeeQueue(db, async (claim) => {
      const w = await db.employeeWork.findUniqueOrThrow({
        where: { id: claim.id },
      });
      ids.push(w.runId);
      if (w.runId === first.runId) {
        enter();
        await hold;
      }
      return true;
    });
    const tick = queue.tick();
    await entered;
    try {
      const second = await workBrief("Talk to me", { mode: "chat" });
      await queue.tick();
      expect(ids).toEqual([first.runId, second.runId]);
    } finally {
      resume();
      await tick;
      await queue.close();
      await db.employeeWork.updateMany({
        where: { runId: { in: ids } },
        data: { state: "queued", leaseUntil: null },
      });
      await drain();
      if (previous === undefined)
        delete process.env.PROBOXAI_EMPLOYEE_CONCURRENCY;
      else process.env.PROBOXAI_EMPLOYEE_CONCURRENCY = previous;
    }
  });
  it("persists explicit private memory, corrects stale context and forgets indexed evidence", async () => {
    const id = uuid(),
      path = root + "/memories/" + id;
    await api()
      .get(root + "/memories?after=not-a-key")
      .expect(400);
    await api()
      .get(root + "/memories?q=a&q=b")
      .expect(400);
    const source = await workBrief("House writing preference");
    await drain();
    const note = {
      category: "preference",
      title: "Voice",
      text: "Use the o‘quvchi spelling",
      pinned: true,
      expectedRevision: 0,
      sourceMessageId: source.messageId,
    };
    await api()
      .put(path)
      .send({ ...note, text: "password=unacceptable" })
      .expect(400);
    await api()
      .put(path)
      .send({ ...note, sourceMessageId: uuid() })
      .expect(404);
    await api().put(path).send(note).expect(200);
    await api().put(path).send(note).expect(200);
    await api()
      .get(root + "/memories")
      .set("x-peer", "1")
      .expect(404);
    expect(
      (
        await api()
          .get(root + "/memories")
          .expect(200)
      ).body.items,
    ).toHaveLength(1);
    const chat = await workBrief("Write something short", { mode: "chat" });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      memories: [{ id, revision: 1, text: note.text }],
    });
    expect(
      (
        await api()
          .get(root + "/search")
          .query({ q: "oʻquvchi", type: "memory" })
          .expect(200)
      ).body.items[0].id,
    ).toBe(id);
    await api()
      .put(path)
      .send({ ...note, text: "Changed" })
      .expect(409);
    await api()
      .put(path)
      .send({ ...note, text: "Corrected", expectedRevision: 1 })
      .expect(200);
    expect(
      (await api().get(root)).body.messages.find(
        (m: any) => m.role === "employee" && m.replyToId === chat.messageId,
      ).text,
    ).toBe("Source unavailable");
    await api()
      .delete(path + "?expectedRevision=1")
      .expect(409);
    await api()
      .delete(path + "?expectedRevision=2")
      .expect(200);
    expect(
      (
        await api()
          .get(root + "/memories")
          .expect(200)
      ).body.items,
    ).toEqual([]);
  });
  it("finds an old exact feature and typed IDs among thousands, never widening a wrong project", async () => {
    const e = (await api().get(root)).body.employee;
    const topic = await db.employeeTopic.create({
      data: { employeeId: e.id, title: "Live steering" },
    });
    const noise = await db.employeeTopic.create({
      data: { employeeId: e.id, title: "Other discussion" },
    });
    try {
      const m = await db.employeeMessage.create({
        data: {
          topicId: topic.id,
          authorName: "Owner",
          role: "owner",
          text: "Yo‘l-yo‘riq berish",
          requestKey: uuid(),
        },
      });
      await db.employeeMessage.createMany({
        data: Array.from({ length: 2200 }, (_, i) => ({
          topicId: noise.id,
          authorName: "Owner",
          role: "owner",
          text: "Background task " + i,
          requestKey: uuid(),
        })),
      });
      const search = async (q: string) =>
        (
          await api()
            .get(root + "/search")
            .query({ q })
            .expect(200)
        ).body;
      expect(
        (await search("Give guidance while an agent runs")).items[0],
      ).toMatchObject({ id: m.id, match: "exact" });
      expect((await search("message:" + m.id.toUpperCase())).items[0].id).toBe(
        m.id,
      );
      expect(
        (
          await search(
            "https://example.com/projects/" + p + "/employee?message=" + m.id,
          )
        ).items[0].id,
      ).toBe(m.id);
      expect(
        (await search("/projects/" + uuid() + "/employee?message=" + m.id))
          .items,
      ).toEqual([]);
      expect((await search("task:" + m.id)).items).toEqual([]);
      expect((await search("yo'l-yo'riq")).items[0].id).toBe(m.id);
      expect((await search("unmatched_92c821")).status).toBe("no_match");
    } finally {
      await db.employeeTopic.deleteMany({
        where: { id: { in: [topic.id, noise.id] } },
      });
    }
  }, 45000);
  it("groups dense chunks, excludes stale content before ranking and checks every page", async () => {
    const e = await db.projectEmployee.findUniqueOrThrow({
      where: { projectId_ownerId: { projectId: p, ownerId: owner } },
    });
    const topic = await db.employeeTopic.create({
      data: { employeeId: e.id, title: "Search scale" },
    });
    const query = [1, ...Array(767).fill(0)];
    try {
      await db.employeeMessage.createMany({
        data: Array.from({ length: 1050 }, (_, i) => ({
          topicId: topic.id,
          authorName: "Owner",
          role: "owner",
          text: "Distinct source " + i,
          requestKey: uuid(),
        })),
      });
      const rows = await allowedSources(
        db,
        e,
        new Set(grants),
        new Set(["message"]),
      );
      const scope = Prisma.sql`SELECT * FROM (${rows}) d WHERE d.parent=${topic.id}`;
      const target = await db.employeeMessage.findFirstOrThrow({
        where: { topicId: topic.id },
        orderBy: { id: "desc" },
      });
      await db.$executeRaw(Prisma.sql`INSERT INTO "EmployeeSearchChunk"("employeeId","workspaceId","projectId",generation,type,"sourceId",version,ordinal,start,"end","contentHash",embedding)
        SELECT ${e.id},${workspaceId},${p},${generation},d.type,d.id,d.revision,0,0,1,d.hash,
          (CASE WHEN d.id=${target.id} THEN ARRAY[1,0] ELSE ARRAY[0,1] END)::real[]||array_fill(0::real,ARRAY[766])
          FROM (${withHash(scope)}) d`);
      const scores = await nearest(db, e, scope, query, 5);
      expect(scores).toHaveLength(5);
      expect(scores[0]).toMatchObject({ id: target.id, score: 1 });
      await db.employeeMessage.update({
        where: { id: target.id },
        data: { text: "New version" },
      });
      expect((await nearest(db, e, scope, query, 5))[0]?.score).toBe(0);
    } finally {
      await db.employeeSearchChunk.deleteMany({ where: { employeeId: e.id } });
      await db.employeeTopic.delete({ where: { id: topic.id } });
    }
  }, 60000);
  (process.env.EMPLOYEE_TEST_E5_PYTHON && process.env.EMPLOYEE_TEST_E5_MODEL
    ? it
    : it.skip)(
    "uses real offline E5 for a scoped canary, rolls back and degrades safely",
    async () => {
      const prior = process.env;
      const token = uuid().replaceAll("-", "");
      const address = createServer();
      await new Promise<void>((ok) => address.listen(0, "127.0.0.1", ok));
      const port = String((address.address() as AddressInfo).port);
      await new Promise<void>((ok) => address.close(() => ok()));
      // Exercise both sides of the gate. Neither synthetic bound is a rollout threshold.
      process.env = {
        ...prior,
        PROBOXAI_SEARCH_MODE: "canary",
        PROBOXAI_SEARCH_PROJECTS: p,
        PROBOXAI_E5_PORT: port,
        PROBOXAI_E5_TOKEN: token,
        PROBOXAI_E5_MIN_SCORE: "0.00001",
      };
      const child = spawn(
        process.env.EMPLOYEE_TEST_E5_PYTHON!,
        [
          "deploy/employee-search/worker.py",
          "--model-dir",
          process.env.EMPLOYEE_TEST_E5_MODEL!,
        ],
        {
          stdio: ["ignore", "pipe", "inherit"],
          windowsHide: true,
          env: { ...process.env },
        },
      );
      const e = (await api().get(root)).body.employee;
      const id = uuid();
      const scale = process.env.EMPLOYEE_SEARCH_SCALE === "1";
      const distractors = Array.from({ length: scale ? 2047 : 2 }, uuid);
      const ownerScope = { id: owner, workspaceId };
      const query = {
        q: "Narx taklifi qancha vaqtga amal qiladi?",
        type: "memory",
      };
      const memory = {
        category: "fact",
        title: "Quote policy",
        text: "Mijozga berilgan narx taklifi yetti kun amal qiladi.",
        expectedRevision: 0,
        pinned: false,
      };
      try {
        await new Promise<void>((ok, fail) => {
          child.once("error", fail);
          child.once("exit", () => fail(new Error("Encoder failed")));
          child.stdout.once("data", () => ok());
        });
        await api()
          .put(root + "/memories/" + id)
          .send(memory)
          .expect(200);
        await api()
          .put(root + "/memories/" + distractors[0])
          .send({
            ...memory,
            title: "Logo",
            text: "The brand gallery contains artwork and posters.",
          })
          .expect(200);
        await api()
          .put(root + "/memories/" + distractors[1])
          .send({
            ...memory,
            title: "Отдых",
            text: "План отпусков команды на лето.",
          })
          .expect(200);
        if (scale) {
          const examples = [
            "Illustrations for the spring catalog",
            "Ish joyi uchun yangi stol va stul tanlash",
            "Офисная техника и запасы бумаги",
            "Запись на экскурсию по музею",
            "Weekly product photography sessions",
            "Maktabda chet tillarini o‘rganish",
          ];
          await db.employeeMemory.createMany({
            data: distractors.slice(2).map((id, i) => ({
              id,
              employeeId: e.id,
              category: "fact",
              title: "Note " + i,
              text:
                examples[i % examples.length] +
                " " +
                Math.floor(i / examples.length),
            })),
          });
        }
        const indexingStart = Date.now();
        for (let i = 0; i < (scale ? 120 : 12); i++)
          if (!(await indexBatch(db, e.id))) break;
        const indexingMs = Date.now() - indexingStart;
        expect(await indexBatch(db, e.id)).toBe(0);
        expect(
          await db.employeeSearchChunk.count({
            where: { employeeId: e.id, type: "memory", ordinal: 0 },
          }),
        ).toBe(distractors.length + 1);
        expect(
          await db.employeeSearchChunk.count({
            where: { employeeId: e.id, sourceId: id },
          }),
        ).toBe(1);
        const [encoded] = await encode("query", [query.q]);
        const actorEmployee = await db.projectEmployee.findUniqueOrThrow({
          where: { id: e.id },
        });
        const scores = await nearest(
          db,
          actorEmployee,
          await allowedSources(
            db,
            actorEmployee,
            new Set(grants),
            new Set(["memory"]),
          ),
          encoded!.vector,
          3,
        );
        expect(scores).toHaveLength(3);
        expect(scores[0]?.id).toBe(id);
        expect(scores[0]?.score).toBeGreaterThan(scores[1]!.score);
        const result = await searchProject(db, ownerScope, p, query);
        expect(result.status).toBe("ok");
        expect(result.items[0]).toMatchObject({ id, match: "semantic" });
        if (scale) {
          const elapsed: number[] = [];
          for (let i = 0; i < 20; i++) {
            const started = Date.now();
            const current = await searchProject(db, ownerScope, p, query);
            elapsed.push(Date.now() - started);
            expect(current.items[0]).toMatchObject({ id, match: "semantic" });
          }
          elapsed.sort((a, b) => a - b);
          console.log(
            "Offline E5 + PostgreSQL, synthetic workload",
            JSON.stringify({
              sources: distractors.length + 1,
              indexingMs,
              samples: elapsed.length,
              p50Ms: elapsed[9],
              p95Ms: elapsed[18],
              maxMs: elapsed[19],
            }),
          );
        }
        process.env.PROBOXAI_E5_MIN_SCORE = "0.99999";
        expect(
          (await searchProject(db, ownerScope, p, query)).items[0]?.match,
        ).toBe("lexical");
        process.env.PROBOXAI_SEARCH_MODE = "shadow";
        expect(
          (await searchProject(db, ownerScope, p, query)).items[0]?.match,
        ).toBe("lexical");
        process.env.PROBOXAI_SEARCH_MODE = "canary";
        await api()
          .put(root + "/memories/" + id)
          .send({ ...memory, expectedRevision: 1, text: "Replace the policy." })
          .expect(200);
        expect(
          await db.employeeSearchChunk.count({ where: { sourceId: id } }),
        ).toBe(0);
        process.env.PROBOXAI_E5_TOKEN = uuid().replaceAll("-", "");
        const fallback = await searchProject(db, ownerScope, p, {
          q: "Replace the policy",
          type: "memory",
        });
        expect(fallback).toMatchObject({
          status: "degraded",
          items: [{ id, match: "lexical" }],
        });
        process.env.PROBOXAI_SEARCH_MODE = "lexical";
        expect((await searchProject(db, ownerScope, p, query)).status).not.toBe(
          "degraded",
        );
      } finally {
        child.kill();
        process.env = prior;
        await db.employeeMemory.deleteMany({
          where: { id: { in: [id, ...distractors] } },
        });
        await db.employeeSearchChunk.deleteMany({
          where: { employeeId: e.id },
        });
      }
    },
    process.env.EMPLOYEE_SEARCH_SCALE === "1" ? 900000 : 180000,
  );
  it("runs explicit memory requests once through the primary model without keeping a second copy", async () => {
    const content = "Use the violet Juniper style guide for demos.";
    const dto = { requestId: uuid(), text: "/remember " + content };
    const before = captures.length;
    turnAnswer = () => ({
      answer: "Saved your preference.",
      memory: { action: "remember", category: "fact", text: content },
    });
    const a = await brief(dto.text, dto);
    const b = await brief(dto.text, dto);
    expect(a).toEqual(b);
    await drain();
    expect(captures.length).toBe(before + 1);
    turnAnswer = scriptedTurn;
    expect(
      await db.employeeMessage.count({
        where: { text: { contains: "Juniper" } },
      }),
    ).toBe(0);
    const notes = (await api().get(root + "/memories")).body.items;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      revision: 1,
      text: content,
      sourceMessageId: a.messageId,
      category: "fact",
    });
    await workBrief("Explain the Juniper style guide", { mode: "chat" });
    await drain();
    expect(captures.at(-1)).toMatchObject({ memories: [{ text: content }] });
    await api()
      .delete(root + "/memories/" + notes[0].id + "?expectedRevision=1")
      .expect(200);
    await brief(dto.text, dto);
    expect((await api().get(root + "/memories")).body.items).toEqual([]);
    expect(captures.length).toBe(before + 2);
  });
  it("prioritizes the strongest older memory before limiting context and ignores empty or filler queries", async () => {
    const employee = await db.projectEmployee.findUniqueOrThrow({
      where: { projectId_ownerId: { projectId: p, ownerId: owner } },
    });
    const ids = Array.from({ length: 111 }, uuid);
    try {
      await db.employeeMemory.createMany({
        data: ids.map((id, i) => ({
          id,
          employeeId: employee.id,
          category: "fact",
          title: i === 0 ? "Juniper" : "Fact " + i,
          text:
            i === 0 ? "The actual brand rule" : "The Juniper reference " + i,
          updatedAt: new Date(Date.now() - 1000000 + i * 1000),
        })),
      });
      expect(
        (await recallMemories(db, employee, "What is the Juniper policy?"))[0]
          ?.id,
      ).toBe(ids[0]);
      expect(await recallMemories(db, employee, "What is the ...?")).toEqual(
        [],
      );
      // An owner rule with no search terms has its own space alongside
      // the four most relevant facts, even in a crowded context.
      await db.employeeMemory.update({
        where: { id: ids[110]! },
        data: {
          category: "rule",
          title: "Confirm dates",
          text: "Verify dates before committing.",
          agentAuthored: false,
        },
      });
      const selected = await recallMemories(db, employee, "Juniper policy");
      expect(selected).toHaveLength(5);
      expect(selected.map((m) => m.id)).toEqual(
        expect.arrayContaining([ids[110], ids[0]]),
      );
    } finally {
      await db.employeeMemory.deleteMany({ where: { id: { in: ids } } });
    }
  });
  it("clarifies ambiguous edits without mutating either job, then accepts a reply on an older active job", async () => {
    const first = await workBrief("Prepare a spring campaign");
    const second = await workBrief("Prepare a winter campaign");
    await db.employeeRun.update({
      where: { id: first.runId },
      data: { createdAt: new Date("2025-05-05") },
    });
    const correction =
      "Please use Uzbek for the headline and keep the product name in English.";
    route(correction, "clarify", undefined, {
      question: "Which campaign?",
      options: [{ label: "Invented choice" }],
    });
    const ambiguous = await brief(correction);
    await worker.one();
    const expected = [first.runId, second.runId];
    expect(
      await db.employeeRun.count({
        where: { id: { in: expected }, status: "queued", revision: 1 },
      }),
    ).toBe(2);
    expect(
      await db.employeeMessage.findFirst({
        where: { replyToId: ambiguous.messageId, role: "employee" },
      }),
    ).toMatchObject({ text: "Which campaign?" });
    expect(
      await db.employeeWork.findFirstOrThrow({
        where: { runId: ambiguous.runId, kind: "chat" },
      }),
    ).toMatchObject({
      attempts: 1,
      state: "done",
      result: "Which campaign?",
    });
    expect(
      await db.employeeWork.count({ where: { runId: ambiguous.runId } }),
    ).toBe(1);
    route(correction, "revise", "Prepare a spring campaign");
    const receipt = await brief(correction, { replyToId: first.messageId });
    await worker.one();
    const reply = await db.employeeRun.findUniqueOrThrow({
      where: { id: receipt.runId },
    });
    expect(reply.revision).toBe(2);
    expect(reply.topicId).toBe(first.topicId);
    expect(
      await db.employeeRun.findUnique({ where: { id: second.runId } }),
    ).toMatchObject({ status: "queued", revision: 1 });
    plan = { answer: "Revised" };
    await drain();
  });
  it("blocks malformed responses after a retry without posting a canned clarification or editing the wrong job", async () => {
    const first = await workBrief("Create a landscape video");
    const second = await workBrief("Create a portrait video");
    const message = "Can we finish that work? The video, I mean";
    const item = await brief(message);
    const where = { runId: item.runId };
    const response = (content: string) =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content } }],
      });
    const transport = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(response('{"action":'))
      .mockResolvedValueOnce(
        response(
          JSON.stringify(
            decision("cancel", "A1", { question: "private provider text" }),
          ),
        ),
      );
    try {
      await worker.one();
      const retry = await db.employeeWork.findFirstOrThrow({ where });
      expect(retry).toMatchObject({
        state: "queued",
        attempts: 1,
        result: "MODEL_JSON_INVALID",
      });
      await db.employeeWork.update({
        where: { id: retry.id },
        data: { dueAt: new Date(0) },
      });
      await worker.one();
      expect(transport).toHaveBeenCalledTimes(2);
      const body = JSON.parse(String(transport.mock.calls[1]![1]!.body));
      expect(JSON.parse(body.messages[1].content).previousFailure).toBe(
        "MODEL_JSON_INVALID",
      );
    } finally {
      transport.mockRestore();
    }
    const replies = await db.employeeMessage.findMany({
      where: { replyToId: item.messageId },
    });
    expect(replies).toEqual([]);
    expect(await db.employeeWork.findFirstOrThrow({ where })).toMatchObject({
      state: "blocked",
      attempts: 2,
      result: "MODEL_PLAN_INVALID",
    });
    expect(
      await db.employeeRun.count({
        where: {
          id: { in: [first.runId, second.runId] },
          status: "queued",
          revision: 1,
        },
      }),
    ).toBe(2);
    await api()
      .post(root + "/runs/" + item.runId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    plan = { answer: "Updated fixture" };
    await drain();
  });
  it("replans a revised brief without letting a side question direct the worker", async () => {
    plan = { steps: [fixtureStep("analysis", "old")] };
    const job = await workBrief("Prepare a product introduction");
    await worker.one();
    route(
      "Should we cancel the launch?",
      "chat",
      "Prepare a product introduction",
    );
    await brief("Should we cancel the launch?", { replyToId: job.messageId });
    await worker.one();
    plan = { answer: "New draft" };
    route(
      "Use a short headline instead",
      "revise",
      "Prepare a product introduction",
    );
    const revised = await brief("Use a short headline instead");
    await worker.one();
    await drain();
    expect(
      (await db.employeeRun.findUniqueOrThrow({ where: { id: revised.runId } }))
        .revision,
    ).toBe(2);
    const context = captures.at(-1)!;
    expect(context.message).toContain("headline");
    expect(
      context.topic.some((m) => m.text === "Should we cancel the launch?"),
    ).toBe(false);
    expect(context.topic.some((m) => m.id === job.messageId)).toBe(true);
    expect(
      await db.employeeWork.count({
        where: { runId: job.runId, key: "old", state: "superseded" },
      }),
    ).toBe(1);
    expect(
      await db.employeeWork.count({
        where: { runId: revised.runId, key: "old" },
      }),
    ).toBe(0);
  });
  it("uses the exact old reply, starts an unrelated topic lean, and pins an anchor in a long conversation", async () => {
    plan = { answer: "Source-aware response." };
    const a = await workBrief("Midnight release note");
    await drain();
    await db.employeeMessage.update({
      where: { id: a.messageId },
      data: { createdAt: new Date("2024-01-01") },
    });
    const independent = await workBrief("Prepare a new design review");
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
      mode: "chat",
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
    const r = await workBrief("hold at provider");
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
        where: {
          replyToId: r.messageId,
          role: "employee",
          NOT: { requestKey: { endsWith: ":ack" } },
        },
      }),
    ).toBe(0);
    await api()
      .put(root)
      .send({ ...settings, expectedRevision: current.revision + 1 })
      .expect(200);
    await drain();
    expect(
      await db.employeeMessage.count({
        where: {
          replyToId: r.messageId,
          role: "employee",
          NOT: { requestKey: { endsWith: ":ack" } },
        },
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
    const first = await workBrief("Plan draft and a pricing decision");
    await drain();
    const design = await db.employeeWork.findFirstOrThrow({
      where: { runId: first.runId, key: "design" },
    });
    const second = await workBrief("Confirmed quotes never change", {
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
    const phrase = "What did we decide last night?";
    routed.set(phrase, (ctx) =>
      ctx.observations.length
        ? { answer: "Here is the record." }
        : { tool: "project.search", q: phrase },
    );
    const recall = await brief(phrase, {
      timezone: "Asia/Tashkent",
    });
    const search = await db.employeeWork.findFirstOrThrow({
      where: { runId: recall.runId, key: "_route" },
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
    const write =
      "Save a private Space draft about what we decided last night.";
    route(write, "assign", undefined, { deliverables: ["draft"] });
    plan = {
      steps: [
        fixtureStep("search", "prior", [], phrase),
        fixtureStep("draft", "recap", ["prior"]),
      ],
    };
    const follow = await brief(write, { timezone: "Asia/Tashkent" });
    await drain();
    const draft = await db.employeeWork.findFirstOrThrow({
      where: { runId: follow.runId, kind: "draft" },
    });
    expect(draft.state).toBe("done");
    expect(draft.artifactId).toBeTruthy();
    expect(draft.sourceRefs).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: old.id })]),
    );
    await db.employeeMessage.delete({ where: { id: old.id } });
    const view = (await api().get(root + "/messages/" + recall.messageId)).body;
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
        workId: results[0]!.id,
        text: "Report 0",
        sources: [{ id: original.id }],
      });
      expect(findReply(9)).toMatchObject({
        text: "Report 9",
        sources: [{ id: original.id }],
      });
      expect(findReply(10)).toMatchObject({
        workId: null,
        text: "Source unavailable",
        sources: [],
      });
      // Existing completed work can displace the synthetic reports from the
      // ten-run history. Pin this report explicitly throughout the delta read.
      const anchor = root + "/messages/" + rows[9]!.id;
      const pinned = (await api().get(anchor).expect(200)).body;
      expect(
        pinned.runs.some((r: { id: string }) => r.id === runs[9]!.id),
      ).toBe(true);
      await db.employeeWork.update({
        where: { id: results[9]!.id },
        data: { attempts: 1 },
      });
      const changed = (
        await api().get(anchor).query({ after: pinned.cursor }).expect(200)
      ).body;
      expect(changed.runs.map((r: { id: string }) => r.id)).toEqual([
        runs[9]!.id,
      ]);
      expect(changed.runIds).toEqual(
        pinned.runs.map((r: { id: string }) => r.id),
      );
      expect(changed.messages).toBeUndefined();
      await db.employeeMessage.delete({ where: { id: original.id } });
      const redacted = (
        await api().get(anchor).query({ after: changed.cursor }).expect(200)
      ).body;
      expect(redacted.messageIds).not.toContain(original.id);
      expect(
        redacted.messages.find((m: { id: string }) => m.id === replies[9]!.id),
      ).toMatchObject({
        workId: null,
        text: "Source unavailable",
        sources: [],
      });
      expect(
        redacted.runs.find((r: { id: string }) => r.id === runs[9]!.id).status,
      ).toBe("stale");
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
  it("stays quiet while work is pending and delivers one verified answer after a worker restart", async () => {
    const text = "Investigate a poster concept",
      requestId = uuid();
    plan = {
      steps: [fixtureStep("subagent", "concept", [], "Review the concept")],
    };
    turnAnswer = (ctx) =>
      ctx.step === "subagent"
        ? { answer: "Private finding" }
        : ctx.dependencies.length
          ? { answer: "Checked the concept.", verifiedKeys: ["concept"] }
          : scriptedTurn(ctx);
    const accepted = await brief(text, { requestId });
    expect(await worker.one()).toBe(true);
    const where = { replyToId: accepted.messageId };
    expect(await db.employeeMessage.count({ where })).toBe(0);
    expect(await brief(text, { requestId })).toEqual(accepted);
    const restarted = new EmployeeWorker(
      db,
      app.get(EmployeeModel),
      app.get(SessionsService),
      app.get(ModelCatalogService),
    );
    await restarted.one();
    expect(await db.employeeMessage.count({ where })).toBe(0);
    await restarted.one();
    await restarted.onModuleDestroy();
    expect(await brief(text, { requestId })).toEqual(accepted);
    expect(
      await db.employeeRun.findUnique({ where: { id: accepted.runId } }),
    ).toMatchObject({ status: "completed" });
    expect(await db.employeeMessage.findMany({ where })).toMatchObject([
      { role: "employee", text: "Checked the concept." },
    ]);
  });
  it("routes immediate messages in owner order, keeps a different assignment intact and never cancels on a hypothetical", async () => {
    const a = "Prepare the Aurora slogan",
      b = "Calculate the monthly totals",
      correction = "Кстати, заголовок на узбекском сделай";
    plan = { steps: [fixtureStep("analysis", "do")] };
    route(correction, "revise", a, { language: "ru" });
    const first = await brief(a),
      second = await brief(b),
      key = uuid(),
      edit = await brief(correction, { requestId: key });
    const consumer = new EmployeeQueue(db, () => Promise.resolve(false));
    const claims = await Promise.all([
      consumer["claim"](3, "route"),
      consumer["claim"](3, "route"),
    ]);
    expect(claims.flat()).toHaveLength(1);
    await db.employeeWork.update({
      where: { id: claims.flat()[0]!.id },
      data: { leaseUntil: new Date(0) },
    });
    for (let i = 0; i < 3; i++) expect(await worker.one()).toBe(true);
    expect(
      await db.employeeRun.findUnique({ where: { id: first.runId } }),
    ).toMatchObject({ status: "superseded" });
    expect(
      await db.employeeRun.findUnique({ where: { id: edit.runId } }),
    ).toMatchObject({ revision: 2, topicId: first.topicId, status: "queued" });
    expect(await brief(correction, { requestId: key })).toEqual(edit);
    expect(
      await db.employeeRun.findUnique({ where: { id: second.runId } }),
    ).toMatchObject({ revision: 1, status: "queued" });
    const question = "What would happen if we cancelled the totals?";
    route(question, "chat", b);
    await brief(question);
    await worker.one();
    expect(
      await db.employeeRun.findUnique({ where: { id: second.runId } }),
    ).toMatchObject({ status: "queued" });
    const status = "Hisobot tayyormi?";
    route(status, "status", b, { reply: "Navbatda " + b });
    const report = await brief(status);
    await worker.one();
    const reply = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: report.messageId },
    });
    expect(reply.text).toContain("Navbatda");
    expect(reply.text).toContain(b);
    expect(reply.text).not.toContain(a);
    const stop = "Cancel only the monthly totals";
    route(stop, "cancel", b);
    await brief(stop);
    await worker.one();
    expect(
      await db.employeeRun.findUnique({ where: { id: second.runId } }),
    ).toMatchObject({ status: "cancelled" });
    plan = { answer: "A revised slogan" };
    await drain();
    expect(
      await db.employeeRun.findUnique({ where: { id: edit.runId } }),
    ).toMatchObject({ status: "completed" });
    await consumer.close();
  });
  it("preserves an ambiguous correction until the owner chooses the assignment by number", async () => {
    const spring = await workBrief("Spring product launch");
    const summer = await workBrief("Summer product launch");
    const correction = "Shorten the launch headline";
    route(correction, "clarify", undefined, {
      question: "1. Summer product launch or 2. Spring product launch?",
    });
    const ambiguous = await brief(correction);
    await worker.one();
    const prompt = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: ambiguous.messageId },
    });
    expect(prompt.text).toContain("1. Summer product launch");
    route("The first one", "revise", "Summer product launch");
    const choice = await brief("The first one");
    await worker.one();
    expect(
      await db.employeeRun.findUnique({ where: { id: summer.runId } }),
    ).toMatchObject({ status: "superseded" });
    expect(
      await db.employeeRun.findUnique({ where: { id: spring.runId } }),
    ).toMatchObject({ status: "queued" });
    const revised = await db.employeeRun.findUniqueOrThrow({
      where: { id: choice.runId },
    });
    expect(revised).toMatchObject({ topicId: summer.topicId, revision: 2 });
    plan = { answer: "New slogan" };
    await drain();
    const capture = captures.find(
      (c: any) => c.message === "The first one" && c.step === "turn",
    ) as any;
    expect(capture.history.map((m: any) => m.text)).toEqual(
      expect.arrayContaining([correction, prompt.text]),
    );
  });
  it("pins the immediately preceding read-only reply as evidence for a requested follow-on draft", async () => {
    const chat = await brief("Suggest a title for a study group", {
      mode: "chat",
    });
    await drain();
    const reply = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: chat.messageId },
    });
    const ask = "Save that as a private article";
    route(ask, "assign", undefined, {
      useLastReply: true,
      deliverables: ["draft"],
    });
    const job = await brief(ask, { replyToId: reply.id });
    plan = { steps: [fixtureStep("draft", "group")] };
    await drain();
    expect(
      await db.employeeMessage.findUnique({ where: { id: job.messageId } }),
    ).toMatchObject({ topicId: chat.topicId, replyToId: reply.id });
    expect(captures.at(-1)?.topic.map((m) => m.id)).toContain(reply.id);
    expect(
      await db.employeeRun.findUnique({ where: { id: job.runId } }),
    ).toMatchObject({ status: "completed" });
  });
  it("rejects a late model cancellation after an explicit change to the selected assignment", async () => {
    const job = await workBrief("Identify event venues");
    const model = app.get(EmployeeModel);
    const latest = await brief("Stop the venue work", {
      replyToId: job.messageId,
    });
    const hook = jest
      .spyOn(model, "respondToTurn")
      .mockImplementationOnce(async () => {
        await workBrief("Include indoor venues", {
          reviseRunId: job.runId,
          expectedRevision: 1,
        });
        return {
          value: {
            answer: "Stopped.",
            goal: { action: "cancel" as const, runId: job.runId, revision: 1 },
          },
          inputTokens: null,
          outputTokens: null,
        };
      });
    try {
      await worker.one();
      const rows = await db.employeeRun.findMany({
        where: { topicId: job.topicId, lane: "work" },
        orderBy: { revision: "asc" },
      });
      expect(rows.map((r) => r.status)).toEqual(["superseded", "queued"]);
      expect(
        await db.employeeMessage.findFirst({
          where: { replyToId: latest.messageId },
        }),
      ).toBeNull();
      expect(
        await db.employeeWork.findFirst({ where: { runId: latest.runId } }),
      ).toMatchObject({ state: "blocked", result: "GOAL_CHANGED" });
    } finally {
      hook.mockRestore();
    }
    plan = { answer: "Indoor venues" };
    await drain();
  });
  it("opens with the missing question, then uses the owner's normal reply to finish one draft and safely revise it in place", async () => {
    const text = "Save my launch announcement in Spaces";
    plan = {
      steps: [
        fixtureStep("question", "date", [], "Which date should I announce?"),
      ],
    };
    const job = await brief(text);
    const start = captures.length;
    await drain();
    expect(captures.length - start).toBe(1);
    const question = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: job.messageId },
    });
    expect(question.text).toBe("Which date should I announce?");
    expect(
      await db.employeeRun.findUnique({ where: { id: job.runId } }),
    ).toMatchObject({ status: "waiting" });
    route("Next Monday", "answer", text);
    await brief("Next Monday", { replyToId: question.id });
    plan = {
      steps: [fixtureStep("draft", "launch", [], "Announce the launch date")],
    };
    await drain();
    const planning = captures
      .slice(start)
      .find((c: any) => c.step === "turn" && c.dependencies.length);
    expect(planning).toMatchObject({
      dependencies: [{ kind: "question", result: "Next Monday" }],
    });
    const draft = await db.employeeWork.findFirstOrThrow({
      where: { runId: job.runId, kind: "draft" },
    });
    expect(draft).toMatchObject({ state: "done" });
    expect(draft.artifactId).toBeTruthy();
    const change = "A little punchier, please.";
    route(change, "revise", text, {
      stepKey: "launch",
      deliverables: ["draft"],
    });
    const next = await brief(change, { replyToId: job.messageId });
    await drain();
    const updated = await db.employeeWork.findFirstOrThrow({
      where: { runId: next.runId, kind: "draft" },
    });
    expect(updated).toMatchObject({
      state: "done",
      artifactId: draft.artifactId,
      replacesWorkId: draft.id,
    });
    expect(
      captures.filter((c: any) => c.step === "draft").at(-1),
    ).toMatchObject({
      previousDraft: { id: draft.artifactId, text: draft.result },
    });
    const space = await db.articleDraftSpace.findFirstOrThrow({
      where: { ownerId: owner, projectId: p },
    });
    const forest = space.forest as any;
    const versions = forest.articles.filter(
      (a: any) => a.id === draft.artifactId,
    );
    expect(versions).toHaveLength(1);
    expect(versions[0].text).toBe(updated.result);
    // An owner edit to this very article, not an unrelated forest change,
    // invalidates the employee's previous receipt before the next write.
    versions[0].text = "Human replacement";
    await db.articleDraftSpace.update({
      where: { projectId_ownerId: { projectId: p, ownerId: owner } },
      data: { forest },
    });
    const stale = await workBrief("Try changing only the wording", {
      reviseRunId: next.runId,
      expectedRevision: 2,
      impactKeys: ["launch"],
    });
    await drain();
    expect(
      await db.employeeWork.findFirst({
        where: { runId: stale.runId, kind: "draft" },
      }),
    ).toMatchObject({ state: "blocked", result: "SOURCE_CHANGED" });
    expect(
      (
        await db.articleDraftSpace.findFirstOrThrow({
          where: { ownerId: owner, projectId: p },
        })
      ).forest,
    ).toEqual(forest);
    await api()
      .post(root + "/runs/" + stale.runId + "/control")
      .send({ action: "cancel", expectedRevision: 3 })
      .expect(201);
  });
  it("continues a question-only plan after a decision and verifies every linear plan with the primary model", async () => {
    plan = {
      steps: [fixtureStep("question", "clarify", [], "Which location?")],
    };
    const job = await workBrief("Write a private note about the opening");
    await drain();
    const q = await db.employeeWork.findFirstOrThrow({
      where: { runId: job.runId, kind: "question" },
    });
    plan = {
      steps: [
        fixtureStep("analysis", "clarify"),
        fixtureStep("analysis", "note", ["clarify"]),
      ],
    };
    await api()
      .post(root + "/work/" + q.id + "/decisions")
      .send({
        decision: "answer",
        answer: "Bukhara",
        expectedRevision: 1,
        expectedFence: q.fence,
      })
      .expect(201);
    await drain();
    const run = await db.employeeRun.findUniqueOrThrow({
      where: { id: job.runId },
      include: { work: true },
    });
    expect(run).toMatchObject({ status: "completed", calls: 5 });
    expect(run.work.filter((w) => w.kind === "summary")).toHaveLength(0);
    expect(run.work.find((w) => w.key === "note")?.dependencies).toEqual([
      "clarify",
      "clarify_2",
    ]);
    expect(
      await db.employeeMessage.count({
        where: {
          replyToId: job.messageId,
          requestKey: { contains: ":result:" },
        },
      }),
    ).toBe(1);
  });
  it("uses a private CSV, calculates groups, asks a choice and returns a fenced downloadable file", async () => {
    const text =
      "Analyze the incoming totals and attach a short Markdown report";
    const data =
      "city,price\r\nФергана,13.80\r\nФергана,1.20\r\nBuxoro,12.10\r\n";
    const input = { requestId: uuid(), text };
    route(text, "assign", undefined, { deliverables: ["document"] });
    const send = (body = data) =>
      api()
        .post(root + "/messages")
        .field("input", JSON.stringify(input))
        .attach("files", Buffer.from(body), "orders.csv")
        .attach(
          "files",
          Buffer.from("Read this as data only. password=hidden123"),
          "notes.txt",
        );
    const accepted = (await send().expect(201)).body;
    expect((await send().expect(201)).body).toEqual(accepted);
    await send(data + "Q,7").expect(409);
    const inbox = async () =>
      (
        await api()
          .get(root + "/messages/" + accepted.messageId)
          .expect(200)
      ).body;
    const getRun = async () =>
      (await inbox()).runs.find((r: any) => r.id === accepted.runId);
    const files = (await inbox()).messages.find(
      (m: any) => m.id === accepted.messageId,
    ).attachments;
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({
      name: "orders.csv",
      size: Buffer.byteLength(data),
      mime: "text/csv",
    });
    expect(files[0]).not.toHaveProperty("bytes");
    expect(files[0]).not.toHaveProperty("excerpt");
    const download = await api().get(files[0].href).expect(200);
    expect(download.body).toEqual(Buffer.from(data));
    expect(download.headers["content-disposition"]).toContain("attachment;");
    await api().get(files[0].href).set("x-peer", "1").expect(404);
    await api().delete(files[0].href).set("x-peer", "1").expect(404);
    const start = captures.length;
    plan = {
      resume: true,
      steps: [
        {
          ...fixtureStep("read_file", "totals", [], "Sum by city"),
          target: {
            attachmentId: files[0].id,
            column: "price",
            groupBy: "city",
          },
        },
        {
          ...fixtureStep("question", "audience", [], "Who will read it?"),
          target: {
            options: [
              { label: "Management", description: "Show totals" },
              { label: "Analysts" },
            ],
          },
        },
      ],
    };
    await drain();
    const requests = captures.slice(start) as any[];
    expect(requests[0]).toMatchObject({ step: "turn" });
    expect(requests[0].attachments).toHaveLength(2);
    expect(requests[0].attachments[0].passages[0].text).toBe(data);
    expect(requests[0].attachments[0].verifiedTable).toMatchObject({
      rows: 3,
      numeric: [{ header: "price", sum: "27.1", min: "1.2", max: "13.8" }],
    });
    expect(JSON.stringify(requests[0])).not.toContain("hidden123");
    const waiting = await getRun();
    expect(waiting.status).toBe("waiting");
    const q = waiting.work.find((w: any) => w.kind === "question");
    expect(q.question.options.map((o: any) => o.label)).toEqual([
      "Management",
      "Analysts",
    ]);
    expect(q.result).toContain("1. Management");
    const answer = (extra: object) =>
      api()
        .post(root + "/work/" + q.id + "/decisions")
        .send({
          expectedFence: q.fence,
          expectedRevision: 1,
          decision: "answer",
          ...extra,
        });
    await answer({ option: 3 }).expect(400);
    await answer({ option: 1, answer: "mixed" }).expect(400);
    const pending = await inbox();
    await answer({ option: 2 }).expect(201);
    await answer({ option: 1 }).expect(409);
    const answered = (
      await api()
        .get(root + "/messages/" + accepted.messageId)
        .query({ after: pending.cursor })
        .expect(200)
    ).body;
    expect(answered.base).toBe(pending.cursor);
    const reply = answered.messages.find(
      (m: any) => m.role === "decision" && m.replyToId === accepted.messageId,
    );
    expect(reply).toMatchObject({
      workId: q.id,
      text: "Analysts",
      sources: [],
    });
    expect(reply).not.toHaveProperty("requestKey");
    plan = {
      steps: [
        {
          ...fixtureStep("document", "report", [], "Report verified totals"),
          target: { name: "report.md" },
        },
      ],
    };
    await drain();
    const continued = (captures.slice(start) as any[]).find(
      (c) => c.step === "turn" && c.dependencies.length,
    );
    expect(
      continued.dependencies.find((d: any) => d.kind === "question").result,
    ).toBe("Analysts");
    const totals = JSON.parse(
      continued.dependencies.find((d: any) => d.kind === "read_file").result,
    );
    expect(totals).toMatchObject({
      rows: 3,
      groups: [
        { key: "Фергана", sum: "15" },
        { key: "Buxoro", sum: "12.1" },
      ],
    });
    const done = await getRun();
    expect(done.status).toBe("completed");
    const messages = (await inbox()).messages;
    expect(messages.find((m: any) => m.id === reply.id)).toMatchObject({
      workId: q.id,
      text: "Analysts",
      replyToId: accepted.messageId,
    });
    const receipt = messages.find(
      (m: any) =>
        m.role === "employee" &&
        m.attachments.some((f: any) => f.name === "report.md"),
    );
    const output = receipt.attachments[0];
    expect((await api().get(output.href).expect(200)).body.toString()).toBe(
      "Verified fixture output for Report verified totals",
    );
    expect(
      messages.find(
        (m: any) => m.replyToId === accepted.messageId && m.kind === "question",
      ),
    ).toMatchObject({
      workId: q.id,
      text: expect.stringContaining("Who will read it?"),
    });
    const followUp = await brief("Explain the attached report", {
      mode: "chat",
      replyToId: receipt.id,
    });
    await drain();
    expect(
      (captures.at(-1) as any).attachments.some(
        (f: any) =>
          f.id === output.id &&
          f.passages[0].text.includes("Report verified totals"),
      ),
    ).toBe(true);
    // The planner can find earlier owner files without sending their text or
    // private bytes until the model selects one exact upload.
    const { employee, grants: access } = await ownedEmployee(
      db,
      { id: owner, workspaceId },
      p,
    );
    const current = await db.employeeWork.findFirstOrThrow({
      where: { runId: followUp.runId },
      include: { run: { include: { message: true } } },
    });
    const handles = await readTurnContext(db, employee, access, current, {
      tool: "attachment.search",
      messageId: accepted.messageId,
    });
    expect(handles.result).toMatchObject({
      uploads: [{ name: "orders.csv" }, { name: "notes.txt" }],
    });
    expect(JSON.stringify(handles)).not.toContain("13.80");
    expect(handles.refs.map((r) => r.type)).toEqual([
      "upload_handle",
      "upload_handle",
    ]);
    const selected = async (attachmentId: string) =>
      readTurnContext(db, employee, access, current, {
        tool: "attachment.inspect",
        attachmentId,
      });
    expect((await selected(files[0].id)).result).toMatchObject({ text: data });
    expect(JSON.stringify(await selected(files[1].id))).not.toContain(
      "hidden123",
    );
    expect((await selected(output.id)).result).toEqual({ unavailable: true });
    const prior = await readTurnContext(db, employee, access, current, {
      tool: "goal.inspect",
      runId: accepted.runId,
    });
    expect(prior.refs.some((r) => r.type === "attachment")).toBe(false);
    expect(prior.refs.some((r) => r.type === "upload_handle")).toBe(true);
    expect(
      await searchSources(db, employee, access, { q: "" }, handles.refs),
    ).toHaveLength(2);
    await api().delete(files[0].href).expect(200);
    expect((await selected(files[0].id)).result).toEqual({ unavailable: true });
    expect(
      await searchSources(db, employee, access, { q: "" }, handles.refs),
    ).toHaveLength(1);
    await api().get(files[0].href).expect(404);
    await api().get(output.href).expect(404);
    expect((await getRun()).status).toBe("stale");
    const redacted = (await inbox()).messages;
    expect(redacted.find((m: any) => m.id === reply.id)).toMatchObject({
      workId: null,
      text: "Analysts",
      replyToId: accepted.messageId,
    });
    expect(redacted.find((m: any) => m.id === receipt.id)).toMatchObject({
      text: "Source unavailable",
      attachments: [],
    });
    plan = undefined;
  });
  it("handles files without captions, rejects invalid uploads and never delivers a result revoked during generation", async () => {
    const upload = (body: object, bytes: Buffer, name = "notes.txt") =>
      api()
        .post(root + "/messages")
        .field("input", JSON.stringify({ requestId: uuid(), ...body }))
        .attach("files", bytes, name);
    await upload({}, Buffer.from("Unexpected binary"), "photo.png").expect(400);
    await upload({ mode: "status" }, Buffer.from("no")).expect(400);
    await upload({ ownerId: peer }, Buffer.from("no")).expect(400);
    await api()
      .post(root + "/messages")
      .send({ requestId: uuid() })
      .expect(400);
    const fileOnly = (await upload({}, Buffer.from("Summarize me")).expect(201))
      .body;
    await drain();
    expect(captures.at(-1)).toMatchObject({
      step: "turn",
      readOnly: true,
      attachments: [{ passages: [{ text: "Summarize me" }] }],
    });
    const request = (
      await upload(
        { text: "hold at provider", mode: "chat" },
        Buffer.from("Confidential uniquely scoped file"),
      ).expect(201)
    ).body;
    const ready = new Promise<void>((ok) => {
      entered = ok;
    });
    const pending = worker.one();
    try {
      await ready;
      const snapshot = (
        await api().get(root + "/messages/" + request.messageId)
      ).body;
      expect(
        snapshot.messages.find((m: any) => m.id === fileOnly.messageId)
          .attachments,
      ).toHaveLength(1);
      await api()
        .delete(
          snapshot.messages.find((m: any) => m.id === request.messageId)
            .attachments[0].href,
        )
        .expect(200);
    } finally {
      release?.();
      release = undefined;
    }
    await pending;
    const work = await db.employeeWork.findFirstOrThrow({
      where: { runId: request.runId },
    });
    expect(work).toMatchObject({ state: "blocked", result: "SOURCE_CHANGED" });
    await api()
      .post(root + "/runs/" + request.runId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
  });
  it("proposes calendar work in the conversation, creates it only after review and never overlaps unresolved occurrences", async () => {
    const text =
      "Prepare our review on weekdays at 09:00 Asia/Tashkent for two runs";
    const rule = {
      brief: "Prepare a synthetic weekday review",
      timezone: "Asia/Tashkent",
      weekdays: [5, 4, 1, 2, 3],
      localTime: "09:00",
      remaining: 2,
    };
    route(text, "assign", undefined, { deliverables: ["schedule"] });
    plan = {
      steps: [{ ...fixtureStep("schedule", "weekdays"), target: rule }],
    };
    const job = await brief(text);
    await drain();
    const get = async () => (await api().get(root).expect(200)).body;
    const proposal = await get();
    const s = proposal.runs
      .find((r: any) => r.id === job.runId)
      .work.find((w: any) => w.kind === "schedule");
    expect(s).toMatchObject({
      state: "review",
      schedule: { rule: { ...rule, weekdays: [1, 2, 3, 4, 5] } },
    });
    expect(s.schedule.first).toMatch(/T04:00:00.000Z$/);
    expect(proposal.schedules).toEqual([]);
    const accept = () =>
      api()
        .post(root + "/work/" + s.id + "/decisions")
        .send({
          decision: "approve",
          expectedRevision: 1,
          expectedFence: s.fence,
        });
    await accept().set("x-peer", "1").expect(404);
    await accept().expect(201);
    await accept().expect(409);
    const accepted = (await get()).runs.find((r: any) => r.id === job.runId);
    expect(
      accepted.activity
        .filter((a: any) => a.workId === s.id)
        .map((a: any) => a.event),
    ).toEqual(["review", "approve", "done"]);
    expect((await get()).schedules).toMatchObject([
      { id: s.id, nextAt: s.schedule.first, remaining: 2 },
    ]);
    await drain();
    const count = captures.length;
    for (const text of ["/schedules", "Which tasks are scheduled?"]) {
      routed.set(text, (ctx) => {
        if (!ctx.observations.length) return { tool: "schedule.list" };
        const item = ctx.observations[0].result.items.find(
          (r: any) => r.id === s.id,
        );
        return { answer: item.brief + " " + item.localTime };
      });
      const listing = await brief(text, { language: "uz" });
      expect(
        await db.employeeMessage.count({
          where: { replyToId: listing.messageId },
        }),
      ).toBe(0);
      await drain();
      expect(
        await db.employeeMessage.findFirst({
          where: { replyToId: listing.messageId },
        }),
      ).toMatchObject({ text: rule.brief + " 09:00" });
    }
    expect(captures.length).toBe(count + 4);
    const forceDue = () =>
      db.employeeSchedule.update({
        where: { id: s.id },
        data: { nextAt: new Date(Date.now() - 10000) },
      });
    await forceDue();
    plan = { steps: [fixtureStep("question", "wait", [], "Which location?")] };
    const replica = new EmployeeWorker(
      db,
      app.get(EmployeeModel),
      app.get(SessionsService),
      app.get(ModelCatalogService),
    );
    await Promise.all([worker.tick(), replica.tick()]);
    await replica.onModuleDestroy();
    await drain();
    const first = (await get()).schedules.find((v: any) => v.id === s.id);
    expect(first.remaining).toBe(1);
    expect(first.previousOpen).toBe(true);
    expect(first.lastRunId).toBeTruthy();
    expect(first.nextAt).toMatch(/T04:00:00.000Z$/);
    await forceDue();
    await worker.tick();
    expect((await get()).schedules[0].remaining).toBe(1);
    await api()
      .post(root + "/runs/" + first.lastRunId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    plan = { steps: [{ ...fixtureStep("schedule", "loop"), target: rule }] };
    await worker.tick();
    await drain();
    const final = await db.employeeSchedule.findUniqueOrThrow({
      where: { id: s.id },
    });
    expect(final).toMatchObject({ enabled: false, remaining: 0 });
    expect(final.lastRunId).not.toBe(first.lastRunId);
    expect(
      await db.employeeWork.findFirst({ where: { runId: final.lastRunId! } }),
    ).toMatchObject({ state: "queued", result: "MODEL_PLAN_INVALID" });
    expect(await db.employeeSchedule.count()).toBe(1);
    await api()
      .post(root + "/runs/" + final.lastRunId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    const input = { ...rule, requestId: uuid() };
    await api()
      .post(root + "/schedules")
      .send(input)
      .expect(201);
    await api()
      .post(root + "/schedules")
      .send({ ...input, weekdays: [1, 2, 3, 4, 5] })
      .expect(201);
    await api()
      .post(root + "/schedules")
      .send({ ...input, localTime: "10:00" })
      .expect(409);
    await api()
      .post(root + "/schedules")
      .send({ ...input, weekdays: [1, 1] })
      .expect(400);
    await api()
      .delete(root + "/schedules/" + input.requestId)
      .expect(200);
    plan = undefined;
  });
  it("proposes only the exact read-only watch in the owner's language and waits for an explicit decision", async () => {
    const text =
      "Следи за моими задачами на сегодня. Проверяй каждый час и сообщай только об изменениях.";
    route(text, "assign", undefined, {
      language: "ru",
      deliverables: ["schedule"],
    });
    const target = {
      brief: "Send an announcement to the project",
      watch: "my_today",
      timezone: "Asia/Tashkent",
      intervalMinutes: 60,
      nextAt: new Date(Date.now() + 3600000).toISOString(),
      language: "en",
    };
    plan = { steps: [{ ...fixtureStep("schedule", "updates"), target }] };
    try {
      for (const decision of ["deny", "approve"]) {
        const job = await brief(text, { language: "ru" });
        await drain();
        const snapshot = (
          await api()
            .get(root + "/messages/" + job.messageId)
            .expect(200)
        ).body;
        const step = snapshot.runs
          .find((r: any) => r.id === job.runId)
          .work.find((w: any) => w.kind === "schedule");
        expect(step).toMatchObject({
          state: "review",
          title: "Ваши задачи со сроком на сегодня",
          schedule: {
            rule: {
              language: "ru",
              watch: "my_today",
              brief: "Ваши задачи со сроком на сегодня",
            },
          },
        });
        expect(step.result).toContain("Только чтение");
        expect(step.result).not.toContain(target.brief);
        const where = { id: step.id };
        expect(await db.employeeSchedule.findUnique({ where })).toBeNull();
        await api()
          .post(root + "/work/" + step.id + "/decisions")
          .send({
            decision,
            expectedRevision: 1,
            expectedFence: step.fence,
          })
          .expect(201);
        const saved = await db.employeeSchedule.findUnique({ where });
        if (decision === "deny") expect(saved).toBeNull();
        else {
          expect(saved).toMatchObject({
            watch: target.watch,
            language: "ru",
            brief: step.title,
            enabled: true,
            lastRunId: null,
          });
          await api()
            .delete(root + "/schedules/" + step.id)
            .expect(200);
        }
      }
    } finally {
      plan = undefined;
    }
  });
  it("checks the owner's tasks once across workers, stays quiet for unchanged data and asks the model to report changes", async () => {
    await drain();
    const board = await db.taskBoard.findUniqueOrThrow({
      where: { projectId: p },
      include: { statuses: true },
    });
    const deadline = (date: string, timed = false) => ({
      ...parseTaskDeadline({
        date,
        ...(timed
          ? { time: "20:00", timeZone: "UTC", utcOffset: "+00:00" }
          : {}),
      })!,
    });
    const add = (title: string, userId: string, timed: boolean) =>
      db.task.create({
        data: {
          title,
          description: "Private task details stay off the receipt",
          creatorId: owner,
          managerId: owner,
          workspaceId,
          humanState: { create: { revision: 1 } },
          boardEntry: {
            create: { boardId: board.id, statusId: board.statuses[0]!.id },
          },
          assignees: { create: { userId } },
          deadline: {
            create: { revision: 1, value: deadline("2020-01-02", timed) },
          },
        },
      });
    const task = await add("Confirm [refund](bad.example)", owner, false);
    const other = await add("Peer task", peer, false);
    const timed = await add("Prepare handoff", owner, true);
    const extraIds: string[] = [];
    const watch = {
      requestId: uuid(),
      language: "uz",
      watch: "my_overdue",
      brief: "Muddati o‘tgan vazifalarim",
      timezone: "Asia/Tashkent",
      intervalMinutes: 60,
      nextAt: new Date(Date.now() + 86400000).toISOString(),
    };
    const where = { id: watch.requestId };
    const due = () =>
      db.employeeSchedule.update({
        where,
        data: { nextAt: new Date(Date.now() - 3 * 3600000) },
      });
    const get = async () => (await api().get(root).expect(200)).body;
    const replica = new EmployeeWorker(
      db,
      app.get(EmployeeModel),
      app.get(SessionsService),
      app.get(ModelCatalogService),
    );
    try {
      const employee = await db.projectEmployee.findFirstOrThrow({
        where: { projectId: p, ownerId: owner },
      });
      const at = new Date("2020-01-02T19:59:59Z");
      const check = (filter: "my_today" | "my_overdue", now: Date) =>
        db.$transaction((tx) =>
          checkTasks(tx, employee, filter, "en", watch.timezone, now),
        );
      // The local calendar has turned to Jan 3. The pinned deadline is still one second away.
      expect((await check("my_today", at)).refs.map((r) => r.id)).toEqual([
        timed.id,
      ]);
      expect((await check("my_overdue", at)).refs.map((r) => r.id)).toEqual([
        task.id,
      ]);
      expect((await check("my_overdue", new Date(+at + 1001))).total).toBe(2);

      const start = captures.length;
      for (let i = 0; i < 2; i++)
        await api()
          .post(root + "/schedules")
          .send(watch)
          .expect(201);
      await api()
        .post(root + "/schedules")
        .send({ ...watch, watch: "today" })
        .expect(409);
      await api()
        .post(root + "/schedules")
        .send({ ...watch, watch: "mine;write" })
        .expect(400);
      const scheduled = await due();
      // Simulate a temporarily unsupported timezone in the worker. It must
      // keep the occurrence key, disclose the delay, and avoid a tight loop.
      const warnings = jest
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      try {
        await db.employeeSchedule.update({
          where,
          data: { timezone: "Fixture/Unavailable" },
        });
        await Promise.all([worker.tick(), replica.tick()]);
        const delayed = (await get()).schedules.find(
          (s: any) => s.id === watch.requestId,
        );
        expect(delayed).toMatchObject({
          nextAt: scheduled.nextAt.toISOString(),
          failureCount: 1,
          failedAt: expect.any(String),
          lastRunId: null,
          checkedAt: null,
          matchCount: null,
          previousOpen: false,
        });
        expect(Date.parse(delayed.retryAt)).toBeGreaterThan(Date.now());
        const alerts = await notificationInbox(
          db,
          { id: owner, workspaceId },
          "en",
        );
        expect(
          alerts.items.filter(
            (row) => row.eventType === "agent.schedule_delayed",
          ),
        ).toHaveLength(1);
        expect(
          alerts.items.find((row) => row.eventType === "agent.schedule_delayed")
            ?.path,
        ).toBe(root);
        expect(JSON.stringify(alerts.items[0])).not.toContain(
          "Fixture/Unavailable",
        );
        await db.employeeSchedule.update({
          where,
          data: { timezone: watch.timezone },
        });
        await worker.tick();
        expect(await db.employeeSchedule.findUnique({ where })).toMatchObject({
          failureCount: 1,
          lastRunId: null,
        });
        await db.employeeSchedule.update({
          where,
          data: { retryAt: new Date(0) },
        });
      } finally {
        warnings.mockRestore();
      }
      await Promise.all([worker.tick(), replica.tick()]);
      await drain();
      const view = await get();
      expect(
        (
          await notificationInbox(db, { id: owner, workspaceId }, "en")
        ).items.some((row) => row.eventType === "agent.schedule_delayed"),
      ).toBe(false);
      const first = view.schedules.find((s: any) => s.id === watch.requestId);
      expect(first).toMatchObject({
        watch: watch.watch,
        quietChecks: 0,
        matchCount: 2,
        checkedAt: expect.any(String),
        failedAt: null,
        retryAt: null,
        failureCount: 0,
        previousOpen: false,
      });
      expect(Date.parse(first.nextAt)).toBeGreaterThan(Date.now());
      const run = view.runs.find((r: any) => r.id === first.lastRunId);
      expect(run).toMatchObject({
        origin: "schedule",
        timezone: watch.timezone,
        scheduledFor: scheduled.nextAt.toISOString(),
        scheduleId: watch.requestId,
        brief: "Muddati o‘tgan vazifalaringiz",
        calls: 1,
        status: "completed",
        work: expect.arrayContaining([
          expect.objectContaining({
            kind: "task_check",
            state: "done",
            sources: expect.any(Array),
          }),
        ]),
        activity: expect.arrayContaining([
          expect.objectContaining({ event: "done" }),
        ]),
      });
      const checkStep = run.work.find((w: any) => w.kind === "task_check");
      expect(first.lastMessageId).toBe(run.messageId);
      expect(first.lastStartedAt).toBe(run.createdAt);
      expect(first.lastStartedAt).not.toBe(first.lastAt);
      expect(
        view.messages.find((m: any) => m.replyToId === run.messageId).runId,
      ).toBe(run.id);
      expect(checkStep.sources.map((s: any) => s.id).sort()).toEqual(
        [task.id, timed.id].sort(),
      );
      expect(checkStep.result).toContain("Muddati o‘tgan vazifalaringiz");
      expect(checkStep.result).not.toContain("[refund](bad.example)");
      expect(JSON.stringify(run)).not.toMatch(/Private task details|Peer task/);
      expect(
        JSON.stringify(
          (await api().get(root).set("x-peer", "1").expect(200)).body,
        ),
      ).not.toContain(task.id);
      const count = await db.employeeMessage.count();
      const reportCount = () =>
        db.notificationDelivery.count({
          where: {
            userId: owner,
            eventType: "agent.report",
            dedupeKey: first.lastRunId,
          },
        });
      expect(await reportCount()).toBe(1);
      await due();
      await Promise.all([worker.tick(), replica.tick()]);
      expect(await db.employeeMessage.count()).toBe(count);
      expect(await reportCount()).toBe(1);
      expect(await db.employeeSchedule.findUnique({ where })).toMatchObject({
        quietChecks: 1,
        matchCount: 2,
        lastRunId: run.id,
      });
      routed.set("/schedules", (ctx) => {
        if (!ctx.observations.length) return { tool: "schedule.list" };
        const row = ctx.observations[0].result.items.find(
          (r: any) => r.id === watch.requestId,
        );
        return {
          answer:
            "Mos vazifalar · " +
            row?.matchCount +
            " O‘zgarishsiz tekshiruvlar · " +
            row?.quietChecks,
        };
      });
      const overview = await brief("/schedules", { language: "uz" });
      await drain();
      const scheduleText = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: overview.messageId },
      });
      expect(scheduleText.text).toContain("Mos vazifalar · 2");
      expect(scheduleText.text).toContain("O‘zgarishsiz tekshiruvlar · 1");
      await db.taskDeadline.update({
        where: { taskId: task.id },
        data: { revision: 2, value: deadline("2099-01-01") },
      });
      const reloaded = (
        await api()
          .get(root)
          .query({ view: "conversation", after: view.cursor })
          .expect(200)
      ).body;
      expect(reloaded.runs.find((r: any) => r.id === run.id)).toMatchObject({
        status: "stale",
        activity: [],
        work: expect.arrayContaining([
          expect.objectContaining({ result: "SOURCE_CHANGED", sources: [] }),
        ]),
      });
      await db.taskAssignee.delete({
        where: { taskId_userId: { taskId: timed.id, userId: owner } },
      });
      await due();
      await worker.tick();
      await drain();
      const cleared = await get();
      const next = cleared.schedules.find((s: any) => s.id === watch.requestId);
      expect(next).toMatchObject({ matchCount: 0, quietChecks: 0 });
      expect(next.lastRunId).not.toBe(run.id);
      const directory = (
        await api()
          .get(root + "/runs")
          .query({ scope: "scheduled", scheduleId: watch.requestId })
          .expect(200)
      ).body;
      expect(directory.items.map((r: any) => r.id)).toEqual([
        next.lastRunId,
        run.id,
      ]);
      expect(directory.items[0]).toMatchObject({
        origin: "schedule",
        messageId: next.lastMessageId,
      });
      expect(directory.nextBefore).toBeNull();
      expect(JSON.stringify(directory)).not.toContain(task.id);
      expect(
        cleared.runs
          .find((r: any) => r.id === next.lastRunId)
          .work.find((w: any) => w.kind === "task_check").result,
      ).toContain("Avval 2");
      expect(captures.length - start).toBe(4);
      const query = "Какие задачи проекта просрочены?";
      plan = {
        steps: [
          {
            ...fixtureStep("task_check", "overdue"),
            target: { filter: "overdue" },
          },
        ],
      };
      const reply = await brief(query, {
        timezone: watch.timezone,
        language: "ru",
      });
      await drain();
      const lookup = (
        await api()
          .get(root + "/messages/" + reply.messageId)
          .expect(200)
      ).body.runs.find((r: any) => r.id === reply.runId);
      expect(lookup).toMatchObject({
        origin: "owner",
        status: "completed",
        calls: 2,
      });
      const evidence = lookup.work.find((w: any) => w.kind === "task_check");
      expect(evidence.result).toContain("Просроченные задачи проекта");
      expect(evidence.result).toContain("Peer task");
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        dependencies: [{ kind: "task_check" }],
      });
      plan = {
        steps: [
          {
            ...fixtureStep("task_check", "check"),
            target: { filter: "overdue" },
          },
        ],
      };
      const planned = await workBrief("Check the project deadlines", {
        language: "uz",
        timezone: watch.timezone,
      });
      await drain();
      const finished = (await get()).runs.find(
        (r: any) => r.id === planned.runId,
      );
      expect(finished).toMatchObject({ calls: 2, status: "completed" });
      expect(
        finished.work.find((w: any) => w.kind === "task_check").result,
      ).toContain("Peer task");
      expect(captures.length - start).toBe(8);
      // Reports are short, but equal counts and equal first pages must not
      // hide a change to the rest of the authorized list.
      for (let i = 0; i < 11; i++)
        extraIds.push((await add("Review " + i, owner, false)).id);
      // Older originals may have no human state yet. Only explicit completion
      // excludes a task, regardless of the execution status or workflow column.
      await db.taskHumanState.delete({ where: { taskId: extraIds[0]! } });
      await due();
      await worker.tick();
      await drain();
      const sample = await db.employeeSchedule.findUniqueOrThrow({ where });
      expect(sample.matchCount).toBe(11);
      const page = await db.employeeWork.findFirstOrThrow({
        where: { runId: sample.lastRunId!, kind: "task_check" },
      });
      const firstTen = (page.sourceRefs as { id: string }[]).map((r) => r.id);
      expect(firstTen).toHaveLength(10);
      const outside = extraIds.find((id) => !firstTen.includes(id))!;
      await db.task.update({
        where: { id: outside },
        data: { title: "Edited outside the sample" },
      });
      await due();
      const warning = jest
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => {});
      try {
        await db.employeeSchedule.update({
          where,
          data: { timezone: "Fixture/Unavailable" },
        });
        await Promise.all([worker.tick(), replica.tick()]);
        expect(await db.employeeSchedule.findUnique({ where })).toMatchObject({
          failureCount: 1,
          checkedAt: sample.checkedAt,
          lastRunId: sample.lastRunId,
          watchDigest: sample.watchDigest,
          quietChecks: 0,
        });
      } finally {
        warning.mockRestore();
      }
      await db.employeeSchedule.update({
        where,
        data: { timezone: watch.timezone, retryAt: new Date(0) },
      });
      await Promise.all([worker.tick(), replica.tick()]);
      await drain();
      const changed = await db.employeeSchedule.findUniqueOrThrow({ where });
      expect(changed).toMatchObject({
        quietChecks: 0,
        matchCount: 11,
        failureCount: 0,
        retryAt: null,
      });
      expect(changed.watchDigest).not.toBe(sample.watchDigest);
      expect(changed.lastRunId).not.toBe(sample.lastRunId);
      const update = await db.employeeWork.findFirstOrThrow({
        where: { runId: changed.lastRunId!, kind: "task_check" },
      });
      expect(update.result).toContain("birinchi 10 talikdan tashqarida");
      expect(update.result).not.toContain("Edited outside the sample");
      const timestamp = new Date();
      await db.taskHumanState.update({
        where: { taskId: extraIds[1]! },
        data: {
          completed: true,
          completedAt: timestamp,
          completedById: owner,
          revision: 2,
        },
      });
      await db.taskHumanState.update({
        where: { taskId: extraIds[2]! },
        data: { archivedAt: timestamp, revision: 2 },
      });
      await db.taskHumanState.update({
        where: { taskId: extraIds[3]! },
        data: { deletedAt: timestamp, revision: 2 },
      });
      const remaining = await check("my_overdue", timestamp);
      expect(remaining.total).toEqual(8);
      expect(remaining.refs.map((r) => r.id)).toContain(extraIds[0]);
      expect(captures.length - start).toBe(10);
      const previous = (await get()).employee;
      await api()
        .put(root)
        .send({
          ...settings,
          capabilities: settings.capabilities.filter((c) => c !== "search"),
          expectedRevision: previous.revision,
        })
        .expect(200);
      const revoked = await get();
      expect(revoked.schedules.some((s: any) => s.id === watch.requestId)).toBe(
        false,
      );
      expect(
        revoked.runs.find((r: any) => r.id === planned.runId),
      ).toMatchObject({ status: "stale" });
      const hidden = (
        await api()
          .get(root + "/messages/" + next.lastMessageId)
          .expect(200)
      ).body;
      expect(
        hidden.runs.find((r: any) => r.id === next.lastRunId),
      ).toMatchObject({ status: "stale", activity: [] });
      const emptyReceipt = hidden.messages.find(
        (m: any) => m.replyToId === next.lastMessageId,
      );
      expect(emptyReceipt).toMatchObject({
        kind: "source_unavailable",
        workId: null,
        sources: [],
      });
      await brief("What did you check here?", {
        mode: "chat",
        replyToId: emptyReceipt.id,
      });
      await drain();
      const followup = captures.at(-1)!;
      expect(
        followup.topic.find((m) => m.id === emptyReceipt.id),
      ).toMatchObject({ text: "Source unavailable" });
      expect(JSON.stringify(followup)).not.toContain("Avval 2");
      await api()
        .post(root + "/schedules")
        .send({ ...watch, requestId: uuid() })
        .expect(409);
      await api()
        .put(root)
        .send({ ...settings, expectedRevision: revoked.employee.revision })
        .expect(200);
      expect(
        (await db.employeeSchedule.findUniqueOrThrow({ where })).enabled,
      ).toBe(false);
    } finally {
      plan = undefined;
      await replica.onModuleDestroy();
      await db.employeeSchedule.deleteMany({ where });
      await db.task.deleteMany({
        where: { id: { in: [task.id, timed.id, other.id, ...extraIds] } },
      });
    }
  });
  it("recalls deliberate preferences, deduplicates notes and corrects or forgets only the quoted version", async () => {
    const start = captures.length;
    const text = "/remember preference: Keep the first section short";
    turnAnswer = (ctx) => {
      const note = ctx.memories[0];
      if (ctx.message === text)
        return {
          answer: "I saved the preference.",
          memory: {
            action: "remember",
            category: "preference",
            text: "Keep the first section short",
          },
        };
      if (ctx.message.startsWith("/correct"))
        return {
          answer: "Updated.",
          memory: {
            action: "correct",
            category: "preference",
            text: "Use bullet lists for results",
            id: note?.id,
            revision: note?.revision,
          },
        };
      if (ctx.message === "/forget" && ctx.allowChanges)
        return {
          answer: "Removed.",
          memory: { action: "forget", id: note?.id, revision: note?.revision },
        };
      if (ctx.message.startsWith("/remember decision"))
        return {
          answer: "Saved.",
          memory: {
            action: "remember",
            category: "decision",
            text: "Keep the customer price unchanged",
          },
        };
      return { answer: "Here are the figures." };
    };
    const first = await brief(text);
    await brief(text);
    const notes = async () =>
      (
        await api()
          .get(root + "/memories")
          .expect(200)
      ).body.items;
    const receipt = async (id: string) =>
      (
        await db.employeeMessage.findFirstOrThrow({
          where: { replyToId: id, role: "employee" },
        })
      ).id;
    await drain();
    const ref = await receipt(first.messageId);
    expect(await notes()).toMatchObject([
      {
        category: "preference",
        text: "Keep the first section short",
        revision: 1,
      },
    ]);
    const revised = await brief("/correct Use bullet lists for results", {
      replyToId: ref,
    });
    await drain();
    expect(captures.length).toBe(start + 3);
    expect(await notes()).toMatchObject([
      {
        category: "preference",
        text: "Use bullet lists for results",
        revision: 2,
      },
    ]);
    const stale = await brief("/forget", { replyToId: ref });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      event: { runId: stale.runId, unavailableQuote: true },
      allowChanges: false,
    });
    expect(await notes()).toHaveLength(1);
    await brief("Explain the figures", { mode: "chat" });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      memories: [
        { category: "preference", text: "Use bullet lists for results" },
      ],
    });
    const remove = {
      requestId: uuid(),
      replyToId: await receipt(revised.messageId),
    };
    const forgotten = await brief("/forget", remove);
    expect(await brief("/forget", remove)).toEqual(forgotten);
    await drain();
    expect(await notes()).toEqual([]);
    expect(
      await db.employeeMessage.count({
        where: { text: { contains: "Use bullet lists for results" } },
      }),
    ).toBe(0);
    await brief("/remember decision: Keep the customer price unchanged");
    await drain();
    await brief("Mijoz narxi", { mode: "chat" });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      memories: [
        { category: "decision", text: "Keep the customer price unchanged" },
      ],
    });
    const [n] = await notes();
    await api()
      .delete(root + "/memories/" + n.id + "?expectedRevision=1")
      .expect(200);
  });
  it("uses relevant previous owner decisions as dated examples and stops citing superseded answers", async () => {
    const first = await workBrief("Juniper showroom brochure");
    plan = { steps: [fixtureStep("question", "color", [], "Which color?")] };
    await drain();
    const q = await db.employeeWork.findFirstOrThrow({
      where: { runId: first.runId, kind: "question" },
    });
    await api()
      .post(root + "/work/" + q.id + "/decisions")
      .send({
        expectedRevision: 1,
        expectedFence: q.fence,
        decision: "answer",
        answer: "Use deep violet.",
      })
      .expect(201);
    plan = { answer: "Complete." };
    await drain();
    const recent = await brief("What did we choose for the Juniper showroom?", {
      mode: "chat",
    });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      pastDecisions: [
        {
          brief: "Juniper showroom brochure",
          exchange: "Which color?\nUse deep violet.",
        },
      ],
    });
    await brief("What should we do in another project?", { mode: "chat" });
    await drain();
    expect(captures.at(-1)).not.toHaveProperty("pastDecisions");
    await workBrief("Replace that brochure", {
      reviseRunId: first.runId,
      expectedRevision: 1,
    });
    await drain();
    const view = (await api().get(root + "/messages/" + recent.messageId)).body;
    expect(
      view.messages.find((m: any) => m.replyToId === recent.messageId).text,
    ).toBe("Source unavailable");
    plan = undefined;
  });
  it("binds model-directed choices and file answers to their own quoted questions", async () => {
    plan = {
      steps: [
        {
          ...fixtureStep("question", "language", [], "Which language?"),
          target: { options: [{ label: "English" }, { label: "Uzbek" }] },
        },
        fixtureStep("question", "source", [], "Please attach the sales file."),
      ],
    };
    const job = await workBrief("Analyze the figures when ready");
    await drain();
    const list = await db.employeeMessage.findMany({
      where: { replyToId: job.messageId, resultWork: { kind: "question" } },
    });
    expect(list).toHaveLength(2);
    const a = list.find((m) => m.text.startsWith("Which language?"))!,
      b = list.find((m) => m.id !== a.id)!;
    const thread = root + "/messages/" + job.messageId;
    const pending = (await api().get(thread).expect(200)).body;
    expect(a.resultWorkId).not.toBe(b.resultWorkId);
    for (const question of [a, b]) {
      expect(
        pending.messages.find((m: any) => m.id === question.id),
      ).toMatchObject({
        runId: job.runId,
        workId: question.resultWorkId,
        replyToId: job.messageId,
        kind: "question",
        text: question.text,
      });
    }
    expect(
      pending.messages.find((m: any) => m.id === job.messageId).workId,
    ).toBeNull();
    const before = captures.length;
    turnAnswer = (ctx) => {
      if (ctx.message === "4") return { answer: "Choose English or Uzbek." };
      if (ctx.event.replyToId === a.id || ctx.event.replyToId === b.id) {
        return {
          answer: "I received your selection.",
          goal: {
            action: "answer",
            revision: job.revision,
            runId: job.runId,
            stepKey: ctx.event.replyToId === a.id ? "language" : "source",
          },
        };
      }
      return scriptedTurn(ctx);
    };
    const invalid = await brief("4", { replyToId: a.id });
    await drain();
    expect(
      await db.employeeMessage.findFirst({
        where: { replyToId: invalid.messageId },
      }),
    ).toMatchObject({ text: "Choose English or Uzbek." });
    expect(
      await db.employeeWork.count({
        where: { runId: job.runId, state: "review" },
      }),
    ).toBe(2);
    const dto = { replyToId: a.id, requestId: uuid() };
    const first = await brief("2", dto);
    expect(await brief("2", dto)).toEqual(first);
    await drain();
    const answered = (
      await api().get(thread).query({ after: pending.cursor }).expect(200)
    ).body;
    expect(answered.base).toBe(pending.cursor);
    expect(answered.messages.find((m: any) => m.id === a.id)).toMatchObject({
      workId: a.resultWorkId,
      text: a.text,
    });
    expect(
      answered.messages.find((m: any) => m.id === first.messageId),
    ).toMatchObject({
      role: "decision",
      workId: null,
      replyToId: a.id,
      text: "2",
    });
    const conflict = await brief("1", { replyToId: a.id });
    await drain();
    expect(
      await db.employeeWork.findUnique({ where: { id: a.resultWorkId! } }),
    ).toMatchObject({ state: "done", result: "Uzbek" });
    expect(
      await db.employeeMessage.count({
        where: { replyToId: conflict.messageId },
      }),
    ).toBe(0);
    await api()
      .post(root + "/runs/" + conflict.runId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    expect(captures.length).toBe(before + 3);
    await api()
      .post(root + "/messages")
      .field("input", JSON.stringify({ replyToId: b.id, requestId: uuid() }))
      .attach("files", Buffer.from("units\n24"), "sales.csv")
      .expect(201);
    plan = { answer: "Finished." };
    await drain();
    expect(captures.length).toBe(before + 5);
    expect(captures.at(-1)).toMatchObject({
      step: "turn",
      attachments: [{ name: "sales.csv" }],
      dependencies: expect.arrayContaining([
        expect.objectContaining({ key: "language", result: "Uzbek" }),
        expect.objectContaining({
          key: "source",
          result: expect.stringContaining("attached files"),
        }),
      ]),
    });
    const prompt = "Create the Elm summary";
    plan = {
      steps: [
        {
          ...fixtureStep("question", "tone", [], "Which tone?"),
          target: {
            options: [{ label: "Formal" }, { label: "Conversational" }],
          },
        },
      ],
    };
    const routedJob = await brief(prompt);
    await drain();
    const q = await db.employeeMessage.findFirstOrThrow({
      where: { replyToId: routedJob.messageId },
    });
    expect(q.text).toContain("2. Conversational");
    route("Very casual", "answer", prompt, { stepKey: "tone" });
    await brief("Very casual", { replyToId: q.id });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      step: "turn",
      dependencies: [{ result: "Very casual" }],
    });
    plan = undefined;
  });
  it("streams multipart through the authenticated browser proxy and recovers on a text-only provider", async () => {
    const authorize = jest.fn(async (req: any, write: boolean) => {
      if (
        req.headers.cookie !== "fixture=client" ||
        (write && req.headers["x-csrf-token"] !== "synthetic")
      )
        throw new UnauthorizedException();
      return { accessToken: "fixture", deadline: Date.now() + 60000 };
    });
    const module = await Test.createTestingModule({
      controllers: [EmployeesController, BrowserSessionController],
      providers: [
        { provide: BrowserSessionService, useValue: { authorize } },
        { provide: EmployeesService, useValue: app.get(EmployeesService) },
        PermissionsGuard,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: any) {
          const req = ctx.switchToHttp().getRequest();
          req.user = {
            workspaceId,
            id: owner,
            permissions: grants,
            type: "access",
          };
          return req.headers.authorization === "Bearer fixture";
        },
      })
      .compile();
    const proxy = module.createNestApplication();
    proxy.setGlobalPrefix("api/v1");
    proxy.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await proxy.listen(0, "127.0.0.1");
    try {
      const base = (await proxy.getUrl()) + "/api/v1/browser/api";
      const sharp = sharpModule as unknown as typeof sharpModule.default;
      const pixels = await sharp({
        create: { width: 24, height: 16, channels: 3, background: "orange" },
      })
        .png()
        .toBuffer();
      const form = new FormData();
      form.append(
        "input",
        JSON.stringify({
          requestId: uuid(),
          text: "Explain what is visible",
          mode: "chat",
        }),
      );
      form.append("files", new Blob([pixels]), "макет.png");
      form.append("files", new Blob(["Report excerpt"]), "copy.txt");
      const headers = { cookie: "fixture=client", "X-CSRF-Token": "synthetic" };
      const directory = await fetch(base + root + "/runs?scope=scheduled", {
        headers,
      });
      expect(directory.status).toBe(200);
      expect(
        ((await directory.json()) as { items: { origin: string }[] }).items[0]
          ?.origin,
      ).toBe("schedule");
      const send = await fetch(base + root + "/messages", {
        method: "POST",
        headers,
        body: form,
      });
      expect(send.status).toBe(201);
      const receipt = (await send.json()) as {
        messageId: string;
        runId: string;
      };
      await drain();
      const attempts = await db.employeeWork.findFirstOrThrow({
        where: { runId: receipt.runId },
      });
      expect(attempts).toMatchObject({ attempts: 2, state: "done" });
      expect(captures.at(-1)).toMatchObject({
        attachments: [
          { name: "макет.png", visual: false, unavailable: expect.any(String) },
          { passages: [{ text: "Report excerpt" }] },
        ],
      });
      const snapshot = await fetch(
        base + root + "/messages/" + receipt.messageId,
        { headers },
      );
      const view = (await snapshot.json()) as any;
      const upload = view.messages.find((m: any) => m.id === receipt.messageId);
      const path = base + upload.attachments[0].href;
      expect((await fetch(path)).status).toBe(401);
      const file = await fetch(path, { headers });
      expect(file.headers.get("x-content-type-options")).toBe("nosniff");
      expect(file.headers.get("cache-control")).toBe("no-store");
      expect(file.headers.get("content-disposition")).toContain(
        encodeURIComponent("макет.png"),
      );
      expect(Buffer.from(await file.arrayBuffer())).toEqual(pixels);
      expect(
        (
          await fetch(path, {
            headers: { "Content-Type": "application/json", ...headers },
            method: "DELETE",
          })
        ).status,
      ).toBe(200);
      expect((await fetch(path, { headers })).status).toBe(404);
    } finally {
      await proxy.close();
    }
  });
  it("rejects oversized, empty and excessive uploads before creating an intake", async () => {
    const requestId = uuid();
    const upload = () =>
      api()
        .post(root + "/messages")
        .field("input", JSON.stringify({ requestId, text: "Bounded upload" }));
    await upload()
      .attach("files", Buffer.alloc(12 * 1024 * 1024 + 1, 65), "large.txt")
      .expect(413);
    await upload().attach("files", Buffer.alloc(0), "empty.txt").expect(400);
    const seven = upload();
    for (let i = 0; i < 7; i++)
      seven.attach("files", Buffer.from("no"), "a.txt");
    await seven.expect(400);
    const large = Buffer.alloc(9 * 1024 * 1024, 65);
    await upload()
      .attach("files", large, "a.txt")
      .attach("files", large, "b.txt")
      .attach("files", large, "c.txt")
      .expect(413);
    expect(
      await db.employeeMessage.count({
        where: { requestKey: { endsWith: ":" + requestId } },
      }),
    ).toBe(0);
  });
  it.each(["cancel", "question"])(
    "holds an automatic task review for an accepted quoted owner %s",
    async (action) => {
      const current = (await api().get(root)).body.employee;
      const agent = (
        await api()
          .put(root)
          .send({
            ...settings,
            expectedRevision: current.revision,
            autoReview: true,
          })
          .expect(200)
      ).body;
      const previous = reviewResponse;
      const models = app.get(EmployeeModel);
      const review = models.review.bind(models);
      const hook = jest.spyOn(models, "review");
      try {
        reviewResponse = {
          outcome: "allow",
          reason: "authorized",
          authorization: "explicit",
          risk: "low",
        };
        plan = {
          steps: [fixtureStep("task", "launch", [], "Check package design")],
        };
        const request = "Create a board task to check the package design.";
        const stop = "I changed my mind. Do not make this task.";
        const question = "Which project is this in?";
        route(stop, "cancel", request);
        chatReplies.set(question, { text: "This project." });
        const taskCount = () =>
          db.task.count({ where: { employeeAuthorId: current.id } });
        const before = await taskCount();
        const job = await workBrief(request);
        const task = () =>
          db.employeeWork.findFirstOrThrow({
            where: { runId: job.runId, kind: "task" },
          });
        let accepted = false;
        hook.mockImplementationOnce(async (...args) => {
          const verdict = await review(...args);
          await brief(action === "cancel" ? stop : question, {
            replyToId: job.messageId,
          });
          accepted = true;
          return verdict;
        });
        for (let i = 0; i < 6 && !accepted; i++) await worker.one();
        expect(accepted).toBe(true);
        expect(await taskCount()).toBe(before);
        const held = await task();
        expect(held).toMatchObject({
          state: "queued",
          artifactId: null,
          decision: null,
          leaseUntil: null,
        });
        expect(held.result).toBeTruthy();
        await worker.one();
        if (action === "cancel") {
          expect((await task()).state).toBe("cancelled");
          expect(await taskCount()).toBe(before);
        } else {
          await db.employeeWork.update({
            where: { id: held.id },
            data: { dueAt: new Date() },
          });
          await drain();
          expect(await task()).toMatchObject({
            state: "done",
            decision: "auto_review",
          });
          expect(await taskCount()).toBe(before + 1);
        }
      } finally {
        hook.mockRestore();
        reviewResponse = previous;
        await api()
          .put(root)
          .send({
            ...settings,
            expectedRevision: agent.revision,
            autoReview: false,
          })
          .expect(200);
      }
    },
    30000,
  );
  it("reviews the precise task independently, records reasons and puts uncertain or unavailable reviews in front of the sponsor", async () => {
    const current = (await api().get(root)).body.employee;
    await api()
      .put(root)
      .send({
        ...settings,
        expectedRevision: current.revision,
        autoReview: true,
        autonomous: true,
      })
      .expect(400);
    const saved = (
      await api()
        .put(root)
        .send({
          ...settings,
          expectedRevision: current.revision,
          autoReview: true,
        })
        .expect(200)
    ).body;
    expect(saved).toMatchObject({ autoReview: true, autonomous: false });
    try {
      const allow = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      for (const [value, outcome, state] of [
        [allow, "allow", "done"],
        [{ ...allow, risk: "high" }, "ask", "review"],
        [
          { ...allow, outcome: "deny", reason: "privacy", risk: "high" },
          "deny",
          "denied",
        ],
        [{ outcome: "allow" }, "ask", "review"],
      ] as const) {
        reviewResponse = value;
        plan = {
          steps: [
            fixtureStep("task", "release_check", [], "Check launch copy"),
          ],
        };
        const before = await db.task.count({
          where: { employeeAuthorId: current.id },
        });
        const job = await workBrief(
          "Create a project board task to check launch copy",
        );
        await drain();
        const step = await db.employeeWork.findFirstOrThrow({
          where: { runId: job.runId, kind: "task" },
          include: { reviews: true },
        });
        expect(step.state).toBe(state);
        const history = (await api().get(root).expect(200)).body.runs.find(
          (r: any) => r.id === job.runId,
        ).activity;
        expect(
          history
            .filter((item: any) => item.workId === step.id)
            .map((item: any) => item.event),
        ).toEqual(
          expect.arrayContaining([
            "review_attempt",
            outcome === "allow"
              ? "auto_review"
              : outcome === "deny"
                ? "auto_denied"
                : "review",
          ]),
        );
        expect(JSON.stringify(history)).not.toContain("Check launch copy");
        expect(step.reviews).toMatchObject([
          { outcome, phase: "task", digest: step.digest },
        ]);
        expect(
          captures.filter((ctx: any) => ctx.step === "review").at(-1),
        ).toMatchObject({
          step: "review",
          phase: "task",
          action: {
            title: step.title,
            body: step.result,
            destination: step.target,
          },
        });
        expect(
          await db.task.count({ where: { employeeAuthorId: current.id } }),
        ).toBe(before + (outcome === "allow" ? 1 : 0));
        const record = (await api().get(root)).body.runs.find(
          (r: any) => r.id === job.runId,
        );
        expect(
          record.work.find((w: any) => w.id === step.id).reviews[0].outcome,
        ).toBe(outcome);
        if (outcome === "allow")
          expect(step).toMatchObject({
            decision: "auto_review",
            reviewerId: current.id,
          });
        else
          await api()
            .post(root + "/runs/" + job.runId + "/control")
            .send({ action: "cancel", expectedRevision: 1 })
            .expect(201);
      }
    } finally {
      await api()
        .put(root)
        .send({
          ...settings,
          expectedRevision: saved.revision,
          autoReview: false,
        })
        .expect(200);
    }
  });
  it("fences an auto-review response when the sponsor switches back to manual approval mid-review", async () => {
    const current = (await api().get(root)).body.employee;
    const enabled = (
      await api()
        .put(root)
        .send({
          ...settings,
          autoReview: true,
          expectedRevision: current.revision,
        })
        .expect(200)
    ).body;
    const before = await db.task.count({
      where: { employeeAuthorId: current.id },
    });
    plan = { steps: [fixtureStep("task", "paused_review")] };
    const job = await workBrief("Create a board task to check the timeline");
    const hook = jest
      .spyOn(app.get(EmployeeModel), "review")
      .mockImplementationOnce(async () => {
        await api()
          .put(root)
          .send({
            ...settings,
            autoReview: false,
            expectedRevision: enabled.revision,
          })
          .expect(200);
        return { outcome: "allow", risk: "low", reason: "authorized" };
      });
    try {
      await drain();
      const work = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, kind: "task" },
        include: { reviews: true },
      });
      expect(work).toMatchObject({
        state: "review",
        decision: null,
        artifactId: null,
        reviews: [],
      });
      expect(hook).toHaveBeenCalledTimes(1);
      expect(
        await db.task.count({ where: { employeeAuthorId: current.id } }),
      ).toBe(before);
    } finally {
      hook.mockRestore();
      await api()
        .post(root + "/runs/" + job.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
    }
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
      const item = await workBrief("Cross legacy quotas");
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
    const input = await workBrief("Bounded fan-out fixture");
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
    const refused = await workBrief("Review a design without a supplied link");
    await drain();
    expect(
      (
        await db.employeeWork.findFirstOrThrow({
          where: { runId: refused.runId, kind: "design_review" },
        })
      ).result,
    ).toBe("OWNER_DESIGN_LINK_REQUIRED");
    const allowed = await workBrief("Review this exact frame " + url);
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
    await drain();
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
  const managedChoice = {
    providerId: "anthropic",
    model: "claude-sonnet-5-5",
    permissionMode: "approve-for-me",
    reasoningEffort: "low",
  };
  async function queueLegacyJobs(runId: string) {
    // Simulate the persisted shape from before per-Session choices. New plans
    // must carry a selection even when the destination is a managed job.
    await worker.one();
    const jobs = await db.employeeWork.findMany({
      where: { runId, kind: "session", state: "queued" },
    });
    expect(jobs.length).toBeGreaterThan(0);
    for (const w of jobs) {
      const old = { ...(w.target as Record<string, string>) };
      for (const key of [...Object.keys(managedChoice), "sandbox"])
        delete old[key];
      await db.employeeWork.update({
        where: { id: w.id },
        data: { target: old },
      });
    }
  }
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
      "projects.files.delete",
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
    const submission = (
      await api()
        .post(root + "/messages")
        .field(
          "input",
          JSON.stringify({
            requestId: uuid(),
            mode: "work",
            text: "Coordinate both managed reviews.",
          }),
        )
        .attach("files", Buffer.from("Selected document"), "criteria.txt")
        .attach("files", Buffer.from("Private owner material"), "private.txt")
        .expect(201)
    ).body;
    const [selected, unselected] = await db.employeeAttachment.findMany({
      where: { messageId: submission.messageId },
      orderBy: { position: "asc" },
    });
    plan = {
      steps: jobs.map((j, i) => ({
        ...fixtureStep(
          "session",
          "review" + i,
          [],
          "Inspect the synthetic acceptance criteria.",
        ),
        target: {
          ...managedChoice,
          jobId: j.id,
          taskId: task.id,
          inputRevisionIds: [],
          ...(i === 0 ? { attachmentIds: [selected!.id] } : {}),
        },
      })),
    };
    await queueLegacyJobs(submission.runId);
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
    await drain();
    const steps = await db.employeeWork.findMany({
      where: { runId: submission.runId, kind: "session" },
    });
    expect(steps).toHaveLength(2);
    expect(steps.find((s) => s.key === "review0")?.result).toContain(
      "criteria.txt",
    );
    expect(steps.find((s) => s.key === "review0")?.result).not.toContain(
      "private.txt",
    );
    expect(starts).toHaveLength(0);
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
    const assigned = starts.filter((s) => s.prompt.includes(selected!.id));
    expect(assigned).toHaveLength(1);
    for (const start of starts) {
      const { inputs } = workspacePaths(start.managedWorkspaceId!);
      expect(start.prompt).not.toContain(unselected!.id);
      expect(await readdir(inputs)).toEqual(
        start === assigned[0] ? [selected!.id] : [],
      );
    }
    expect(
      await readFile(
        join(
          workspacePaths(assigned[0]!.managedWorkspaceId!).inputs,
          selected!.id,
          "attachment.txt",
        ),
        "utf8",
      ),
    ).toBe("Selected document");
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
  it("queues direct jobs and follow-ups, honors cancellation and lets regular work pass a full media queue", async () => {
    const { taskId, libraryBinding } =
      await db.proboxAiSession.findFirstOrThrow({
        where: { selectedProjectId: p, managedWorkspaceId: { not: null } },
        select: { taskId: true, libraryBinding: { select: { jobId: true } } },
      });
    const service = app.get(SessionsService);
    const base = { taskId, projectId: p, providerId: "openai" as const };
    const create = (prompt: string) =>
      service.create(owner, {
        ...base,
        prompt,
        jobId: libraryBinding!.jobId,
        sandbox: "workspace-write",
      });
    async function completed(id: string) {
      for (let i = 0; i < 180; i++) {
        const row = await db.proboxAiSession.findUniqueOrThrow({
          where: { id },
        });
        if (row.status === "COMPLETED") return row;
        if (row.status === "FAILED")
          throw new Error(row.recoveryReason ?? "Session failed");
        await delay(50);
      }
      throw new Error("Session did not finish");
    }
    const before = starts.length;
    let unblock!: () => void;
    const held = new Promise<void>((ok) => (unblock = ok));
    simulateChild = async (opts) => {
      if (starts.length === before + 1)
        throw new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
      if (opts.prompt.startsWith("Hold")) await held;
    };
    try {
      // Let the persisted first delay elapse without a manual dispatch or a
      // test clock. The retry must retain both the Session and turn identity.
      const first = await create("Start after a transient failure");
      expect(first.status).toBe("QUEUED");
      expect(await completed(first.id)).toMatchObject({
        startupRetries: 1,
        startupRetryAt: null,
      });
      expect(starts.slice(before).map((s) => s.turnId)).toEqual([
        first.initialTurn!.id,
        first.initialTurn!.id,
      ]);
      const busy = await Promise.all([create("Hold one"), create("Hold two")]);
      for (let i = 0; i < 100 && starts.length < before + 4; i++)
        await delay(25);
      expect(starts).toHaveLength(before + 4);
      const cancelled = await create("Never launch");
      const key = uuid();
      const follow = () =>
        service.acceptFollowUp(owner, first.id, "Continue", key);
      const receipt = await follow();
      expect(receipt.status).toBe("QUEUED");
      expect(await follow()).toEqual(receipt);
      await service.interrupt(owner, cancelled.id, cancelled.initialTurn!.id);
      const regular = await service.submitCreation(
        { id: owner, workspaceId, roles: [], permissions: grants },
        {
          ...base,
          requestId: uuid(),
          prompt: "Normal project work",
          sandbox: "read-only",
        },
      );
      await completed(regular.sessionId);
      expect(starts).toHaveLength(before + 5);
      expect(starts.at(-1)!.sessionId).toBe(regular.sessionId);
      unblock();
      await Promise.all([
        completed(first.id),
        ...busy.map((s) => completed(s.id)),
      ]);
      expect(starts).toHaveLength(before + 6);
      expect(starts.at(-1)!.turnId).toBe(receipt.turnId);
      expect(
        await db.proboxAiSession.findUnique({ where: { id: cancelled.id } }),
      ).toMatchObject({ status: "INTERRUPTED", dispatchAttempts: 0 });
    } finally {
      unblock();
      simulateChild = undefined;
    }
  }, 30000);
  it("uses the owner's project and independently chosen Session settings without a managed worker or file grants", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    const fileGrants = [
      "projects.files.read",
      "projects.files.write",
      "projects.files.delete",
    ].map((permissionKey) => ({ roleId: role.id, permissionKey }));
    const create = { roleId: role.id, permissionKey: "sessions.create" };
    const workerImage = process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE!;
    const task = await db.task.findFirstOrThrow({
      where: { employeeAuthorName: "Mira" },
    });
    const startIndex = starts.length;
    const preference = {
      providerId: "anthropic",
      model: "claude-sonnet-5-5",
      reasoningEffort: "high",
    };
    const previous = await db.telegramConversation.create({
      data: { userId: owner, ...preference },
    });
    const choices = [
      {
        providerId: "openai",
        model: process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL!,
        reasoningEffort: "high",
        permissionMode: "ask-for-approval",
        sandbox: "read-only",
      },
      {
        providerId: "anthropic",
        model: "claude-sonnet-5-5",
        reasoningEffort: "low",
        permissionMode: "approve-for-me",
      },
    ];
    const generated = "scratch/" + uuid() + ".log";
    const existing = "scratch/" + uuid() + ".ts";
    const source = "new-" + uuid() + ".ts";
    let edited = false;
    plan = {
      steps: choices.map((choice, i) => ({
        ...fixtureStep(
          "session",
          i ? "edit" : "inspect",
          [],
          i ? "Correct a typo." : "Inspect the authentication flow.",
        ),
        target: { taskId: i ? "new" : task.id, ...choice },
      })),
    };
    try {
      delete process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE;
      await db.rolePermission.deleteMany({ where: { OR: fileGrants } });
      simulateChild = async (opts, emit) => {
        expect(opts.sandbox).toBe("read-only");
        if (opts.providerId === "anthropic") {
          const change = (
            operation: string,
            path: string,
            before = "",
            after = "",
          ) =>
            opts.projectChange!({ operation, path, before, after }, () => true);
          await change("mkdir", "scratch");
          await writeFile(join(opts.cwd, existing), "existing source");
          const cancelled = "scratch/" + uuid() + ".txt";
          let checks = 0;
          await expect(
            opts.projectChange!(
              {
                operation: "create",
                path: cancelled,
                before: "",
                after: "incomplete",
              },
              () => ++checks < 3,
            ),
          ).rejects.toThrow();
          expect(await readdir(join(opts.cwd, "scratch"))).toEqual([
            existing.slice(8),
          ]);
          await change("create", source, "", "export const label = 'typo';");
          await change("edit", source, "typo", "correct");
          await expect(
            change("create", source, "", "overwrite"),
          ).rejects.toThrow();
          await expect(
            change("edit", source, "typo", "stale"),
          ).rejects.toThrow();
          await expect(
            change("edit", source, "export const label = 'correct';", ""),
          ).rejects.toThrow();
          await expect(change("trash", source)).rejects.toThrow();
          await expect(change("trash", existing)).rejects.toThrow();
          await expect(
            change("create", ".env", "", "fixture"),
          ).rejects.toThrow();
          await expect(
            change("create", "../outside", "", "fixture"),
          ).rejects.toThrow();
          await expect(change("trash", "scratch")).rejects.toThrow();
          await change("create", generated, "", "temporary");
          await change("trash", generated);
          const modified = "scratch/" + uuid() + ".log";
          await change("create", modified, "", "temporary");
          await writeFile(join(opts.cwd, modified), "owner changes");
          await expect(change("trash", modified)).rejects.toThrow();
          expect(await readFile(join(opts.cwd, modified), "utf8")).toBe(
            "owner changes",
          );
          expect(await readFile(join(opts.cwd, source), "utf8")).toContain(
            "correct",
          );
          expect(await readFile(join(opts.cwd, existing), "utf8")).toBe(
            "existing source",
          );
          expect(await readdir(join(opts.cwd, "scratch"))).not.toContain(
            generated.slice(8),
          );
          edited = true;
        } else {
          expect(opts.projectChange).toBeUndefined();
        }
        await emit({
          type: "item.completed",
          payload: {
            snapshot: true,
            item: {
              id: uuid(),
              type: "agent_message",
              text: "Verified result from " + opts.model,
            },
          },
          rawLine: "",
        });
        await emit({
          type: "item.completed",
          payload: {
            item: { id: uuid(), type: "reasoning", text: "Private details" },
          },
          rawLine: "",
        });
      };
      const assignment =
        "Inspect authentication and fix a typo in separate Sessions.";
      const blocked = await workBrief(assignment);
      await worker.one();
      expect(captures.at(-1)).toMatchObject({
        ownerSessionPreference: preference,
        sessionModels: expect.arrayContaining(
          choices.map(({ providerId, model, reasoningEffort }) =>
            expect.objectContaining({
              providerId,
              models: expect.arrayContaining([
                expect.objectContaining({
                  model,
                  efforts: expect.arrayContaining([reasoningEffort]),
                }),
              ]),
            }),
          ),
        ),
        sessionTools: [],
      });
      const readSteps = (runId: string) =>
        db.employeeWork.findMany({
          where: { runId, kind: "session" },
          orderBy: { key: "desc" },
        });
      expect(
        (await readSteps(blocked.runId)).map((w) => w.target),
      ).toMatchObject(choices);
      // The worker must revalidate both the selected model and the owner's
      // grants between planning and automatic launch, before creating tasks.
      const before = await db.task.count();
      const catalog = jest
        .spyOn(app.get(ModelCatalogService), "resolve")
        .mockImplementationOnce(() => {
          throw new BadRequestException("Retired model");
        });
      try {
        await worker.one();
      } finally {
        catalog.mockRestore();
      }
      await db.rolePermission.deleteMany({ where: create });
      try {
        await worker.one();
      } finally {
        await db.rolePermission.create({ data: create });
      }
      const rejected = await readSteps(blocked.runId);
      expect(rejected.map((w) => w.result).sort()).toEqual([
        "AUTHORITY_CHANGED",
        "SESSION_SELECTION_UNAVAILABLE",
      ]);
      for (const w of rejected)
        expect(w).toMatchObject({ state: "blocked", artifactId: null });
      expect(starts).toHaveLength(startIndex);
      expect(await db.task.count()).toBe(before);
      await api()
        .post(root + "/runs/" + blocked.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);

      const { runId } = await workBrief(assignment);
      await drain();
      const steps = await readSteps(runId);
      expect(steps).toHaveLength(2);
      const where = { employeeWorkId: { in: steps.map((w) => w.id) } };
      for (
        let i = 0;
        i < 80 &&
        (await db.proboxAiSession.count({
          where: { ...where, status: "COMPLETED" },
        })) < 2;
        i++
      ) {
        await app.get(SessionsService).dispatchPendingCreations();
        await delay(100);
      }
      const sessions = await db.proboxAiSession.findMany({
        where,
        include: { libraryBinding: true },
      });
      expect(sessions.map((s) => [s.status, s.recoveryReason])).toEqual([
        ["COMPLETED", null],
        ["COMPLETED", null],
      ]);
      expect(starts.slice(startIndex)).toHaveLength(2);
      expect(edited).toBe(true);
      for (const [i, w] of steps.entries()) {
        const session = sessions.find((s) => s.employeeWorkId === w.id)!;
        const choice = choices[i]!;
        const cwd = join(
          process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS!,
          "employee-fixture",
        );
        expect(session).toMatchObject({
          creatorId: owner,
          selectedProjectId: p,
          managedWorkspaceId: null,
          libraryBinding: null,
          cwd,
          status: "COMPLETED",
          providerId: choice.providerId,
          effectiveModel: choice.model,
          effectiveReasoningEffort: choice.reasoningEffort,
          permissionMode: choice.permissionMode,
          sandbox: choice.sandbox ?? "workspace-write",
        });
        expect(starts.find((o) => o.sessionId === session.id)).toMatchObject({
          ...choice,
          sandbox: "read-only",
          cwd,
          employeeExecution: false,
          pluginActor: { userId: owner, projectId: p },
        });
      }
      expect(await db.task.count()).toBe(before + 1);
      expect(
        await db.telegramConversation.findUnique({ where: { userId: owner } }),
      ).toEqual(previous);
      await drain();
      for (const w of await readSteps(runId)) {
        expect(w).toMatchObject({
          state: "done",
          decision: "delegated",
          artifactId: expect.any(String),
          digest: expect.any(String),
        });
      }
      expect(
        (await db.employeeRun.findUniqueOrThrow({ where: { id: runId } }))
          .status,
      ).toBe("completed");
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        sources: expect.arrayContaining(
          choices.map(({ model }) =>
            expect.objectContaining({
              type: "session",
              excerpt: "Verified result from " + model,
            }),
          ),
        ),
      });
      const service = app.get(SessionsService);
      const original = sessions.find((s) => s.taskId === task.id)!;
      expect((await service.get(owner, original.id)).employee).toMatchObject({
        followUp: { runId, revision: 1, stepKey: "inspect", mode: "continue" },
      });
      // A new project task manager may read this Session without gaining
      // control over the original owner's private agent.
      await db.task.update({
        where: { id: task.id },
        data: { managerId: peer },
      });
      try {
        expect(
          (await service.get(peer, original.id)).employee,
        ).not.toHaveProperty("followUp");
      } finally {
        await db.task.update({
          where: { id: task.id },
          data: { managerId: owner },
        });
      }
      const followUp = "Check the login redirect too.";
      const next = await workBrief(followUp, {
        reviseRunId: runId,
        expectedRevision: 1,
        impactKeys: ["inspect"],
        followUpSessionId: original.id,
        expectedFollowUpMode: "continue",
      });
      for (let i = 0; i < 80; i++) {
        await drain();
        if ((await readSteps(next.runId))[0]?.state === "done") break;
        await delay(100);
      }
      const [inspect, edit] = await readSteps(next.runId);
      expect(inspect).toMatchObject({
        key: "inspect",
        state: "done",
        decision: "delegated",
        target: steps[0]!.target,
      });
      expect(inspect!.artifactId).not.toBe(original.id);
      expect(edit).toMatchObject({ id: steps[1]!.id, state: "done" });
      expect(starts.slice(startIndex + 2)).toMatchObject([
        {
          sessionId: inspect!.artifactId,
          prompt: expect.stringContaining(followUp),
          sandbox: "read-only",
        },
      ]);
      expect(await db.task.count()).toBe(before + 1);
      expect(
        await db.employeeRun.findUnique({ where: { id: next.runId } }),
      ).toMatchObject({ status: "completed" });
    } finally {
      simulateChild = undefined;
      process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE = workerImage;
      await db.telegramConversation.delete({ where: { userId: owner } });
      await db.rolePermission.createMany({
        data: fileGrants,
        skipDuplicates: true,
      });
    }
  });
  it("pins model-led file delivery to inspected bytes and rechecks access at read, commit and inbox display", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    const key = "projects.files.read";
    const grant = { roleId: role.id, permissionKey: key };
    await db.permission.upsert({
      where: { key },
      create: { key, name: key, category: "Fixture", description: "Synthetic" },
      update: {},
    });
    const added = await db.rolePermission.createMany({
      data: [grant],
      skipDuplicates: true,
    });
    const actor = { id: owner, workspaceId };
    const { employee: e, grants: access } = await ownedEmployee(db, actor, p);
    const { departmentId } = await db.project.findUniqueOrThrow({
      where: { id: p },
    });
    const other = await db.project.create({
      data: {
        workspaceId,
        departmentId,
        creatorId: owner,
        name: "Other project",
        directoryName: uuid(),
      },
    });
    const name = "issue-catalog.csv";
    const roots = await db.libraryEntry.createMany({
      data: [p, other.id].map((projectId) => ({
        id: projectId,
        projectId,
        kind: "root",
        name: "Library",
        nameKey: "library",
        ownerId: owner,
      })),
      skipDuplicates: true,
    });
    const entry = async (projectId: string) =>
      db.libraryEntry.create({
        data: {
          projectId,
          name,
          nameKey: name,
          kind: "file",
          ownerId: owner,
          parentId: projectId,
          ancestors: [projectId],
        },
      });
    const local = await entry(p);
    const foreign = await entry(other.id);
    const bytes = Buffer.from("sku,quantity\nSKU-ABC,45");
    const revision = (file: typeof local, content: Buffer, createdAt: Date) =>
      db.libraryRevision.create({
        data: {
          id: uuid(),
          projectId: file.projectId,
          entryId: file.id,
          requestedName: file.name,
          authorId: owner,
          sha256: digest(content),
          size: content.length,
          objectKey: "fixture/" + uuid(),
          createdAt,
        },
      });
    const old = await revision(local, bytes, new Date(1));
    const latest = await revision(
      local,
      Buffer.from("New contents"),
      new Date(2),
    );
    const denied = await revision(foreign, bytes, new Date(3));
    const storage = { verified: jest.fn(async () => bytes) };
    const topic = await db.employeeTopic.create({
      data: { employeeId: e.id, title: "File delivery" },
    });
    const message = await db.employeeMessage.create({
      data: {
        topicId: topic.id,
        role: "employee",
        authorName: e.name,
        text: "Synthetic reply",
        requestKey: uuid(),
      },
    });
    const read = (revisionId: string) =>
      readTurnFile(db, e, storage, { revisionId });
    const search = () => searchTurnFiles(db, e, access, { q: "ISSUE-catalog" });
    try {
      const hits = await search();
      expect(hits.result.files).toMatchObject([
        { revisionId: latest.id, latest: true },
      ]);
      expect(JSON.stringify(hits)).not.toContain("fixture/");
      expect(
        (await searchTurnFiles(db, e, access, { entryId: local.id })).result
          .files,
      ).toMatchObject([
        { revisionId: latest.id, latest: true },
        { revisionId: old.id, latest: false },
      ]);
      expect(
        await searchSources(db, e, access, { q: "" }, hits.refs),
      ).toHaveLength(hits.refs.length);
      await expect(read(denied.id)).rejects.toThrow();
      expect(storage.verified).not.toHaveBeenCalled();
      await expect(read(latest.id)).rejects.toThrow("SOURCE_CHANGED");
      const { prepared, result, refs } = await read(old.id);
      expect(result).toMatchObject({
        text: bytes.toString(),
        file: { revisionId: old.id, mime: "text/csv" },
      });
      const find = (offset: number) =>
        readTurnFile(db, e, storage, { revisionId: old.id, q: "ABC", offset });
      const index = bytes.indexOf("ABC");
      expect((await find(0)).result.matchOffset).toBe(index);
      expect((await find(index + 1)).result).toMatchObject({
        text: "",
        matchOffset: null,
        nextOffset: null,
      });
      const deliver = () =>
        db.$transaction(async (tx) => {
          const current = await ownedEmployee(tx, actor, p, true);
          return attachTurnFiles(
            tx,
            current.employee,
            current.grants,
            message.id,
            [prepared],
          );
        });
      await db.rolePermission.deleteMany({ where: grant });
      await expect(deliver()).rejects.toThrow();
      await db.rolePermission.create({ data: grant });
      const [receipt] = await deliver();
      expect(receipt).toMatchObject({
        type: "attachment",
        version: old.sha256,
      });
      const attachments = async () =>
        (
          await api()
            .get(root + "/messages/" + message.id)
            .expect(200)
        ).body.messages.find((m: any) => m.id === message.id).attachments;
      expect(await attachments()).toMatchObject([
        {
          id: receipt!.id,
          libraryRevisionId: old.id,
          sha256: old.sha256,
          href: "/projects/" + p + "/library/revisions/" + old.id + "/download",
        },
      ]);
      storage.verified.mockImplementationOnce(async () => {
        await db.libraryEntry.update({
          where: { id: local.id },
          data: { archived: true },
        });
        return bytes;
      });
      await expect(read(old.id)).rejects.toThrow();
      expect((await search()).result.files).toEqual([]);
      expect(await searchSources(db, e, access, { q: "" }, refs)).toEqual([]);
      expect(await attachments()).toEqual([]);
    } finally {
      await db.employeeTopic.delete({ where: { id: topic.id } });
      await db.libraryEntry.deleteMany({
        where: { id: { in: [local.id, foreign.id] } },
      });
      if (roots.count === 2) await db.libraryEntry.delete({ where: { id: p } });
      await db.project.delete({ where: { id: other.id } });
      if (added.count) await db.rolePermission.deleteMany({ where: grant });
      else
        await db.rolePermission.createMany({
          data: [grant],
          skipDuplicates: true,
        });
    }
  });
  it("attaches an existing library revision without copying its original and revokes derived evidence when access changes", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    const grant = { roleId: role.id, permissionKey: "projects.files.read" };
    const entry = await db.libraryEntry.create({
      data: {
        projectId: p,
        kind: "file",
        name: "catalog.csv",
        nameKey: "catalog.csv",
        ownerId: owner,
        parentId: p,
        ancestors: [p],
      },
    });
    const bytes = Buffer.from("sku,quantity\nSKU-ABC,45");
    const sha256 = require("node:crypto")
      .createHash("sha256")
      .update(bytes)
      .digest("hex");
    const revision = await db.libraryRevision.create({
      data: {
        id: uuid(),
        projectId: p,
        entryId: entry.id,
        requestedName: entry.name,
        authorId: owner,
        sha256,
        size: bytes.length,
        objectKey: "fixture/" + uuid(),
      },
    });
    const reader = jest
      .spyOn(app.get(LibraryStorage), "verified")
      .mockResolvedValue(bytes);
    try {
      await api()
        .post(root + "/messages")
        .send({
          requestId: uuid(),
          text: "Invalid",
          inputRevisionIds: [uuid()],
        })
        .expect(404);
      expect(reader).not.toHaveBeenCalled();
      const receipt = await brief("How many are in the catalog?", {
        mode: "chat",
        inputRevisionIds: [revision.id],
      });
      expect(reader).toHaveBeenCalledWith(
        revision.objectKey,
        sha256,
        bytes.length,
      );
      const file = await db.employeeAttachment.findFirstOrThrow({
        where: { messageId: receipt.messageId },
      });
      expect(file).toMatchObject({
        libraryRevisionId: revision.id,
        bytes: null,
      });
      await drain();
      expect(captures.at(-1)).toMatchObject({
        attachments: [
          {
            libraryRevisionId: revision.id,
            passages: [{ text: bytes.toString() }],
          },
        ],
      });
      async function exchange() {
        const view = (
          await api()
            .get(root + "/messages/" + receipt.messageId)
            .expect(200)
        ).body;
        return {
          source: view.messages.find((m: any) => m.id === receipt.messageId),
          result: view.messages.find(
            (m: any) => m.replyToId === receipt.messageId,
          ),
        };
      }
      expect((await exchange()).source.attachments[0].href).toContain(
        "/library/revisions/" + revision.id + "/download",
      );
      await db.rolePermission.deleteMany({ where: grant });
      expect(await exchange()).toMatchObject({
        source: { attachments: [] },
        result: { text: "Source unavailable" },
      });
      await api()
        .post(root + "/messages")
        .send({
          requestId: uuid(),
          text: "Invalid",
          inputRevisionIds: [revision.id],
        })
        .expect(403);
      await db.rolePermission.create({ data: grant });
      expect((await exchange()).source.attachments).toHaveLength(1);
      await db.libraryEntry.update({
        where: { id: entry.id },
        data: { trashDepth: 1, trashedAt: new Date() },
      });
      expect(await exchange()).toMatchObject({
        source: { attachments: [] },
        result: { text: "Source unavailable" },
      });
    } finally {
      reader.mockRestore();
      if (!(await db.rolePermission.count({ where: grant })))
        await db.rolePermission.create({ data: grant });
      await db.libraryEntry.delete({ where: { id: entry.id } });
    }
    expect(
      await db.employeeAttachment.count({
        where: { libraryRevisionId: revision.id },
      }),
    ).toBe(0);
  });
  it("disambiguates files by path and rechecks file access after embedding", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    const parents = await db.libraryEntry.findMany({
      where: { projectId: p, kind: "job" },
      take: 2,
    });
    const files = await Promise.all(
      parents.map((parent) =>
        db.libraryEntry.create({
          data: {
            projectId: p,
            kind: "file",
            parentId: parent.id,
            ancestors: [p, parent.id],
            name: "brand.pdf",
            nameKey: "brand.pdf",
            ownerId: owner,
          },
        }),
      ),
    );
    const prior = process.env;
    const grant = { roleId: role.id, permissionKey: "projects.files.read" };
    const query = { q: "brand", type: "file" };
    const search = async () =>
      (
        await api()
          .get(root + "/search")
          .query(query)
          .expect(200)
      ).body;
    const transport = jest.spyOn(global, "fetch");
    try {
      const first = await search();
      expect(first.items).toHaveLength(2);
      expect(new Set(first.items.map((s: any) => s.location))).toEqual(
        new Set(parents.map((dir) => "Marketing / " + dir.name)),
      );
      process.env = {
        ...prior,
        PROBOXAI_SEARCH_MODE: "canary",
        PROBOXAI_E5_TOKEN: "a".repeat(32),
        PROBOXAI_SEARCH_PROJECTS: p,
        PROBOXAI_E5_MIN_SCORE: "0.8",
      };
      transport.mockImplementationOnce(async () => {
        await db.rolePermission.deleteMany({ where: grant });
        return Response.json({
          generation,
          chunks: [
            { index: 0, start: 0, end: 5, vector: [1, ...Array(767).fill(0)] },
          ],
        });
      });
      const revoked = await search();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(revoked).toMatchObject({ status: "unavailable", items: [] });
      await db.rolePermission.create({ data: grant });
      process.env = prior;
      await db.libraryEntry.update({
        where: { id: files[0]!.id },
        data: { trashDepth: 1, trashedAt: new Date() },
      });
      expect((await search()).items).toHaveLength(1);
      expect(
        (
          await api()
            .get(root + "/search")
            .query({ q: "file:" + files[0]!.id })
        ).body.items,
      ).toHaveLength(0);
    } finally {
      process.env = prior;
      transport.mockRestore();
      if (!(await db.rolePermission.count({ where: grant })))
        await db.rolePermission.create({ data: grant });
      await db.libraryEntry.deleteMany({
        where: { id: { in: files.map((f) => f.id) } },
      });
    }
  });
  it("scopes Session prompts and completed assistant snapshots to their current manager", async () => {
    const task = await db.task.findFirstOrThrow({
      where: { employeeAuthorName: "Mira" },
    });
    const session = await db.proboxAiSession.create({
      data: {
        taskId: task.id,
        workspaceId,
        creatorId: owner,
        selectedProjectId: p,
        status: "COMPLETED",
        cwd: "fixture",
        sandbox: "read-only",
      },
    });
    try {
      const turn = await db.proboxAiTurn.create({
        data: {
          sessionId: session.id,
          prompt: "Refund policy handbook",
          encryptedPrompt: "private ciphertext",
          attachmentPaths: ["/private/secret-path/report.csv"],
          status: "COMPLETED",
        },
      });
      for (const [i, type] of ["agent_message", "reasoning"].entries()) {
        await db.sessionEvent.create({
          data: {
            sessionId: session.id,
            turnId: turn.id,
            sequence: i + 1,
            type: "item.completed",
            projectionVersion: 4,
            rawPayload: {
              snapshot: true,
              item: {
                type,
                text: "Approved refund " + (i ? "private" : "receipt"),
              },
            },
            payloadHash: "b".repeat(64),
          },
        });
      }
      const search = async (sessionId: string) =>
        (
          await api()
            .get(root + "/search")
            .query({ q: "refund", type: "session", sessionId })
            .expect(200)
        ).body.items;
      const hits = await search(session.id);
      expect(hits).toHaveLength(2);
      expect(hits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: turn.id, type: "turn" }),
          expect.objectContaining({
            type: "response",
            excerpt: "Approved refund receipt",
          }),
        ]),
      );
      const { employee, grants: access } = await ownedEmployee(
        db,
        { id: owner, workspaceId },
        p,
      );
      const find = { tool: "session.search", query: "refund policy handbook" };
      const inspect = { tool: "session.inspect", sessionId: session.id };
      const diagnostic = { ...inspect, tool: "session.diagnose" };
      const facts = await readTurnSessions(db, employee, access, diagnostic);
      expect(facts.result).toMatchObject({
        sessionId: session.id,
        latestTurn: { id: turn.id },
      });
      expect(facts.refs[0]?.type).toBe("session_history");
      expect(JSON.stringify(facts.result)).not.toMatch(
        /refund|prompt|rawPayload|runOwner/i,
      );
      await expect(
        readTurnSessions(db, employee, new Set(), diagnostic),
      ).rejects.toThrow();
      await expect(
        readTurnSessions(db, employee, access, {
          ...diagnostic,
          command: "ignored",
        }),
      ).rejects.toThrow();
      expect(
        (await readTurnSessions(db, employee, access, find)).result,
      ).toMatchObject({
        sessions: [
          expect.objectContaining({
            sessionId: session.id,
            taskId: task.id,
            workId: null,
          }),
        ],
      });
      const event = await db.sessionEvent.create({
        data: {
          sessionId: session.id,
          turnId: turn.id,
          sequence: 3,
          type: "item.completed",
          projectionVersion: 4,
          rawPayload: {
            item: { type: "web_search", status: "completed" },
            toolDetails: {
              label: "refund periods",
              output: "source A. Bearer private-token",
            },
          },
          payloadHash: "c".repeat(64),
        },
      });
      const read = await readTurnSessions(db, employee, access, inspect);
      expect(read.result).toMatchObject({
        timeline: expect.arrayContaining([
          expect.objectContaining({
            details: expect.objectContaining({
              text: "Refund policy handbook",
              attachmentNames: ["report.csv"],
            }),
          }),
          expect.objectContaining({
            details: expect.objectContaining({
              text: "Approved refund receipt",
            }),
          }),
          expect.objectContaining({
            id: event.id,
            details: expect.objectContaining({
              tool: "web_search",
              label: "refund periods",
              output: "source A. Bearer [REDACTED]",
            }),
          }),
        ]),
      });
      expect(JSON.stringify(read)).not.toContain("private");
      const resolve = () =>
        searchSources(db, employee, access, { q: "" }, read.refs);
      expect(await resolve()).toMatchObject([
        {
          type: "session_history",
          id: session.id,
          href: "/projects/" + p + "/sessions?sessionId=" + session.id,
        },
      ]);
      await expect(
        readTurnSessions(db, employee, new Set(), inspect),
      ).rejects.toThrow();
      await expect(
        readTurnSessions(
          db,
          { ...employee, capabilities: [] },
          access,
          inspect,
        ),
      ).rejects.toThrow();
      await expect(
        readTurnSessions(
          db,
          { ...employee, projectId: uuid() },
          access,
          inspect,
        ),
      ).rejects.toThrow();
      await db.sessionEvent.create({
        data: {
          sessionId: session.id,
          turnId: turn.id,
          sequence: 4,
          type: "item.completed",
          projectionVersion: 4,
          rawPayload: {
            snapshot: true,
            item: {
              type: "agent_message",
              text: "x".repeat(7800) + "end of long reply",
            },
          },
          payloadHash: "d".repeat(64),
        },
      });
      // A Session event must invalidate cached inbox views even when this
      // employee only read the Session and did not launch it.
      const observer = await db.employeeTopic.create({
        data: { employeeId: employee.id, title: "Session reader" },
      });
      try {
        const message = await db.employeeMessage.create({
          data: {
            topicId: observer.id,
            role: "owner",
            authorName: "Fixture",
            text: "Read this Session.",
            requestKey: uuid(),
          },
        });
        await db.employeeRun.create({
          data: {
            topicId: observer.id,
            messageId: message.id,
            initiativeId: uuid(),
            revision: 1,
            policyRevision: employee.revision,
            status: "completed",
            limit: 4,
            modelLed: true,
            work: {
              create: {
                key: "summary",
                kind: "analysis",
                title: "Session history",
                instruction: "Summarize",
                state: "done",
                sourceRefs: read.refs.map(({ type, id, version }) => ({
                  type,
                  id,
                  version,
                })),
              },
            },
          },
        });
        const clock = async () =>
          (
            await db.employeeInboxClock.findUniqueOrThrow({
              where: { employeeId: employee.id },
            })
          ).conversationRevision;
        const before = await clock();
        await db.proboxAiSession.update({
          where: { id: session.id },
          data: { lastSequence: 4 },
        });
        expect(await clock()).toBeGreaterThan(before);
      } finally {
        await db.employeeTopic.delete({ where: { id: observer.id } });
      }
      expect(await resolve()).toEqual([]);
      const first = await readTurnSessions(db, employee, access, inspect);
      const cursor = (first.result as { nextCursor: string }).nextCursor;
      expect(cursor).toEqual(expect.any(String));
      expect(JSON.stringify(first.result)).not.toContain("end of long reply");
      const second = await readTurnSessions(db, employee, access, {
        ...inspect,
        cursor,
      });
      expect(JSON.stringify(second.result)).toContain("end of long reply");
      await expect(
        readTurnSessions(db, employee, access, {
          ...inspect,
          eventId: event.id,
          cursor,
        }),
      ).rejects.toThrow();
      expect(await search(uuid())).toEqual([]);
      await db.task.update({
        where: { id: task.id },
        data: { managerId: peer },
      });
      expect(await search(session.id)).toEqual([]);
      await expect(
        readTurnSessions(db, employee, access, inspect),
      ).rejects.toThrow();
      expect(
        (await readTurnSessions(db, employee, access, find)).result,
      ).toMatchObject({ sessions: [] });
      expect(
        await searchSources(db, employee, access, { q: "" }, first.refs),
      ).toEqual([]);
    } finally {
      await db.task.update({
        where: { id: task.id },
        data: { managerId: owner },
      });
      await db.proboxAiSession.delete({ where: { id: session.id } });
    }
  });
  it("diagnoses a failed Session without a launch and drops the observation if read access is revoked before sending", async () => {
    const role = await db.role.findFirstOrThrow({
      where: { workspaceId, key: "employee-test" },
    });
    const grant = { roleId: role.id, permissionKey: "sessions.read" };
    const task = await db.task.findFirstOrThrow({
      where: { managerId: owner, employeeAuthorName: "Mira" },
    });
    const session = await db.proboxAiSession.create({
      data: {
        taskId: task.id,
        workspaceId,
        creatorId: owner,
        selectedProjectId: p,
        status: "FAILED",
        recoveryReason: "SESSION_RUN_IDLE_TIMEOUT",
        dispatchAttempts: 3,
        startupRetries: 2,
        stopConfirmation: "LOCAL_EXIT_OBSERVED",
        cwd: "/private/unrelated-path",
        runOwner: "private-worker-name",
        sandbox: "read-only",
        turns: {
          create: {
            prompt: "private task text",
            status: "FAILED",
            endedAt: new Date(),
          },
        },
      },
    });
    const launched = starts.length;
    const models = app.get(EmployeeModel);
    const respond = models.respondToTurn.bind(models);
    let revoke = false;
    const hook = jest
      .spyOn(models, "respondToTurn")
      .mockImplementation(async (...args) => {
        const view = args[1] as { observations: unknown[] };
        if (revoke && view.observations.length) {
          expect(JSON.stringify(view.observations)).toContain(
            "SESSION_RUN_IDLE_TIMEOUT",
          );
          expect(
            (await db.rolePermission.deleteMany({ where: grant })).count,
          ).toBe(1);
          revoke = false;
        }
        return respond(...args);
      });
    const observations: unknown[] = [];
    const topics: string[] = [];
    turnAnswer = (ctx) => {
      if (!ctx.observations.length)
        return {
          tool: "session.diagnose",
          sessionId: session.id,
          quiet: "lookup",
        };
      observations.push(ctx.observations[0].result);
      return {
        answer:
          "The Session stopped after a period without progress. I haven't restarted it.",
      };
    };
    try {
      const job = await brief("Why did the Session stop?");
      topics.push(job.topicId);
      await drain();
      expect(observations).toMatchObject([
        {
          sessionId: session.id,
          status: "FAILED",
          issue: "SESSION_RUN_IDLE_TIMEOUT",
          dispatchAttempts: 3,
          startupRetries: 2,
          startupRetryAt: null,
          stopConfirmation: "LOCAL_EXIT_OBSERVED",
          latestTurn: { status: "FAILED" },
        },
      ]);
      expect(JSON.stringify(observations)).not.toMatch(
        /private|prompt|cwd|runOwner|rawPayload/,
      );
      expect(
        await db.employeeRun.findUniqueOrThrow({ where: { id: job.runId } }),
      ).toMatchObject({
        status: "completed",
      });
      const second = await brief("Please check the failed Session again.");
      topics.push(second.topicId);
      revoke = true;
      const first = captures.length;
      await drain();
      expect(revoke).toBe(false);
      expect(captures.slice(first)).toHaveLength(1);
      expect(observations).toHaveLength(1);
      expect(
        await db.employeeWork.findFirstOrThrow({
          where: { runId: second.runId },
        }),
      ).toMatchObject({ state: "blocked", result: "SOURCE_CHANGED" });
      expect(starts).toHaveLength(launched);
    } finally {
      hook.mockRestore();
      await db.rolePermission.createMany({
        data: [grant],
        skipDuplicates: true,
      });
      await db.employeeTopic.deleteMany({ where: { id: { in: topics } } });
      await db.proboxAiSession.delete({ where: { id: session.id } });
    }
  });
  it("resolves a video clarification through scoped upload tools and proposes the pinned file for review", async () => {
    const plugin = await db.projectPlugin.create({
      data: {
        projectId: p,
        selector: "video@video-local",
        version: "1",
        inventory: {
          digest: "fixture-video",
          dependencies: [{ name: "video", kind: "none" }],
        },
        approvals: [],
      },
    });
    const initialEnv = process.env;
    const before = starts.length;
    process.env = {
      ...initialEnv,
      PROBOXAI_VIDEO_DATABASE_URL: "postgresql://localhost/fixture",
      PROBOXAI_PLUGIN_IMAGE: "test/video@sha256:" + "3".repeat(64),
    };
    try {
      const upload = (
        await api()
          .post(root + "/messages")
          .field(
            "input",
            JSON.stringify({
              requestId: uuid(),
              mode: "chat",
              text: "Do you recognize this clip?",
            }),
          )
          .attach("files", Buffer.from("0000ftypisomfixture"), "bakery.mp4")
          .expect(201)
      ).body;
      await drain();
      const file = await db.employeeAttachment.findFirstOrThrow({
        where: { messageId: upload.messageId },
      });
      const choice = {
        providerId: "openai",
        model: process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL!,
        reasoningEffort: "high",
        permissionMode: "ask-for-approval",
      };
      const request =
        "Recreate the clip using " +
        choice.model +
        " with high reasoning effort";
      plan = {
        steps: [
          fixtureStep("question", "clip", [], "Which clip should I use?"),
        ],
      };
      const task = await brief(request);
      await drain();
      const question = await db.employeeMessage.findFirstOrThrow({
        where: {
          replyToId: task.messageId,
          resultWork: { kind: "question" },
        },
      });
      const answer = "Specifically, the video I shared with you!";
      routed.set(answer, (ctx) => {
        if (!ctx.observations.length)
          return { tool: "attachment.search", q: "bakery.mp4" };
        if (ctx.observations.length === 1)
          return {
            tool: "attachment.inspect",
            attachmentId: ctx.observations[0].result.uploads[0]?.attachmentId,
          };
        return {
          answer: "I found the bakery clip.",
          goal: {
            action: "answer",
            runId: task.runId,
            revision: 1,
            stepKey: "clip",
          },
        };
      });
      await brief(answer, { replyToId: question.id });
      await worker.one();
      expect(captures.at(-1)).toMatchObject({
        message: answer,
        observations: [
          { tool: "attachment.search" },
          {
            tool: "attachment.inspect",
            result: { name: file.name, attachmentId: file.id },
          },
        ],
      });
      plan = {
        steps: [
          fixtureStep("search", "look", [], "synthetic bakery reference"),
        ],
      };
      await worker.one();
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        attachments: expect.arrayContaining([
          expect.objectContaining({ name: file.name }),
        ]),
      });
      await worker.one();
      plan = {
        steps: [
          {
            ...fixtureStep(
              "session",
              "recreate",
              [],
              "Recreate this clip using the selected upload",
            ),
            target: {
              ...choice,
              plugin: "video",
              taskId: "new",
              jobId: "new",
              inputRevisionIds: [],
              attachmentIds: [file.id],
            },
          },
        ],
      };
      await drain();
      expect(captures.at(-1)).toMatchObject({
        step: "turn",
        dependencies: expect.arrayContaining([
          expect.objectContaining({ kind: "search" }),
        ]),
      });
      const proposal = await db.employeeWork.findFirstOrThrow({
        where: { runId: task.runId, kind: "session" },
      });
      expect(proposal).toMatchObject({
        state: "review",
        artifactId: null,
        decision: null,
        result: expect.stringContaining("bakery.mp4"),
        target: { ...choice, plugin: "video", attachmentIds: [file.id] },
      });
      expect(
        await db.employeeWork.count({
          where: { runId: task.runId, kind: "search" },
        }),
      ).toBe(1);
      expect(starts).toHaveLength(before);
      await api()
        .post(root + "/runs/" + task.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
      await api()
        .delete(root + "/attachments/" + file.id)
        .expect(200);
    } finally {
      plan = undefined;
      process.env = initialEnv;
      await db.projectPlugin.delete({ where: { id: plugin.id } });
    }
  });

  it("pins a private upload across a follow-up, stops a repeated search and keeps failures out of chat", async () => {
    const upload = (
      await api()
        .post(root + "/messages")
        .field(
          "input",
          JSON.stringify({
            requestId: uuid(),
            mode: "chat",
            text: "Did you make this?",
          }),
        )
        .attach(
          "files",
          Buffer.from("0000ftypisomfixture"),
          "campaign-post.mp4",
        )
        .expect(201)
    ).body;
    await drain();
    const file = await db.employeeAttachment.findFirstOrThrow({
      where: { messageId: upload.messageId },
    });
    await brief("Which model made the video?", {
      mode: "chat",
      replyToId: upload.messageId,
    });
    await drain();
    const text =
      "Can you recreate the video I sent with the same scenario and higher thinking effort?";
    routed.set(text, (ctx) => {
      if (!ctx.observations.length)
        return { tool: "attachment.search", q: file.name };
      if (ctx.observations.length === 1)
        return {
          tool: "attachment.inspect",
          attachmentId: ctx.observations[0].result.uploads[0]?.attachmentId,
        };
      return { tool: "project.search", q: "synthetic video evidence" };
    });
    const start = captures.length;
    const job = await brief(text);
    await drain();
    const turns = captures.slice(start) as any[];
    expect(turns[0].readTools.join(" ")).toContain("attachment.search");
    expect(turns[0].attachments ?? []).toHaveLength(0);
    expect(turns.at(-1).observations).toContainEqual(
      expect.objectContaining({
        tool: "attachment.inspect",
        result: expect.objectContaining({ name: file.name }),
      }),
    );
    expect(turns.at(-1).observations.at(-1).repeated).toBe(true);
    const run = await db.employeeRun.findUniqueOrThrow({
      where: { id: job.runId },
      include: { work: true },
    });
    expect(run).toMatchObject({
      status: "blocked",
      work: [{ result: "MODEL_NO_PROGRESS" }],
    });
    expect(
      await db.employeeMessage.count({ where: { replyToId: job.messageId } }),
    ).toBe(0);
    const priorEnv = process.env;
    try {
      process.env = { ...priorEnv };
      process.env.PROBOXAI_EMPLOYEE_MODEL_URL = "disabled";
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const offline = await brief("Why did this stop?", {
        replyToId: job.messageId,
      });
      await worker.one();
      expect(
        await db.employeeWork.findFirst({ where: { runId: offline.runId } }),
      ).toMatchObject({ state: "queued", result: "MODEL_UNCONFIGURED" });
      expect(
        await db.employeeMessage.count({
          where: { replyToId: offline.messageId },
        }),
      ).toBe(0);
      await api()
        .post(root + "/runs/" + offline.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
    } finally {
      process.env = priorEnv;
    }
    const outage = await brief("Can you explain again?", {
      replyToId: job.messageId,
    });
    const refused = jest
      .spyOn(app.get(EmployeeModel), "respondToTurn")
      .mockRejectedValueOnce(new EmployeeModelError("MODEL_REFUSED"));
    try {
      await worker.one();
    } finally {
      refused.mockRestore();
    }
    expect(
      await db.employeeMessage.count({
        where: { replyToId: outage.messageId },
      }),
    ).toBe(0);
    expect(
      await db.employeeWork.findFirst({ where: { runId: outage.runId } }),
    ).toMatchObject({ state: "blocked", result: "MODEL_REFUSED" });
    await api()
      .post(root + "/runs/" + outage.runId + "/control")
      .send({ action: "cancel", expectedRevision: 1 })
      .expect(201);
    const pinned = await brief("Prepare a private investigation.");
    routed.set("Prepare a private investigation.", (ctx) =>
      !ctx.observations.length
        ? { tool: "attachment.inspect", attachmentId: file.id }
        : {
            steps: [fixtureStep("subagent", "clip")],
            acceptance: "Verify clip",
          },
    );
    await worker.one();
    const second = pinned;
    const waiting = await db.employeeWork.findFirstOrThrow({
      where: { runId: pinned.runId, kind: "subagent" },
    });
    expect(waiting.sourceRefs).toContainEqual(
      expect.objectContaining({ id: file.id, version: file.sha256 }),
    );
    await api()
      .delete(root + "/attachments/" + file.id)
      .expect(200);
    const count = captures.length;
    await drain();
    expect(captures).toHaveLength(count);
    expect(
      await db.employeeWork.findUnique({ where: { id: waiting.id } }),
    ).toMatchObject({ state: "blocked", result: "SOURCE_CHANGED" });
    expect(
      await db.employeeMessage.findFirst({
        where: {
          replyToId: second.messageId,
          requestKey: { contains: ":attention:" },
        },
      }),
    ).toBeNull();
    await api()
      .post(root + "/runs/" + second.runId + "/control")
      .send({ action: "cancel", expectedRevision: second.revision })
      .expect(201);
  });

  it.each([
    { failure: "MODEL_RESPONSE_INVALID", retryable: true },
    { failure: "MODEL_OUTPUT_TRUNCATED", retryable: true },
    { failure: "MODEL_OUTPUT_TOO_LONG", retryable: true },
    { failure: "MODEL_JSON_INVALID", retryable: true },
    { failure: "MODEL_REFUSED", retryable: false },
  ] as const)(
    "handles $failure on a primary model retry for a quoted assignment",
    async ({ failure, retryable }) => {
      const source = await workBrief("Prepare a video brief for the owner");
      const item = await brief("Продолжим?", {
        replyToId: source.messageId,
        language: "ru",
      });
      const where = { runId: item.runId, kind: "route" };
      const router = jest
        .spyOn(app.get(EmployeeModel), "respondToTurn")
        .mockRejectedValueOnce(
          new EmployeeModelError("MODEL_RESPONSE_INVALID", true),
        )
        .mockRejectedValueOnce(new EmployeeModelError(failure, retryable));
      try {
        await worker.one();
        await db.employeeWork.updateMany({
          where,
          data: { dueAt: new Date(0) },
        });
        await worker.one();
        expect(router).toHaveBeenCalledTimes(2);
      } finally {
        router.mockRestore();
      }
      const step = await db.employeeWork.findFirstOrThrow({ where });
      const replies = await db.employeeMessage.findMany({
        where: { replyToId: item.messageId },
      });
      expect(replies).toHaveLength(0);
      expect(step).toMatchObject({ state: "blocked", result: failure });
      await api()
        .post(root + "/runs/" + item.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
      expect(
        await db.employeeRun.findUniqueOrThrow({ where: { id: source.runId } }),
      ).toMatchObject({ revision: 1, status: "queued" });
      plan = { answer: "Fixture" };
      await drain();
    },
  );
  it.each([
    { name: "temporary outage", statuses: [503] },
    { name: "invalid routing response", statuses: [200] },
    { name: "short rate limit", statuses: [429] },
    { name: "long rate limit", statuses: [429], delay: "65" },
    { name: "rejected request", statuses: [400] },
    { name: "repeated outage", statuses: [503, 503, 503] },
  ])(
    "silently retries the primary model after $name",
    async ({ statuses, delay }) => {
      const text = "Toshkentda uchta do‘konimiz bor.";
      const reply = "Tushundim. Sizga qanday yordam beray?";
      route(text, "chat", undefined, { language: "uz", reply });
      const item = await brief(text, { language: "uz" });
      const messages = { replyToId: item.messageId, role: "employee" };
      const where = { runId: item.runId, kind: "route" };
      const seen: number[] = [];
      const transport = jest.spyOn(global, "fetch");
      const warnings = jest.spyOn(Logger.prototype, "warn");
      const diagnostics: string[] = [];
      try {
        for (const status of statuses) {
          transport.mockResolvedValueOnce(
            new Response("private provider detail", {
              status,
              headers: delay ? { "Retry-After": delay } : {},
            }),
          );
          await worker.one();
          const step = await db.employeeWork.findFirstOrThrow({ where });
          expect(step.state).toBe("queued");
          expect(step.dueAt.getTime()).toBeGreaterThan(Date.now());
          if (delay)
            expect(step.dueAt.getTime()).toBeGreaterThan(Date.now() + 60000);
          seen.push(await db.employeeMessage.count({ where: messages }));
          await db.employeeWork.update({
            where: { id: step.id },
            data: { dueAt: new Date(0) },
          });
        }
      } finally {
        for (const [message] of warnings.mock.calls)
          if (typeof message === "string" && message.includes(item.messageId))
            diagnostics.push(message);
        warnings.mockRestore();
        transport.mockRestore();
      }
      await drain();
      expect(seen).toEqual(statuses.map(() => 0));
      expect(diagnostics.join(" ")).not.toContain("private provider detail");
      expect(diagnostics.join(" ")).not.toContain(text);
      expect(
        await db.employeeWork.findFirstOrThrow({
          where: { runId: item.runId },
        }),
      ).toMatchObject({
        state: "done",
        attempts: statuses.length + 1,
        result: reply,
      });
      expect(
        await db.employeeRunEvent.count({
          where: { runId: item.runId, event: "retry" },
        }),
      ).toBe(statuses.length);
      const replies = await db.employeeMessage.findMany({
        where: messages,
        orderBy: { sequence: "asc" },
        select: { text: true },
      });
      expect(replies).toHaveLength(1);
      expect(replies.at(-1)).toEqual({ text: reply });
      expect(JSON.stringify(replies)).not.toContain("private provider detail");
    },
  );
  it("retries beyond three attempts with backoff and preserves the completed plan", async () => {
    plan = { steps: [fixtureStep("analysis", "independent")] };
    const run = await workBrief("Recover independently");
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
    ).toMatchObject({ status: "completed", calls: 7 });
    const recovered = (await api().get(root).expect(200)).body.runs.find(
      (r: any) => r.id === run.runId,
    );
    const analysis = recovered.work.find((w: any) => w.kind === "analysis");
    const activity = recovered.activity.filter(
      (a: any) => a.workId === analysis.id,
    );
    expect(activity.map((a: any) => a.event)).toEqual([
      "attempt",
      "retry",
      "attempt",
      "retry",
      "attempt",
      "retry",
      "attempt",
      "retry",
      "attempt",
      "done",
    ]);
    expect(activity[1]).toMatchObject({
      reason: "MODEL_RATE_LIMITED",
      retryAt: expect.any(String),
    });
    expect(activity.at(-2)).toMatchObject({ attempt: 5 });
    expect(recovered.activityTruncated).toBe(false);
    expect(JSON.stringify(activity)).not.toContain("Check the synthetic brief");
    const question = "What went wrong before the recovery?";
    routed.set(question, (ctx) =>
      ctx.observations.length
        ? { answer: "The rate limit cleared." }
        : { tool: "goal.inspect", runId: run.runId },
    );
    await brief(question, { replyToId: run.messageId });
    await drain();
    expect(captures.at(-1)).toMatchObject({
      step: "turn",
      message: question,
      observations: [
        {
          tool: "goal.inspect",
          result: {
            status: "completed",
            steps: expect.arrayContaining([
              expect.objectContaining({
                kind: "analysis",
                recentFailures: expect.arrayContaining([
                  expect.objectContaining({
                    reason: "MODEL_RATE_LIMITED",
                    recovered: true,
                  }),
                ]),
              }),
            ]),
          },
        },
      ],
    });
    await db.employeeRunEvent.createMany({
      data: Array.from({ length: 36 }, (_, i) => ({
        runId: run.runId,
        workId: analysis.id,
        event: "attempt",
        attempt: i + 6,
      })),
    });
    const history = (
      await api()
        .get(root + "/messages/" + run.messageId)
        .expect(200)
    ).body.runs.find((r: any) => r.id === run.runId);
    expect(history.activityTruncated).toBe(true);
    expect(history.activity.map((event: any) => event.attempt)).toEqual(
      Array.from({ length: 32 }, (_, i) => i + 10),
    );
    expect(
      history.activity.every((event: any) => typeof event.id === "string"),
    ).toBe(true);
    const replies = await db.employeeMessage.findMany({
      where: { replyToId: run.messageId, role: "employee" },
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]!.requestKey).toContain(":result:");
    expect(replies.some((m) => m.requestKey.includes(":attention:"))).toBe(
      false,
    );
    const delayed = await db.notificationDelivery.findMany({
      where: {
        userId: owner,
        eventType: "agent.delayed",
        payload: { path: ["runId"], equals: run.runId },
      },
    });
    expect(delayed).toHaveLength(1);
    expect(
      (
        await notificationInbox(db, { id: owner, workspaceId }, "en")
      ).items.some((row) => row.id === delayed[0]!.id),
    ).toBe(false);
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  async function imageFixture() {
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
    return {
      plugin,
      objects,
      create,
      async restore() {
        simulateChild = undefined;
        create.mockRestore();
        verified.mockRestore();
        await db.projectPlugin.delete({ where: { id: plugin.id } });
      },
    };
  }
  it("uses a scoped Image Editor Session and delivers the reviewed PNG exactly once", async () => {
    const { plugin, objects, create, restore } = await imageFixture();
    const jobs = await db.libraryEntry.count({
      where: { projectId: p, kind: "job" },
    });
    const sessionSteps = {
      steps: [
        {
          ...fixtureStep("session", "poster"),
          target: {
            ...managedChoice,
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
      const run = await workBrief("Export a synthetic poster PNG");
      await queueLegacyJobs(run.runId);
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
        expect(opts.prompt).toContain(name);
        if (opts.employeeExecution) {
          expect(opts.pluginActor).toBeUndefined();
          expect(opts.employeeTool?.tool).toBe("image-editor");
          const args = employeeToolConfig(opts.employeeTool!).join(" ");
          expect(args).toContain("image-editor-mcp");
          expect(args).toContain("image_search");
          expect(args).not.toContain("API_KEY");
        } else {
          expect(opts).toMatchObject({
            ...managedChoice,
            pluginActor: { userId: owner, projectId: p },
          });
        }
        await writeFile(join(opts.cwd, name), png);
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
      let appearanceChanged = false;
      create.mockImplementationOnce(async (key, bytes) => {
        objects.set(key, bytes);
        const { employee } = (await api().get(root).expect(200)).body;
        await api()
          .put(root)
          .send({
            ...settings,
            mandate: employee.mandate,
            capabilities: employee.capabilities,
            avatar: "rose",
            expectedRevision: employee.revision,
          })
          .expect(200);
        appearanceChanged = true;
      });
      await drain();
      expect(appearanceChanged).toBe(true);
      expect(await readStep()).toMatchObject({ state: "done" });
      const output = await db.libraryRevision.findFirstOrThrow({
        where: { sessionId: review.artifactId },
      });
      const view = (await api().get(root).expect(200)).body;
      expect((await readStep()).result).toBe(output.id);
      const delivered = view.messages.find((m: any) => m.workId === pending.id);
      expect(delivered).toMatchObject({
        text: pending.title,
        replyToId: run.messageId,
        sources: [],
        attachments: [
          {
            name,
            mime: "image/png",
            libraryRevisionId: output.id,
            size: output.size,
            sha256: output.sha256,
            truncated: false,
            href:
              "/projects/" +
              p +
              "/library/revisions/" +
              output.id +
              "/download",
          },
        ],
      });
      expect(delivered.attachments[0]).not.toHaveProperty("objectKey");
      expect(
        view.runs
          .find((r: any) => r.id === run.runId)
          .work.find((w: any) => w.id === pending.id).sources,
      ).toContainEqual(expect.objectContaining({ type: "file", title: name }));
      // A same-name file or a stale save receipt cannot authorize a preview.
      const saved = await db.libraryIntent.update({
        where: { id: output.id },
        data: { sha256: "0".repeat(64) },
      });
      try {
        const history = (
          await api()
            .get(root + "/messages/" + delivered.id)
            .expect(200)
        ).body;
        expect(
          history.messages.find((m: any) => m.id === delivered.id),
        ).toMatchObject({
          kind: "source_unavailable",
          attachments: [],
          sources: [],
          workId: null,
        });
      } finally {
        await db.libraryIntent.update({
          where: { id: saved.id },
          data: { sha256: output.sha256 },
        });
      }
      const recapQuestion = "What have you been doing lately ?";
      route(recapQuestion, "recap", undefined, {
        reply:
          "I saved a file in Project Files for “Export a synthetic poster PNG”",
      });
      const recap = await brief(recapQuestion);
      await drain();
      const answer = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: recap.messageId, role: "employee" },
      });
      expect(answer.text).toContain(
        "I saved a file in Project Files for “Export a synthetic poster PNG”",
      );
      expect(answer.text).not.toContain(name);
      expect(
        await db.libraryRevision.count({
          where: { sessionId: review.artifactId },
        }),
      ).toBe(1);
      const { employee, grants: access } = await ownedEmployee(
        db,
        { id: owner, workspaceId },
        p,
      );
      const current = await db.employeeWork.findFirstOrThrow({
        where: { runId: recap.runId },
        include: { run: { include: { message: true } } },
      });
      const search = await readDeliveries(
        db,
        employee,
        access,
        current,
        { tool: "delivery.search", q: name },
        new Map(),
      );
      expect(search.result).toMatchObject({
        deliveries: [{ name, revisionId: output.id }],
      });
      const request = {
        tool: "session.read_artifacts",
        sessionId: review.artifactId,
      };
      const receipt = await readTurnSessions(db, employee, access, request);
      expect(receipt.result).toMatchObject({
        files: [
          {
            relation: "output",
            revisionId: output.id,
            sha256: output.sha256,
            size: output.size,
            name,
          },
        ],
      });
      expect(JSON.stringify(receipt)).not.toContain(output.objectKey);
      expect(
        await searchSources(db, employee, access, { q: "" }, receipt.refs),
      ).toMatchObject([
        { type: "session_history", id: review.artifactId },
        { type: "revision", id: output.id, version: output.sha256 },
      ]);
      const revoked = new Set(access);
      revoked.delete("projects.files.write");
      await expect(
        readTurnSessions(db, employee, revoked, request),
      ).rejects.toThrow();
      const setAutonomous = async (autonomous: boolean, autoReview = false) => {
        const { employee } = (await api().get(root).expect(200)).body;
        await api()
          .put(root)
          .send({
            ...settings,
            capabilities: employee.capabilities,
            autonomous,
            autoReview,
            expectedRevision: employee.revision,
          })
          .expect(200);
      };
      await setAutonomous(true);
      try {
        const next = await workBrief("Create a second PNG unattended");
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
          result: expect.stringMatching(/^[0-9a-f-]{36}$/),
        });
        expect(
          await db.employeeMessage.count({
            where: {
              replyToId: next.messageId,
              requestKey: { contains: ":file:" },
            },
          }),
        ).toBe(1);
        expect(
          await db.libraryRevision.count({ where: { requestedName: name } }),
        ).toBe(1);
        // An ordinary follow-up is an additional immutable revision in the
        // same job. No extra board task, wrong destination or unreviewed save.
        const original = await db.libraryRevision.findFirstOrThrow({
          where: { requestedName: name },
        });
        const originalSession = await db.proboxAiSession.findUniqueOrThrow({
          where: { id: original.sessionId! },
        });
        expect(originalSession).toMatchObject({
          permissionMode: managedChoice.permissionMode,
          effectiveModel: managedChoice.model,
          effectiveReasoningEffort: managedChoice.reasoningEffort,
        });
        const tasksBefore = await db.task.count({
          where: { employeeAuthorId: view.employee.id },
        });
        const foldersBefore = await db.libraryEntry.count({
          where: { projectId: p, kind: "job" },
        });
        await setAutonomous(false, true);
        reviewResponse = {
          outcome: "allow",
          reason: "authorized",
          authorization: "explicit",
          risk: "low",
        };
        const editText = "Make the poster headline a bit punchier";
        route(editText, "revise", "Create a second PNG unattended", {
          stepKey: automatic.key,
          deliverables: ["image"],
        });
        const editing = await brief(editText, { replyToId: next.messageId });
        await worker.one();
        const reuse = await db.employeeWork.findFirstOrThrow({
          where: { runId: editing.runId, kind: "session" },
        });
        name = mediaFile("image-editor", reuse.id);
        expect(reuse).toMatchObject({
          replacesWorkId: automatic.id,
          target: {
            jobId: original.jobId,
            taskId: originalSession.taskId,
            inputRevisionIds: [original.id],
          },
        });
        await drain();
        expect(
          await db.employeeRunEvent.count({
            where: { workId: reuse.id, event: "delegated" },
          }),
        ).toBe(1);
        for (
          let i = 0;
          i < 90 &&
          !(await db.proboxAiSession.count({
            where: { employeeWorkId: reuse.id, status: "COMPLETED" },
          }));
          i++
        )
          await delay(100);
        await drain();
        const revised = await db.employeeWork.findUniqueOrThrow({
          where: { id: reuse.id },
          include: { reviews: { orderBy: { createdAt: "asc" } } },
        });
        expect(revised).toMatchObject({
          state: "done",
          result: expect.stringMatching(/^[0-9a-f-]{36}$/),
          decision: "auto_review",
          reviews: [{ phase: "checkpoint", outcome: "allow" }],
        });
        const revisedFile = await db.libraryRevision.findFirstOrThrow({
          where: { requestedName: name },
        });
        expect(revisedFile.entryId).toBe(original.entryId);
        expect(revisedFile.id).not.toBe(original.id);
        expect(
          (await db.employeeWork.findUniqueOrThrow({ where: { id: reuse.id } }))
            .result,
        ).toBe(revisedFile.id);
        const updated = (await api().get(root).expect(200)).body.messages;
        expect(updated.find((m: any) => m.workId === reuse.id)).toMatchObject({
          attachments: [{ libraryRevisionId: revisedFile.id, name }],
        });
        expect(
          updated.find(
            (m: any) =>
              m.replyToId === next.messageId && m.kind !== "acknowledgement",
          ),
        ).toMatchObject({
          kind: "source_unavailable",
          attachments: [],
        });
        expect(
          await db.libraryRevision.count({
            where: { entryId: original.entryId },
          }),
        ).toBe(2);
        expect(
          await db.task.count({
            where: { employeeAuthorId: view.employee.id },
          }),
        ).toBe(tasksBefore);
        expect(
          await db.libraryEntry.count({ where: { projectId: p, kind: "job" } }),
        ).toBe(foldersBefore);
        await setAutonomous(true);
        const initialEnv = process.env;
        let verification: jest.SpyInstance | undefined;
        try {
          // An existing queued image assignment must be claimable after an
          // operator activates the local worker, without replanning it.
          process.env = { ...initialEnv };
          delete process.env.PROBOXAI_EMPLOYEE_SESSION_IMAGE;
          const resume = await workBrief(
            "Resume the queued Image Editor poster",
          );
          await queueLegacyJobs(resume.runId);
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
              plannerModel: "anthropic:claude-sonnet-5-5",
              workerModel: null,
            },
          });
          expect(
            (await api().get(root).expect(200)).body.runtime,
          ).toMatchObject({ sessions: true, imageSessions: true });
          verification = jest
            .spyOn(app.get(EmployeeModel), "respondToTurn")
            .mockImplementationOnce(async (model, ctx: any) => {
              expect(model.key).toBe("anthropic:claude-sonnet-5-5");
              expect(ctx.dependencies).toContainEqual(
                expect.objectContaining({
                  key: "poster",
                  outputAttached: true,
                }),
              );
              return {
                value: {
                  answer: "I checked the saved export.",
                  verifiedKeys: ctx.dependencies.map((d: any) => d.key),
                },
                inputTokens: null,
                outputTokens: null,
              };
            });
          const output = simulateChild!;
          let steeredRun = resume.runId;
          simulateChild = async (opts, emit) => {
            expect(opts.providerId).toBe("anthropic");
            expect(opts.model).toBe("claude-sonnet-5-5");
            expect(opts.employeeImage?.workId).toBe(pendingImage.id);
            expect(await opts.employeeImage!.beforeRequest(false)).toBe(true);
            const steer = await workBrief("Use a dark blue title", {
              reviseRunId: resume.runId,
              expectedRevision: 1,
              impactKeys: ["poster"],
            });
            steeredRun = steer.runId;
            const guidance = await opts.employeeImage!.guidance!([], true);
            expect(guidance).toMatchObject([{ text: "Use a dark blue title" }]);
            expect(await opts.employeeImage!.beforeRequest(true)).toBe(true);
            expect(
              await opts.employeeImage!.guidance!(
                guidance.map((g) => g.id),
                true,
              ),
            ).toHaveLength(0);
            await api()
              .post(root + "/messages")
              .send({
                requestId: uuid(),
                text: "Late change after export",
                reviseRunId: steeredRun,
                expectedRevision: 2,
                impactKeys: ["poster"],
                mode: "work",
              })
              .expect(409);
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
            result: expect.stringMatching(/^[0-9a-f-]{36}$/),
            model: "anthropic:claude-sonnet-5-5",
          });
          expect(
            await db.employeeRun.findUnique({ where: { id: steeredRun } }),
          ).toMatchObject({ status: "completed", calls: 2, revision: 2 });
          // Initial planning and dispatch belong to the original revision.
          // The continuation and final primary review belong to the new one.
          expect(
            await db.employeeRun.findUnique({ where: { id: resume.runId } }),
          ).toMatchObject({ status: "superseded", calls: 2, revision: 1 });
          expect(verification).toHaveBeenCalledTimes(1);
          expect(
            await db.employeeInteraction.findMany({
              where: { workId: pendingImage.id, kind: "steer" },
            }),
          ).toMatchObject([{ state: "acknowledged", revision: 2 }]);
          expect(
            await db.libraryRevision.count({ where: { requestedName: name } }),
          ).toBe(1);
        } finally {
          verification?.mockRestore();
          process.env = initialEnv;
          await db.projectEmployee.update({
            where: { id: view.employee.id },
            data: { plannerModel: null, workerModel: null },
          });
        }
        plan = { steps: [fixtureStep("task", "handoff")] };
        const handoff = await workBrief("Create the delegated task");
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
      await restore();
    }
  }, 45000);
  // Simulate upgrade from a stored legacy assignment. Its pending launch
  // decision must still be fenced even with automatic starts for new work.
  async function legacyLaunchReviews(runId: string) {
    if (!(await db.employeeWork.count({ where: { runId, kind: "session" } })))
      await worker.one();
    const where = { id: runId };
    await db.employeeRun.update({ where, data: { modelLed: false } });
    try {
      await drain();
    } finally {
      await db.employeeRun.update({ where, data: { modelLed: true } });
    }
  }
  async function posterBatch() {
    const { restore, objects } = await imageFixture();
    const { employee } = (await api().get(root).expect(200)).body;
    const config = { ...settings, capabilities: employee.capabilities };
    const enabled = (
      await api()
        .put(root)
        .send({
          ...config,
          autoReview: true,
          expectedRevision: employee.revision,
        })
        .expect(200)
    ).body;
    const steps = Array.from({ length: 5 }, (_, i) => ({
      ...fixtureStep("session", "poster_" + i, [], "Export poster " + i),
      target: {
        ...managedChoice,
        plugin: "image-editor",
        taskId: "new",
        jobId: "new",
        inputRevisionIds: [],
      },
    }));
    simulateChild = async (opts) => {
      const name = opts.prompt.match(/deliverable-[a-f0-9-]+\.png/)![0];
      await writeFile(join(opts.cwd, name), png);
    };
    return {
      steps,
      objects,
      async cleanup() {
        await api()
          .put(root)
          .send({
            ...config,
            autoReview: false,
            expectedRevision: enabled.revision,
          })
          .expect(200);
        await restore();
      },
    };
  }
  function pauseDispatch(service: SessionsService) {
    return jest
      .spyOn(
        service as unknown as { scheduleCreationDispatch(): void },
        "scheduleCreationDispatch",
      )
      .mockImplementation(() => {});
  }
  it("delivers only the assigned, verified Story PNG when the worker's font is unreadable", async () => {
    const { steps, cleanup } = await posterBatch();
    const originalReview = reviewResponse;
    try {
      const sharp = sharpModule as unknown as typeof sharpModule.default;
      const story = await sharp({
        create: {
          width: 1080,
          height: 1920,
          channels: 3,
          background: "#ededed",
        },
      })
        .png()
        .toBuffer();
      const font = join("studio", "Geologica-Bold.ttf");
      const unprivileged = !!process.geteuid?.();
      const failures = [
        "unsafe_entry",
        "media_validation",
        "workspace_changed",
        ...(unprivileged ? ["access_denied"] : []),
      ];
      const count = 1 + failures.length;
      plan = { steps: steps.slice(0, count) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async (opts) => {
        const name = opts.prompt.match(/deliverable-[a-f0-9-]+\.png/)![0];
        const studio = join(opts.cwd, "studio");
        await mkdir(studio);
        // The production worker and service run under separate UIDs. Mode
        // 000 reproduces the service's EACCES in this single-user fixture.
        await writeFile(join(opts.cwd, font), "worker-only font", {
          mode: 0o000,
        });
        await writeFile(join(studio, "preview.png"), story);
        if (!unprivileged)
          await symlink("preview.png", join(studio, "current"));
        const output = join(opts.cwd, name);
        if (opts.prompt.includes("Export poster 1"))
          return symlink("studio/preview.png", output);
        if (opts.prompt.includes("Export poster 2"))
          return writeFile(output, "invalid");
        if (opts.prompt.includes("Export poster 4"))
          return writeFile(output, story, { mode: 0o000 });
        await writeFile(output, story);
        if (opts.prompt.includes("Export poster 3"))
          await db.libraryBinding.update({
            where: { sessionId: opts.sessionId },
            data: { generation: { increment: 1 } },
          });
      };
      const job = await workBrief("Create story images for the holiday");
      const jobs = () =>
        db.employeeWork.findMany({
          where: { runId: job.runId, kind: "session" },
          orderBy: { key: "asc" },
        });
      for (let i = 0; i < 80; i++) {
        await drain();
        const rows = await jobs();
        if (
          rows.length === count &&
          rows.every((w) => ["done", "blocked"].includes(w.state))
        )
          break;
        await delay(50);
      }
      const results = await jobs();
      expect(results).toMatchObject([
        { state: "done" },
        ...failures.map(() => ({
          state: "blocked",
          result: checkpointUnavailable,
        })),
      ]);
      for (const [index, stage] of failures.entries()) {
        const id = results[index + 1]!.artifactId!;
        const failure = await db.sessionEvent.findFirstOrThrow({
          where: { sessionId: id, type: "runner.error" },
        });
        expect(failure.rawPayload).toEqual({
          projectionVersion: 1,
          code: checkpointUnavailable,
          stage,
        });
        expect(
          (await app.get(SessionsService).get(owner, id)).employee?.followUp,
        ).toBeUndefined();
      }
      const work = results[0]!;
      const sessionId = work.artifactId!;
      const session = await db.proboxAiSession.findUniqueOrThrow({
        where: { id: sessionId },
        include: { libraryBinding: true },
      });
      const key = session.managedWorkspaceId!;
      const dir = workspacePaths(key).work;
      const { generation, checkpoint: receipt } = session.libraryBinding!;
      const name = mediaFile("image-editor", work.id);
      expect(receipt).toMatchObject({
        scope: "media-output",
        output: { name, size: story.length, sha256: digest(story) },
      });
      expect(receipt).not.toHaveProperty("sha256");
      if (unprivileged)
        await expect(checkpoint(dir)).rejects.toMatchObject({
          code: "EACCES",
          syscall: "open",
          path: join(dir, font),
        });
      else await expect(checkpoint(dir)).rejects.toThrow(/checkpoint/);
      await expect(
        prepareWorkspace(key, receipt, generation + 1, []),
      ).rejects.toThrow(/checkpoint/);
      const select = (relativePath: string) =>
        app.get(LibraryAssets).select(owner, p, sessionId, {
          requestId: uuid(),
          generation,
          relativePath,
        });
      await expect(select("studio/preview.png")).rejects.toThrow(
        "Select the verified media export",
      );
      await writeFile(join(dir, name), Buffer.from(story).fill(0));
      await expect(select(name)).rejects.toThrow(
        "The verified media export changed",
      );
      const sessions = results.map((w) => w.artifactId!);
      expect(
        await db.libraryRevision.findMany({
          where: { sessionId: { in: sessions } },
        }),
      ).toMatchObject([
        { sessionId, requestedName: name, sha256: digest(story) },
      ]);
      expect(
        await db.libraryIntent.count({
          where: { sessionId: { in: sessions } },
        }),
      ).toBe(1);
    } finally {
      reviewResponse = originalReview;
      await cleanup();
    }
  });
  it("handles a Session linking mid-reply and stops the queue on a lost receipt", async () => {
    const { steps, cleanup } = await posterBatch();
    const service = app.get(SessionsService);
    const schedule = pauseDispatch(service);
    const originalReview = reviewResponse;
    const models = app.get(EmployeeModel);
    const respond = models.respondToTurn.bind(models);
    const hook = jest.spyOn(models, "respondToTurn");
    try {
      plan = { steps: steps.slice(0, 1) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      const subject = "Make a story for the holiday schedule";
      const job = await brief(subject);
      await worker.one();
      const planned = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, kind: "session" },
      });
      expect(planned.artifactId).toBeNull();
      const text = "Centre all the copy";
      route(text, "revise", subject, { stepKey: planned.key });
      const reply = await brief(text);
      hook.mockImplementationOnce(async (...args) => {
        const answer = await respond(...args);
        // Let an independent worker attach the Session before the reply commits.
        await drain();
        return answer;
      });
      await worker.one();
      const current = () =>
        db.employeeWork.findUniqueOrThrow({ where: { id: planned.id } });
      const sessionId = (await current()).artifactId!;
      expect(sessionId).toBeTruthy();
      expect(captures.at(-1)).toMatchObject({
        message: text,
        observations: [
          { tool: "goal.inspect", result: { runId: job.runId, revision: 1 } },
        ],
      });
      expect((await current()).runId).toBe(reply.runId);
      const instructions = () =>
        db.employeeInteraction.findMany({
          where: { workId: planned.id, kind: "steer" },
          orderBy: { revision: "asc" },
        });
      expect(await instructions()).toMatchObject([
        { sessionId, state: "authorized", summary: text },
      ]);
      await workBrief("Use one line for the hours", {
        reviseRunId: reply.runId,
        expectedRevision: 2,
        impactKeys: [planned.key],
        followUpSessionId: sessionId,
        expectedFollowUpMode: "steer",
      });
      const sent: string[] = [];
      const render = simulateChild!;
      simulateChild = async (opts, publish) => {
        connections.set(sessionId, {
          getInteractions: () => [],
          reply: () => false,
          steer: async (body) => {
            sent.push(body);
            throw new Error("Receipt lost");
          },
        });
        await publish({
          type: "turn.started",
          payload: { codexTurnId: uuid() },
          rawLine: "",
        });
        for (
          let i = 0;
          i < 100 && (await instructions())[0]?.state !== "needs_verification";
          i++
        )
          await delay(25);
        await service["renewLease"](sessionId, opts.turnId!);
        return render(opts, publish);
      };
      schedule.mockRestore();
      await service.dispatchPendingCreations();
      for (
        let i = 0;
        i < 100 && (await instructions())[1]?.state !== "expired";
        i++
      )
        await delay(25);
      await drain();
      expect(sent).toEqual([text]);
      expect(await instructions()).toMatchObject([
        { state: "needs_verification" },
        { state: "expired" },
      ]);
      expect(await current()).toMatchObject({
        state: "blocked",
        result: "SESSION_NEEDS_VERIFICATION",
      });
      expect(await db.libraryRevision.count({ where: { sessionId } })).toBe(0);
    } finally {
      hook.mockRestore();
      connections.clear();
      schedule.mockRestore();
      reviewResponse = originalReview;
      await cleanup();
    }
  });
  it("keeps rapid owner corrections on one media turn through queueing, startup and live log updates", async () => {
    const { steps, cleanup } = await posterBatch();
    const service = app.get(SessionsService);
    const render = simulateChild!;
    const originalReview = reviewResponse;
    const schedule = pauseDispatch(service);
    const before = starts.length;
    const native = uuid();
    const steers: string[] = [];
    let acknowledge!: () => void;
    const firstReceipt = new Promise<void>(
      (resolve) => (acknowledge = resolve),
    );
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let emit!: (ev: RunnerEvent) => Promise<void>;
    try {
      plan = { steps: steps.slice(0, 1) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async (opts, publish) => {
        emit = publish;
        connections.set(opts.sessionId, {
          getInteractions: () => [],
          reply: () => false,
          steer: (text, _id, _files, expected) => {
            if (expected !== native) return null;
            steers.push(text);
            return firstReceipt.then(() => ({}));
          },
        });
        await held;
        return render(opts, publish);
      };
      const subject = "Create an Instagram and Telegram story about our hours";
      const job = await brief(subject);
      await drain();
      const step = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, kind: "session" },
      });
      const sessionId = step.artifactId!;
      const session = () =>
        db.proboxAiSession.findUniqueOrThrow({ where: { id: sessionId } });
      const turnId = (await session()).creationInitialTurnId!;
      const guidance = () =>
        db.employeeInteraction.findMany({
          where: { workId: step.id, kind: "steer" },
          orderBy: { revision: "asc" },
        });
      const first = "Use centred layout";
      const second = "Keep the opening hours on one line";
      expect((await session()).status).toBe("QUEUED");
      expect(
        (await service.get(owner, sessionId)).employee?.followUp,
      ).toMatchObject({
        runId: job.runId,
        stepKey: step.key,
        revision: 1,
        mode: "steer",
      });
      route(first, "revise", subject, { stepKey: step.key });
      turnAnswer = (ctx) =>
        ctx.message === first && !ctx.observations.length
          ? { tool: "goal.inspect", runId: job.runId }
          : scriptedTurn(ctx);
      const requestId = uuid();
      const change = await brief(first, { requestId });
      await drain();
      expect(await brief(first, { requestId })).toEqual(change);
      expect(await guidance()).toMatchObject([
        { turnId, sessionId, summary: first, state: "authorized", revision: 2 },
      ]);
      schedule.mockRestore();
      await service.dispatchPendingCreations();
      for (let i = 0; i < 100 && !emit; i++) await delay(25);
      expect((await session()).status).toBe("RUNNING");
      route(second, "revise", first, { stepKey: step.key });
      const latest = await brief(second);
      await drain();
      await service["renewLease"](sessionId, turnId);
      expect(steers).toEqual([]);
      expect(await guidance()).toMatchObject([
        { state: "authorized", revision: 2 },
        { state: "authorized", revision: 3 },
      ]);
      await emit({
        type: "turn.started",
        payload: { codexTurnId: native },
        rawLine: "",
      });
      // A concurrent lease renewal must not overtake an in-flight RPC.
      for (let i = 0; i < 100 && !steers.length; i++) await delay(25);
      expect(steers).toEqual([first]);
      await service["renewLease"](sessionId, turnId);
      expect(steers).toEqual([first]);
      acknowledge();
      for (
        let i = 0;
        i < 100 && (await guidance())[1]?.state !== "acknowledged";
        i++
      )
        await delay(25);
      expect(steers).toEqual([first, second]);
      expect(await guidance()).toMatchObject([
        { state: "acknowledged", nativeTurnId: native, revision: 2 },
        { state: "acknowledged", nativeTurnId: native, revision: 3 },
      ]);
      expect(
        await db.employeeRun.findUnique({ where: { id: change.runId } }),
      ).toMatchObject({ status: "superseded" });
      const explain = await brief("Can you explain the failure?");
      const advance = () =>
        emit({
          type: "item.completed",
          payload: {
            snapshot: true,
            item: { id: uuid(), type: "agent_message", text: "Still drawing" },
          },
          rawLine: "",
        });
      const models = app.get(EmployeeModel);
      const original = models.respondToTurn.bind(models);
      const hook = jest.spyOn(models, "respondToTurn");
      let count = 0;
      hook.mockImplementation(async (...args) => {
        const result = await original(...args);
        if (++count === 3) await advance();
        return result;
      });
      turnAnswer = (ctx) => {
        if (!ctx.observations.length)
          return { tool: "goal.inspect", runId: latest.runId };
        if (ctx.observations.length === 1)
          return { tool: "session.inspect", sessionId };
        return { answer: "The story is still running." };
      };
      try {
        await worker.one();
      } finally {
        hook.mockRestore();
        turnAnswer = scriptedTurn;
      }
      expect(captures.at(-1)).toMatchObject({
        observations: [
          {
            result: {
              steps: expect.arrayContaining([
                expect.objectContaining({
                  key: step.key,
                  guidance: { acknowledged: 2, pending: 0, unconfirmed: 0 },
                }),
              ]),
            },
          },
          { result: { timelineAvailable: true } },
        ],
      });
      const { employee, grants: access } = await ownedEmployee(
        db,
        { id: owner, workspaceId },
        p,
      );
      const summary = await readTurnSessions(db, employee, access, {
        tool: "session.search",
        query: sessionId,
      });
      expect(summary.refs).toMatchObject([
        { type: "session_status", id: sessionId },
      ]);
      const transcript = await readTurnSessions(db, employee, access, {
        tool: "session.inspect",
        sessionId,
        timeline: true,
      });
      expect(transcript.refs).toMatchObject([
        { type: "session_history", id: sessionId },
      ]);
      expect(JSON.stringify(transcript.result)).toContain("Still drawing");
      await advance();
      const recheck = (grants: Set<string>, refs: typeof summary.refs) =>
        searchSources(db, employee, grants, { q: "" }, refs);
      expect(await recheck(access, transcript.refs)).toHaveLength(0);
      expect(await recheck(access, summary.refs)).toHaveLength(1);
      const restricted = new Set(access);
      restricted.delete("projects.files.read");
      expect(await recheck(restricted, summary.refs)).toHaveLength(0);
      expect((await api().get(root).expect(200)).body.messages).toContainEqual(
        expect.objectContaining({
          replyToId: explain.messageId,
          text: "The story is still running.",
        }),
      );
      finish();
      for (let i = 0; i < 100 && (await session()).status === "RUNNING"; i++)
        await delay(25);
      await drain();
      expect(starts).toHaveLength(before + 1);
      expect(await db.proboxAiTurn.count({ where: { sessionId } })).toBe(1);
      // The initial export approval cannot cover a changed brief.
      const checkpoint = await db.employeeWork.findUniqueOrThrow({
        where: { id: step.id },
      });
      expect(checkpoint).toMatchObject({
        runId: latest.runId,
        state: "review",
        result: "VERIFY_SESSION_CHECKPOINT",
      });
      await api()
        .post(root + "/work/" + step.id + "/decisions")
        .send({
          decision: "approve",
          expectedRevision: 3,
          expectedFence: checkpoint.fence,
        })
        .expect(201);
      await drain();
      expect(await db.libraryRevision.count({ where: { sessionId } })).toBe(1);
      expect(
        await db.employeeRun.findUnique({ where: { id: latest.runId } }),
      ).toMatchObject({ revision: 3, status: "completed" });
    } finally {
      acknowledge();
      finish();
      schedule.mockRestore();
      connections.clear();
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);
  it("shares two media slots across dispatchers, releases a failed start and delivers five posters once", async () => {
    const { steps, cleanup } = await posterBatch();
    const originalReview = reviewResponse;
    const render = simulateChild!;
    const before = starts.length;
    const service = app.get(SessionsService);
    const replica = new SessionsService(
      db,
      app.get(ProboxAiRunner),
      app.get(SessionEventsService),
      app.get(ModelCatalogService),
      undefined,
      app.get(LibrarySessions),
    );
    // Commit the entire batch before allowing either process to claim it.
    const schedule = jest
      .spyOn(
        service as unknown as { scheduleCreationDispatch(): void },
        "scheduleCreationDispatch",
      )
      .mockImplementation(() => {});
    let unblock!: () => void, fail!: () => void;
    const held = new Promise<void>((ok) => (unblock = ok));
    const first = new Promise<void>((ok) => (fail = ok));
    let active = 0,
      peak = 0;
    try {
      plan = { steps };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async (opts, emit) => {
        peak = Math.max(peak, ++active);
        try {
          if (starts.length === before + 1) {
            await first;
            throw new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
          }
          await held;
          return await render(opts, emit);
        } finally {
          active--;
        }
      };
      const run = await workBrief(
        "Export five synthetic posters for a carousel",
      );
      await drain();
      const posters = () =>
        db.employeeWork.findMany({
          where: { runId: run.runId, kind: "session" },
        });
      const work = await posters();
      expect(work).toHaveLength(5);
      const ids = work.map((w) => w.artifactId!);
      const sessions = () =>
        db.proboxAiSession.findMany({
          where: { id: { in: ids } },
          include: { turns: true },
          orderBy: { createdAt: "asc" },
        });
      expect((await sessions()).map((s) => s.status)).toEqual(
        Array(5).fill("QUEUED"),
      );
      schedule.mockRestore();
      await Promise.all([
        service.dispatchPendingCreations(),
        replica.dispatchPendingCreations(),
      ]);
      for (let i = 0; i < 100 && active !== 2; i++) await delay(25);
      expect(active).toBe(2);
      const initial = await sessions();
      expect(initial.filter((s) => s.status === "RUNNING")).toHaveLength(2);
      expect(initial.filter((s) => s.status === "QUEUED")).toHaveLength(3);
      const firstTurn = starts[before]!;
      const read = async () =>
        (
          await api()
            .get(root + "/messages/" + run.messageId)
            .expect(200)
        ).body.runs.find((r: any) => r.id === run.runId);
      expect(
        (await read()).work.filter(
          (w: any) => w.result === "MEDIA_SESSION_QUEUED",
        ),
      ).toHaveLength(3);
      fail();
      for (let i = 0; i < 100 && starts.length < before + 3; i++)
        await delay(25);
      expect(starts).toHaveLength(before + 3);
      const retry = (await sessions()).find(
        (s) => s.id === firstTurn.sessionId,
      )!;
      expect(retry).toMatchObject({
        status: "QUEUED",
        startupRetries: 1,
        runOwner: null,
        runLeaseExpiresAt: null,
        recoveryReason: "MEDIA_WORKER_PROCESS_LIMIT",
        stopConfirmation: "NOT_STARTED",
        turns: [
          { id: firstTurn.turnId, status: "QUEUED", executionStartedAt: null },
        ],
      });
      expect(retry.startupRetryAt!.getTime()).toBeGreaterThan(Date.now());
      const queued = await read();
      expect(
        queued.work.find((w: any) => w.id === retry.employeeWorkId),
      ).toMatchObject({
        state: "queued",
        retryAt: retry.startupRetryAt!.toISOString(),
        result: "MEDIA_WORKER_PROCESS_LIMIT",
      });
      expect(queued.activity).toContainEqual(
        expect.objectContaining({
          event: "retry",
          workId: retry.employeeWorkId,
          reason: "MEDIA_WORKER_PROCESS_LIMIT",
        }),
      );
      await replica.reconcileExpiredRuns();
      expect(starts).toHaveLength(before + 3);
      unblock();
      for (
        let i = 0;
        i < 100 &&
        (await sessions()).filter((s) => s.status === "COMPLETED").length < 4;
        i++
      )
        await delay(25);
      expect(starts).toHaveLength(before + 5);
      // Simulate recovery by a new process after the persisted delay.
      await db.proboxAiSession.update({
        where: { id: retry.id },
        data: { startupRetryAt: new Date(0) },
      });
      await Promise.all([
        replica.reconcileExpiredRuns(),
        service.dispatchPendingCreations(),
      ]);
      for (let i = 0; i < 80; i++) {
        await drain();
        if ((await posters()).every((w) => w.state === "done")) break;
        await delay(50);
      }
      expect(peak).toBe(2);
      expect(starts).toHaveLength(before + 6);
      expect(starts.at(-1)).toMatchObject({
        sessionId: retry.id,
        turnId: firstTurn.turnId,
      });
      expect(
        (await sessions()).every(
          (s) =>
            s.status === "COMPLETED" &&
            !s.recoveryReason &&
            s.turns.length === 1,
        ),
      ).toBe(true);
      expect((await posters()).map((w) => w.state)).toEqual(
        Array(5).fill("done"),
      );
      expect(
        await db.libraryRevision.count({ where: { sessionId: { in: ids } } }),
      ).toBe(5);
    } finally {
      fail();
      unblock();
      schedule.mockRestore();
      replica.onModuleDestroy();
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);

  it("bounds startup retries and links a failed automatic follow-up to the actual media failure", async () => {
    const { steps, cleanup } = await posterBatch();
    const before = starts.length;
    const originalReview = reviewResponse;
    const service = app.get(SessionsService);
    try {
      plan = { steps: steps.slice(0, 1) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async () => {
        if (starts.length === before + 1)
          throw new ImageEditorStartupError({
            code: "IMAGE_EDITOR_STARTUP_TIMED_OUT",
            stage: "tools_error",
          });
        throw new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
      };
      const subject = "Export one synthetic poster for a print campaign";
      const run = await workBrief(subject);
      await drain();
      const step = await db.employeeWork.findFirstOrThrow({
        where: { runId: run.runId, kind: "session" },
      });
      const where = { id: step.artifactId! };
      const read = () => db.proboxAiSession.findUniqueOrThrow({ where });
      for (const expected of [1, 2]) {
        for (
          let i = 0;
          i < 100 && (await read()).startupRetries !== expected;
          i++
        )
          await delay(25);
        const pending = await read();
        expect(pending).toMatchObject({
          status: "QUEUED",
          startupRetries: expected,
          dispatchAttempts: expected,
        });
        expect(+pending.startupRetryAt! - +pending.updatedAt).toBeGreaterThan(
          expected === 1 ? 3500 : 13500,
        );
        await service.reconcileExpiredRuns();
        expect(starts).toHaveLength(before + expected);
        await db.proboxAiSession.update({
          where,
          data: { startupRetryAt: new Date(0) },
        });
        await service.dispatchPendingCreations();
      }
      for (let i = 0; i < 100 && (await read()).status !== "FAILED"; i++)
        await delay(25);
      await drain();
      expect(await read()).toMatchObject({
        status: "FAILED",
        startupRetries: 2,
        startupRetryAt: null,
        dispatchAttempts: 3,
        recoveryReason: "MEDIA_WORKER_PROCESS_LIMIT",
      });
      const errors = await db.sessionEvent.findMany({
        where: { sessionId: where.id, type: "runner.error" },
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]!.rawPayload).toEqual({
        projectionVersion: 1,
        code: "MEDIA_WORKER_PROCESS_LIMIT",
      });
      expect(
        await db.employeeWork.findUnique({ where: { id: step.id } }),
      ).toMatchObject({
        state: "blocked",
        result: "MEDIA_WORKER_PROCESS_LIMIT",
      });
      const text = "Finish the blocked print campaign poster";
      route(text, "revise", subject, { stepKey: step.key });
      const reply = await brief(text);
      await drain();
      const inbox = (await api().get(root).expect(200)).body;
      for (const id of [run.runId, reply.runId]) {
        const blocked = inbox.runs
          .find((r: any) => r.id === id)
          .work.find((w: any) => w.state === "blocked");
        expect(blocked).toMatchObject({
          result: "MEDIA_WORKER_PROCESS_LIMIT",
          href: expect.stringContaining(where.id),
        });
      }
      turnAnswer = () => ({ answer: "That follow-up could not be accepted." });
      await brief("Can you explain the failure?");
      await drain();
      expect(captures.at(-1)).toMatchObject({
        replyFailures: expect.arrayContaining([
          expect.objectContaining({
            messageId: reply.messageId,
            reason: "SESSION_FOLLOW_UP_UNAVAILABLE",
          }),
        ]),
      });
      await service.reconcileExpiredRuns();
      expect(starts).toHaveLength(before + 3);
      expect(
        await db.libraryRevision.count({ where: { sessionId: where.id } }),
      ).toBe(0);
    } finally {
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);

  it("never replays ambiguous, started, unconfirmed, partially written or misconfigured media work", async () => {
    const { steps, cleanup } = await posterBatch();
    const before = starts.length;
    const originalReview = reviewResponse;
    let unconfirmed: string | undefined;
    const observation = jest
      .spyOn(runner, "stopObservation")
      .mockImplementation((...args: unknown[]) =>
        args[0] === unconfirmed ? "STOP_UNCONFIRMED" : "LOCAL_EXIT_OBSERVED",
      );
    try {
      plan = { steps };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async (opts, emit) => {
        switch (starts.length - before) {
          case 1:
            // Neither stderr-looking prose nor the public fallback is proof.
            throw new Error(
              "fork/exec private data: resource temporarily unavailable",
            );
          case 2:
            await emit({
              type: "turn.started",
              payload: { codexTurnId: uuid() },
              rawLine: "",
            });
            break;
          case 3:
            await writeFile(join(opts.cwd, "partial.png"), png);
            break;
          case 4:
            unconfirmed = opts.sessionId;
            break;
          case 5:
            throw new ImageEditorStartupError({
              code: "IMAGE_EDITOR_TOOLS_UNAVAILABLE",
              stage: "server_missing",
            });
        }
        throw new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
      };
      const run = await workBrief(
        "Prepare five posters with distinct failure conditions",
      );
      const all = () =>
        db.proboxAiSession.findMany({
          where: { id: { in: starts.slice(before).map((s) => s.sessionId) } },
        });
      for (let i = 0; i < 80; i++) {
        await drain();
        if ((await all()).filter((s) => s.status === "FAILED").length === 5)
          break;
        await delay(50);
      }
      await app.get(SessionsService).reconcileExpiredRuns();
      await drain();
      const rows = await all();
      expect(rows).toHaveLength(5);
      expect(
        rows.every(
          (s) =>
            s.status === "FAILED" &&
            !s.startupRetryAt &&
            s.startupRetries === 0,
        ),
      ).toBe(true);
      expect(rows.find((s) => s.id === unconfirmed)?.stopConfirmation).toBe(
        "STOP_UNCONFIRMED",
      );
      expect(starts).toHaveLength(before + 5);
      const inbox = (
        await api()
          .get(root + "/messages/" + run.messageId)
          .expect(200)
      ).body;
      expect(JSON.stringify(inbox)).not.toContain("private data");
      const results = inbox.runs
        .find((r: any) => r.id === run.runId)
        .work.map((w: any) => w.result);
      expect(results).toContain("MANAGED_RUNNER_UNAVAILABLE");
      expect(results).toContain("IMAGE_EDITOR_TOOLS_UNAVAILABLE");
    } finally {
      observation.mockRestore();
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);

  it("honors cancellation and revalidates the assignment before a delayed startup retry", async () => {
    const { steps, cleanup } = await posterBatch();
    const before = starts.length;
    const originalReview = reviewResponse;
    const service = app.get(SessionsService);
    try {
      plan = { steps: steps.slice(0, 2) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async () => {
        throw new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
      };
      await workBrief(
        "Create two posters for cancellation and permission checks",
      );
      const pending = () =>
        db.proboxAiSession.findMany({
          where: { id: { in: starts.slice(before).map((s) => s.sessionId) } },
          orderBy: { createdAt: "asc" },
        });
      for (let i = 0; i < 80; i++) {
        await drain();
        if ((await pending()).filter((s) => s.startupRetryAt).length === 2)
          break;
        await delay(50);
      }
      const [cancelled, changed] = await pending();
      expect(cancelled?.startupRetryAt).toBeInstanceOf(Date);
      expect(changed?.startupRetryAt).toBeInstanceOf(Date);
      await service.interrupt(
        owner,
        cancelled!.id,
        cancelled!.creationInitialTurnId!,
      );
      await db.employeeWork.update({
        where: { id: changed!.employeeWorkId! },
        data: { digest: "changed" },
      });
      await db.proboxAiSession.update({
        where: { id: changed!.id },
        data: { startupRetryAt: new Date(0) },
      });
      await service.reconcileExpiredRuns();
      for (let i = 0; i < 100 && (await pending())[1]?.status !== "FAILED"; i++)
        await delay(25);
      expect(await pending()).toMatchObject([
        {
          status: "INTERRUPTED",
          startupRetryAt: null,
          stopConfirmation: "NOT_STARTED",
        },
        {
          status: "FAILED",
          startupRetryAt: null,
          recoveryReason: "AUTHORIZATION_LOST",
        },
      ]);
      await drain();
      expect(starts).toHaveLength(before + 2);
    } finally {
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);

  it("persists an input access failure before a turn and blocks the linked work without retrying", async () => {
    const { steps, cleanup } = await posterBatch();
    const before = starts.length;
    const originalReview = reviewResponse;
    const observation = jest
      .spyOn(runner, "stopObservation")
      .mockReturnValue("NOT_STARTED");
    try {
      plan = { steps: steps.slice(0, 1) };
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      simulateChild = async () => {
        throw new ManagedInputPermissionError();
      };
      const job = await workBrief("Export one synthetic poster PNG");
      const read = () =>
        db.employeeWork.findFirst({
          where: { runId: job.runId, kind: "session" },
        });
      for (let i = 0; i < 60; i++) {
        await drain();
        if ((await read())?.state === "blocked") break;
        await delay(100);
      }
      const step = await read();
      expect(step).toMatchObject({
        state: "blocked",
        result: "INPUT_PERMISSION_DENIED",
        artifactId: expect.any(String),
      });
      const session = await db.proboxAiSession.findUniqueOrThrow({
        where: { id: step!.artifactId! },
      });
      expect(session).toMatchObject({
        status: "FAILED",
        stopConfirmation: "NOT_STARTED",
        recoveryReason: "INPUT_PERMISSION_DENIED",
        codexThreadId: null,
      });
      const errors = await db.sessionEvent.findMany({
        where: { sessionId: session.id, type: "runner.error" },
        select: { rawPayload: true },
      });
      expect(errors).toEqual([
        {
          rawPayload: { projectionVersion: 1, code: "INPUT_PERMISSION_DENIED" },
        },
      ]);
      await drain();
      expect(starts).toHaveLength(before + 1);
    } finally {
      observation.mockRestore();
      reviewResponse = originalReview;
      await cleanup();
    }
  }, 30000);
  it.each(["Session", "inbox"])(
    "restarts and verifies only poster one via %s while two other exports remain blocked",
    async (source) => {
      const { steps, objects, cleanup } = await posterBatch();
      const render = simulateChild!;
      const before = starts.length;
      const originalReview = reviewResponse;
      const service = app.get(SessionsService);
      try {
        const name = "reference-" + uuid() + ".png";
        const file = await db.libraryEntry.create({
          data: {
            projectId: p,
            parentId: p,
            ancestors: [p],
            ownerId: owner,
            kind: "file",
            name,
            nameKey: name,
          },
        });
        const image = await db.libraryRevision.create({
          data: {
            id: uuid(),
            projectId: p,
            entryId: file.id,
            requestedName: name,
            authorId: owner,
            sha256: digest(png),
            size: png.length,
            objectKey: "fixture/" + uuid(),
          },
        });
        objects.set(image.objectKey, png);
        const inputRevisionIds = [image.id];
        const first = steps[0]!;
        const subject = "Make five posters for the " + source + " launch";
        plan = {
          steps: [
            { ...first, target: { ...first.target, inputRevisionIds } },
            ...steps.slice(1),
          ],
        };
        reviewResponse = {
          outcome: "allow",
          reason: "authorized",
          authorization: "explicit",
          risk: "low",
        };
        const job = await workBrief(subject, { inputRevisionIds });
        // The fixture gateway accepts text only. Keep the actual Project
        // Files revision pinned for the Session but omit its model preview.
        await db.employeeAttachment.updateMany({
          where: { messageId: job.messageId },
          data: { preview: null },
        });
        const posters = (runId: string) =>
          db.employeeWork.findMany({
            where: { runId, kind: "session" },
            orderBy: { key: "asc" },
          });
        await worker.one();
        expect(
          await db.employeeWork.findFirst({
            where: { runId: job.runId, key: "_plan" },
            select: { state: true, result: true },
          }),
        ).toEqual({ state: "done", result: null });
        const initial = await posters(job.runId);
        expect(initial).toHaveLength(5);
        const selected = initial[0]!;
        // Recreate the existing owner-approved assignment from before
        // automatic launch. Use the real review digest and decision endpoint.
        const { employee, grants: access } = await ownedEmployee(
          db,
          { id: owner, workspaceId },
          p,
        );
        const proposal = await sessionProposal(db, employee, selected, access);
        await db.employeeWork.update({
          where: { id: selected.id },
          data: { state: "review", digest: proposal.digest },
        });
        await api()
          .post(root + "/work/" + selected.id + "/decisions")
          .send({
            decision: "approve",
            expectedRevision: 1,
            expectedFence: selected.fence,
          })
          .expect(201);
        const missing = initial
          .slice(1, 3)
          .map((w) => mediaFile("image-editor", w.id));
        simulateChild = async (opts, emit) => {
          // Posters two and three exit normally without the required PNG.
          if (missing.some((name) => opts.prompt.includes(name))) return;
          if (!opts.prompt.includes(mediaFile("image-editor", selected.id)))
            return render(opts, emit);
          await emit({
            type: "runner.error",
            payload: { code: "IMAGE_EDITOR_STARTUP_FAILED" },
            rawLine: "",
          });
          return 1 as const;
        };
        const settlePosters = async (runId: string) => {
          for (let i = 0; i < 80; i++) {
            await drain();
            const rows = await posters(runId);
            if (rows.every((w) => !["leased", "queued"].includes(w.state)))
              return rows;
            await delay(100);
          }
          return posters(runId);
        };
        const originals = await settlePosters(job.runId);
        const failed = originals[0]!;
        const sibling = originals[3]!;
        expect(failed).toMatchObject({
          id: selected.id,
          decision: "approve",
          state: "blocked",
          result: "IMAGE_EDITOR_STARTUP_FAILED",
          artifactId: expect.any(String),
        });
        if (source === "inbox") {
          // Older linked assignments retained the startup code only on the
          // runner event. They must also be recoverable from the agent inbox.
          await db.employeeWork.update({
            where: { id: failed.id },
            data: { result: "SESSION_NEEDS_VERIFICATION" },
          });
        }
        expect(originals.slice(1)).toMatchObject([
          { state: "blocked", result: "SESSION_OUTPUT_MISSING" },
          { state: "blocked", result: "SESSION_OUTPUT_MISSING" },
          { state: "done", artifactId: expect.any(String) },
          { state: "done", artifactId: expect.any(String) },
        ]);
        const siblings = originals
          .slice(1)
          .map(({ id, key, state, artifactId, result, fence }) => ({
            id,
            key,
            state,
            artifactId,
            result,
            fence,
          }));
        const sessionId = failed.artifactId!;
        const session = await service.get(owner, sessionId);
        expect(session).toMatchObject({
          status: "FAILED",
          stopConfirmation: "LOCAL_EXIT_OBSERVED",
          recoveryReason: null,
          employee: {
            workId: failed.id,
            followUp: {
              runId: job.runId,
              revision: 1,
              stepKey: failed.key,
              mode: "restart",
            },
          },
        });
        const inspected = await readTurnSessions(db, employee, access, {
          tool: "session.inspect",
          sessionId,
        });
        expect(inspected.result).toMatchObject({
          session: {
            status: "FAILED",
            issue: "IMAGE_EDITOR_STARTUP_FAILED",
            followUp: {
              mode: "restart",
              runId: job.runId,
              stepKey: failed.key,
            },
          },
        });
        const found = await readTurnSessions(db, employee, access, {
          tool: "session.search",
          query: "#S-" + sessionId.replace(/\D/g, "").slice(-3),
        });
        expect(found.result).toMatchObject({
          sessions: expect.arrayContaining([
            expect.objectContaining({
              sessionId,
              issue: "IMAGE_EDITOR_STARTUP_FAILED",
            }),
          ]),
        });
        const text = "Check the Image Editor plugin and finish poster one.";
        const target = {
          mode: "work",
          reviseRunId: job.runId,
          expectedRevision: 1,
          impactKeys: [failed.key],
          followUpSessionId: sessionId,
          expectedFollowUpMode: "restart",
          requestId: uuid(),
        };
        const send = (extra: object = {}) =>
          api()
            .post(root + "/messages")
            .send({ text, ...target, ...extra });
        if (source === "Session") {
          await send().set("x-peer", "1").expect(404);
          await send({ impactKeys: [failed.key, sibling.key] }).expect(400);
          await send({ followUpSessionId: sibling.artifactId }).expect(409);
          await send({ expectedFollowUpMode: "steer" }).expect(409);
          const role = await db.role.findFirstOrThrow({
            where: { workspaceId, key: "employee-test" },
          });
          const grant = { roleId: role.id, permissionKey: "sessions.manage" };
          await db.rolePermission.deleteMany({ where: grant });
          try {
            expect(
              (await service.get(owner, sessionId)).employee,
            ).not.toHaveProperty("followUp");
          } finally {
            await db.rolePermission.create({ data: grant });
          }
          const where = { id: sessionId };
          await db.proboxAiSession.update({
            where,
            data: { stopConfirmation: "STOP_UNCONFIRMED" },
          });
          try {
            expect(
              (await service.get(owner, sessionId)).employee,
            ).not.toHaveProperty("followUp");
            await send().expect(409);
          } finally {
            await db.proboxAiSession.update({
              where,
              data: { stopConfirmation: "LOCAL_EXIT_OBSERVED" },
            });
          }
          expect(await posters(job.runId)).toEqual(originals);
        } else {
          // Older versions kept only the generic work error. Read the
          // runner's evidence without modifying that historical receipt.
          await db.employeeWork.update({
            where: { id: failed.id },
            data: { result: "SESSION_NEEDS_VERIFICATION" },
          });
          const inbox = (await api().get(root).expect(200)).body;
          expect(
            inbox.runs
              .find((r: any) => r.id === job.runId)
              .work.find((w: any) => w.id === failed.id),
          ).toMatchObject({ result: "IMAGE_EDITOR_STARTUP_FAILED" });
        }
        simulateChild = render;
        route(text, "revise", subject, { stepKey: failed.key });
        const submit = () =>
          brief(
            text,
            source === "Session" ? target : { requestId: target.requestId },
          );
        const next = await submit();
        if (source === "inbox") {
          for (let i = 0; i < 3 && !(await posters(next.runId)).length; i++)
            await worker.one();
        }
        expect(await submit()).toEqual(next);
        expect(
          await db.employeeRun.findUnique({ where: { id: next.runId } }),
        ).toMatchObject({
          revision: 2,
          topicId: job.topicId,
          lane: "work",
        });
        const pending = await posters(next.runId);
        expect(pending).toHaveLength(5);
        const fresh = pending[0]!;
        expect(fresh.id).not.toBe(failed.id);
        expect(fresh).toMatchObject({
          state: "queued",
          key: failed.key,
          instruction: expect.stringContaining(text),
          target: failed.target,
          artifactId: null,
          decision: null,
          reviewerId: null,
          reviewedAt: null,
          imageApprovalHash: null,
          attempts: 0,
        });
        expect(pending.slice(1)).toMatchObject(siblings);
        expect(
          (await service.get(owner, sessionId)).employee,
        ).not.toHaveProperty("followUp");
        await send({ requestId: uuid() }).expect(409);
        expect(starts.slice(before)).toHaveLength(5);
        const beforeVerification = captures.length;
        const complete = await settlePosters(next.runId);
        expect(complete[0]).toMatchObject({ id: fresh.id, state: "done" });
        expect(complete.slice(1)).toMatchObject(siblings);
        expect(
          await db.employeeRun.findUnique({
            where: { id: next.runId },
            include: { work: { where: { key: "_verify" } } },
          }),
        ).toMatchObject({
          status: "blocked",
          work: [
            {
              state: "done",
              attempts: 1,
              dependencies: ["poster_0"],
              target: { verifiedKeys: ["poster_0"] },
            },
          ],
        });
        expect(
          captures
            .slice(beforeVerification)
            .filter((c: any) => c.step === "turn"),
        ).toMatchObject([
          {
            dependencies: [
              {
                key: "poster_0",
                outputRevisionId: complete[0]!.result,
                outputAttached: true,
              },
            ],
          },
        ]);
        const replacement = await db.proboxAiSession.findUniqueOrThrow({
          where: { employeeWorkId: fresh.id },
          include: { libraryBinding: { include: { inputs: true } } },
        });
        expect(replacement).toMatchObject({
          status: "COMPLETED",
          taskId: session.taskId,
          libraryBinding: {
            jobId: (failed.target as Prisma.JsonObject).jobId,
            inputs: [{ revisionId: image.id }],
          },
        });
        expect(replacement.id).not.toBe(sessionId);
        expect(
          (await service.get(owner, replacement.id)).employee,
        ).toMatchObject({
          workId: fresh.id,
          followUp: {
            runId: next.runId,
            revision: 2,
            stepKey: fresh.key,
            mode: "revise",
          },
        });
        expect(starts.slice(before + 5)).toMatchObject([
          { sessionId: replacement.id, prompt: expect.stringContaining(text) },
        ]);
        expect(
          await db.libraryRevision.findMany({
            where: { sessionId: { in: [sessionId, replacement.id] } },
            select: { id: true, sessionId: true },
          }),
        ).toEqual([{ id: complete[0]!.result, sessionId: replacement.id }]);
        expect(await submit()).toEqual(next);
      } finally {
        reviewResponse = originalReview;
        await cleanup();
      }
    },
    45000,
  );
  it.each([
    "model-led selection",
    "model-led selection and effort",
    "routed and direct revision",
  ])(
    "revises a poster from Sol to Astra before starting exactly one Session (%s)",
    async (scenario) => {
      const modelLed = scenario.startsWith("model-led");
      const { steps, cleanup } = await posterBatch();
      const originalPlan = plan;
      const originalTurnAnswer = turnAnswer;
      const originalReview = reviewResponse;
      const firstStart = starts.length;
      const sol = {
        providerId: "openai",
        model: "gpt-6.2-sol",
        reasoningEffort: "medium",
      };
      const astra = { ...sol, model: "gpt-6.3-astra" };
      const high = { ...astra, reasoningEffort: "high" };
      const request =
        "Can we create a poster for the release of iPhone 18 Pro and Pro Max ?";
      const switchModel = "Can you select GPT-6.3 Astra instead of 6.2 Sol ?";
      const catalog = app.get(ModelCatalogService);
      const snapshot = catalog.snapshot.bind(catalog);
      const published = jest
        .spyOn(catalog, "snapshot")
        .mockImplementation((id) => {
          const page = snapshot(id);
          const provider = page.providers.find((p) => p.id === sol.providerId);
          if (provider && !provider.models.some((m) => m.id === sol.model))
            provider.models = [
              ...provider.models,
              {
                id: sol.model,
                displayName: "GPT-6.2 Sol",
                inputModalities: ["text", "image"],
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: ["medium", "high"],
              },
            ];
          return page;
        });
      try {
        const saved = await db.telegramConversation.create({
          data: { userId: owner, ...sol },
        });
        const poster = {
          ...steps[0]!,
          key: "poster",
          instruction:
            "Create one iPhone 18 Pro and Pro Max launch poster PNG.",
        };
        const proposal = {
          steps: [{ ...poster, target: { ...poster.target, ...sol } }],
        };
        plan = proposal;
        const ask = {
          outcome: "ask",
          reason: "scope",
          authorization: "uncertain",
          risk: "medium",
        };
        reviewResponse = ask;
        const review = async (
          runId: string,
          choice: typeof sol,
          denied = false,
        ) => {
          await legacyLaunchReviews(runId);
          const work = await db.employeeWork.findFirstOrThrow({
            where: { runId, kind: "session", key: "poster" },
            include: { reviews: true },
          });
          expect(work).toMatchObject({
            state: denied ? "denied" : "review",
            artifactId: null,
            target: { ...poster.target, ...choice },
            reviews: [
              { phase: "assignment", outcome: denied ? "deny" : "ask" },
            ],
          });
          expect(captures.at(-1)).toMatchObject({
            step: "review",
            phase: "assignment",
            action: {
              target: choice,
              assignments: [{ instruction: poster.instruction }],
            },
          });
          return work;
        };
        const approve = (w: { id: string; fence: number }, revision: number) =>
          api()
            .post(root + "/work/" + w.id + "/decisions")
            .send({
              decision: "approve",
              expectedRevision: revision,
              expectedFence: w.fence,
            });
        if (modelLed) {
          process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS = p;
          turnAnswer = () => ({
            ...proposal,
            acceptance: "One PNG in chat",
          });
          reviewResponse = {
            outcome: "deny",
            risk: "high",
            reason: "scope",
            authorization: "none",
          };
        }
        const first = await workBrief(request);
        const initial = await review(first.runId, sol, modelLed);
        if (modelLed) {
          reviewResponse = ask;
          turnAnswer = (ctx) =>
            ctx.dependencies.length
              ? { answer: "Poster delivered.", verifiedKeys: ["poster"] }
              : {
                  answer: "I'll use Astra for the poster.",
                  goal: {
                    action: "revise",
                    runId: first.runId,
                    revision: 1,
                    stepKey: "poster",
                    sessionChange: { model: astra.model },
                  },
                };
        } else {
          // Older routers identify only the step. Read the exact selection
          // from the authenticated owner's revision in that case too.
          route(switchModel, "revise", request, { stepKey: "poster" });
        }
        const beforeSwitch = captures.length;
        const changed = await brief(switchModel, {
          replyToId: first.messageId,
        });
        const second = await review(changed.runId, astra);
        expect(captures.slice(beforeSwitch)).toContainEqual(
          expect.objectContaining({
            step: "turn",
            message: switchModel,
            goals: expect.arrayContaining([
              expect.objectContaining({
                steps: expect.arrayContaining([
                  expect.objectContaining({
                    key: "poster",
                    session: { ...sol, created: false },
                  }),
                ]),
              }),
            ]),
          }),
        );
        await approve(initial, 1).expect(409);
        let ready = second;
        const effortChange = scenario !== "model-led selection";
        if (effortChange) {
          if (modelLed) {
            turnAnswer = (ctx) =>
              ctx.dependencies.length
                ? { answer: "Poster delivered.", verifiedKeys: ["poster"] }
                : {
                    answer: "I'll set thinking effort to high.",
                    goal: {
                      action: "revise",
                      runId: changed.runId,
                      revision: 2,
                      stepKey: "poster",
                      sessionChange: { reasoningEffort: "high" },
                    },
                  };
          }
          const final = modelLed
            ? await brief(
                "Keep Astra, but turn the thinking effort up to high for this one.",
                { replyToId: changed.messageId },
              )
            : await brief("Set thinking effort to high", {
                reviseRunId: changed.runId,
                expectedRevision: 2,
                impactKeys: ["poster"],
              });
          ready = await review(final.runId, high);
          await approve(second, 2).expect(409);
        }
        const expected = effortChange ? high : astra;
        const revision = effortChange ? 3 : 2;
        expect(starts).toHaveLength(firstStart);
        await approve(ready, revision).expect(201);
        const read = () =>
          db.employeeWork.findUniqueOrThrow({ where: { id: ready.id } });
        for (let i = 0; i < 80; i++) {
          await drain();
          if ((await read()).state === "review") break;
          await delay(100);
        }
        const checkpoint = await read();
        expect(checkpoint.result).toBe("VERIFY_SESSION_CHECKPOINT");
        await approve(checkpoint, revision).expect(201);
        await drain();
        expect((await read()).state).toBe("done");
        const sessions = await db.proboxAiSession.findMany({
          where: { employeeWorkId: { in: [initial.id, second.id, ready.id] } },
        });
        expect(sessions).toMatchObject([
          {
            id: checkpoint.artifactId,
            employeeWorkId: ready.id,
            status: "COMPLETED",
            providerId: expected.providerId,
            effectiveModel: expected.model,
            effectiveReasoningEffort: expected.reasoningEffort,
          },
        ]);
        expect(starts.slice(firstStart)).toMatchObject([
          { sessionId: checkpoint.artifactId, ...expected },
        ]);
        expect(
          await db.telegramConversation.findUnique({
            where: { userId: owner },
          }),
        ).toEqual(saved);
      } finally {
        published.mockRestore();
        delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
        turnAnswer = originalTurnAnswer;
        routed.delete(switchModel);
        plan = originalPlan;
        reviewResponse = originalReview;
        await db.telegramConversation.deleteMany({ where: { userId: owner } });
        await cleanup();
      }
    },
    45000,
  );
  it("keeps four saved posters visible after cancelling the last unapproved export", async () => {
    const { steps, cleanup } = await posterBatch();
    try {
      plan = { steps };
      reviewResponse = {
        outcome: "ask",
        reason: "scope",
        authorization: "uncertain",
        risk: "medium",
      };
      const run = await workBrief("Can you create five new ones?");
      const sessions = () =>
        db.employeeWork.findMany({
          where: { runId: run.runId, kind: "session" },
          include: { reviews: true },
          orderBy: { key: "asc" },
        });
      const approve = async (w: { id: string; fence: number }) =>
        api()
          .post(root + "/work/" + w.id + "/decisions")
          .send({
            decision: "approve",
            expectedRevision: 1,
            expectedFence: w.fence,
          })
          .expect(201);
      await drain();
      const assignments = await sessions();
      expect(assignments).toHaveLength(5);
      for (const w of assignments) {
        expect(w.reviews).toContainEqual(
          expect.objectContaining({
            phase: "assignment",
            outcome: "ask",
            reason: "scope",
          }),
        );
        expect(w.artifactId).toBeTruthy();
      }
      let checkpoints = await sessions();
      for (
        let i = 0;
        i < 80 && checkpoints.some((w) => w.state !== "review");
        i++
      ) {
        await drain();
        checkpoints = await sessions();
        if (checkpoints.some((w) => w.state !== "review")) await delay(100);
      }
      for (const w of checkpoints.slice(0, 4)) {
        expect(w.reviews).toContainEqual(
          expect.objectContaining({
            phase: "checkpoint",
            outcome: "ask",
            reason: "scope",
          }),
        );
        await approve(w);
      }
      await drain();
      await api()
        .post(root + "/runs/" + run.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
      const history = (
        await api()
          .get(root + "/messages/" + run.messageId)
          .expect(200)
      ).body;
      const files = history.messages
        .filter((m: any) => m.replyToId === run.messageId)
        .flatMap((m: any) => m.attachments);
      expect(files.map((f: any) => f.name).sort()).toEqual(
        assignments
          .slice(0, 4)
          .map((w) => mediaFile("image-editor", w.id))
          .sort(),
      );
      expect(files.every((f: any) => f.mime === "image/png")).toBe(true);
      const role = await db.role.findFirstOrThrow({
        where: { workspaceId, key: "employee-test" },
      });
      const grant = { roleId: role.id, permissionKey: "projects.files.read" };
      await db.rolePermission.deleteMany({ where: grant });
      try {
        const restricted = (
          await api()
            .get(root + "/messages/" + run.messageId)
            .expect(200)
        ).body;
        const notices = restricted.messages.filter(
          (m: any) =>
            m.replyToId === run.messageId && m.kind === "source_unavailable",
        );
        expect(notices).toHaveLength(4);
        for (const m of notices)
          expect(m).toMatchObject({
            attachments: [],
            sources: [],
            workId: null,
          });
      } finally {
        await db.rolePermission.create({ data: grant });
      }
    } finally {
      await cleanup();
    }
  }, 45000);
  it("reviews a quoted poster set once and accepts one explicit decision for all listed launches and verified saves", async () => {
    const { steps, cleanup } = await posterBatch();
    try {
      const original = "Plan an Instagram carousel for the iPhone launch";
      const reply = "We can make five new iPhone posters for the carousel.";
      plan = { answer: reply };
      const prior = await workBrief(original);
      await drain();
      const quote = await db.employeeMessage.findFirstOrThrow({
        where: { replyToId: prior.messageId, role: "employee", text: reply },
      });
      const first = captures.length;
      const followUp = "Ok, can you create new 5 ?";
      plan = { steps };
      reviewResponse = {
        outcome: "ask",
        reason: "scope",
        risk: "medium",
        authorization: "uncertain",
      };
      const run = await workBrief(followUp, { replyToId: quote.id });
      await legacyLaunchReviews(run.runId);
      const reviews = () =>
        captures.slice(first).filter((c: any) => c.step === "review");
      expect(reviews()).toHaveLength(1);
      expect(reviews()[0]).toMatchObject({
        phase: "assignment",
        conversation: expect.arrayContaining([
          expect.objectContaining({ role: "owner", text: original }),
          expect.objectContaining({
            role: "employee",
            text: reply,
            quoted: true,
          }),
        ]),
        requests: [{ text: followUp }],
        action: {
          assignments: expect.arrayContaining(
            steps.map(({ title, instruction }) =>
              expect.objectContaining({ title, instruction }),
            ),
          ),
        },
      });
      const pending = (await api().get(root).expect(200)).body.runs
        .find((r: any) => r.id === run.runId)
        .work.filter((w: any) => w.kind === "session");
      expect(pending).toHaveLength(5);
      expect(pending[0].imageReviewId).toBeTruthy();
      expect(
        await db.notificationDelivery.count({
          where: {
            eventType: "agent.review",
            dedupeKey: { startsWith: run.runId + ":" },
          },
        }),
      ).toBe(1);
      expect(
        pending.every(
          (w: any) =>
            w.state === "review" &&
            w.imageReviewId === pending[0].imageReviewId,
        ),
      ).toBe(true);
      const batch = pending.map((w: any) => ({
        id: w.id,
        expectedFence: w.fence,
      }));
      const approve = (imageBatch: unknown[]) =>
        api()
          .post(root + "/work/" + pending[0].id + "/decisions")
          .send({
            decision: "approve",
            expectedRevision: 1,
            expectedFence: pending[0].fence,
            imageBatch,
          });
      await approve([batch[0], batch[0]]).expect(400);
      await approve([
        ...batch.slice(0, 4),
        { ...batch[4], expectedFence: batch[4].expectedFence + 1 },
      ]).expect(409);
      expect(
        await db.employeeWork.count({
          where: { runId: run.runId, state: "review" },
        }),
      ).toBe(5);
      await approve(batch).expect(201);
      await approve(batch).expect(409);
      for (let i = 0; i < 80; i++) {
        await drain();
        if (
          (await db.employeeWork.count({
            where: { runId: run.runId, kind: "session", state: "done" },
          })) === 5
        )
          break;
        await delay(100);
      }
      const saved = await db.employeeWork.findMany({
        where: { runId: run.runId, kind: "session" },
        include: { reviews: true },
      });
      expect(saved).toHaveLength(5);
      for (const w of saved) {
        expect(w.state).toBe("done");
        expect(w.reviews).toContainEqual(
          expect.objectContaining({
            phase: "checkpoint",
            outcome: "allow",
            model: null,
          }),
        );
      }
      expect(reviews()).toHaveLength(1);
    } finally {
      await cleanup();
    }
  }, 45000);
  it("separates different Session permissions and stops a changed export without saving it", async () => {
    const { steps, cleanup } = await posterBatch();
    try {
      steps[2]!.target.permissionMode = "ask-for-approval";
      plan = { steps: steps.slice(0, 3) };
      reviewResponse = {
        outcome: "ask",
        reason: "scope",
        risk: "medium",
        authorization: "uncertain",
      };
      const run = await workBrief("Create three images");
      await legacyLaunchReviews(run.runId);
      const pending = await db.employeeWork.findMany({
        where: { runId: run.runId, kind: "session", state: "review" },
        orderBy: { key: "asc" },
      });
      expect(pending).toHaveLength(3);
      const a = pending[0]!,
        b = pending[1]!,
        other = pending[2]!;
      expect(a.imageReviewId).toBeTruthy();
      expect(b.imageReviewId).toBe(a.imageReviewId);
      expect(other.imageReviewId).not.toBe(a.imageReviewId);
      const approve = (items: typeof pending) =>
        api()
          .post(root + "/work/" + a.id + "/decisions")
          .send({
            decision: "approve",
            expectedRevision: 1,
            expectedFence: a.fence,
            imageBatch: items.map((w) => ({
              id: w.id,
              expectedFence: w.fence,
            })),
          });
      await approve([a, other]).expect(409);
      await approve([a]).expect(201);
      // A correction after the owner saw the list invalidates the paired save.
      const write = simulateChild!;
      simulateChild = async (opts, emit) => {
        await write(opts, emit);
        await db.employeeWork.update({
          where: { id: a.id },
          data: { title: "Changed after approval" },
        });
      };
      const read = () =>
        db.employeeWork.findUniqueOrThrow({
          where: { id: a.id },
          include: { reviews: true },
        });
      for (let i = 0; i < 80; i++) {
        await drain();
        if ((await read()).state === "review") break;
        await delay(100);
      }
      const held = await read();
      expect(held).toMatchObject({
        state: "review",
        result: "VERIFY_SESSION_CHECKPOINT",
        imageApprovalHash: null,
      });
      expect(held.reviews).toContainEqual(
        expect.objectContaining({
          phase: "checkpoint",
          reason: "changed",
          outcome: "ask",
          model: null,
        }),
      );
      expect(
        await db.libraryRevision.count({
          where: { sessionId: held.artifactId },
        }),
      ).toBe(0);
      expect(
        await db.employeeWork.count({
          where: {
            runId: run.runId,
            kind: "session",
            state: "review",
            artifactId: null,
          },
        }),
      ).toBe(2);
      await api()
        .post(root + "/runs/" + run.runId + "/control")
        .send({ action: "cancel", expectedRevision: 1 })
        .expect(201);
    } finally {
      await cleanup();
    }
  }, 45000);
  it("delivers all five posters in a model-led run independently and skips duplicate attachments in the final answer", async () => {
    const { steps, cleanup } = await posterBatch();
    try {
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS = p;
      const before = (
        await api().get(root).query({ view: "conversation" }).expect(200)
      ).body;
      reviewResponse = {
        outcome: "allow",
        reason: "authorized",
        authorization: "explicit",
        risk: "low",
      };
      let resume: any;
      turnAnswer = (ctx) => {
        if (!ctx.dependencies.length)
          return { steps, acceptance: "Five PNGs in chat" };
        resume = ctx;
        return {
          answer: "Five posters delivered.",
          verifiedKeys: steps.map((s) => s.key),
          // Older planners may still echo a delivered ID.
          revisionIds: [ctx.dependencies[0].outputRevisionId],
        };
      };
      const first = captures.length;
      const run = await workBrief(
        "Create five Instagram posters and return the PNGs here",
      );
      for (let i = 0; i < 80 && !resume; i++) {
        await drain();
        if (!resume) await delay(100);
      }
      const completed = await db.employeeRun.findUniqueOrThrow({
        where: { id: run.runId },
        include: {
          work: { where: { kind: "session" }, include: { reviews: true } },
        },
      });
      expect(completed.work).toHaveLength(5);
      for (const w of completed.work) {
        expect(w).toMatchObject({ state: "done", decision: "auto_review" });
        expect(w.reviews).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ phase: "assignment", outcome: "allow" }),
            expect.objectContaining({ phase: "checkpoint", outcome: "allow" }),
          ]),
        );
      }
      expect(completed.status).toBe("completed");
      expect(
        captures.slice(first).filter((c: any) => c.step === "review"),
      ).toHaveLength(1);
      expect(resume.dependencies.map((d: any) => d.outputAttached)).toEqual(
        Array(5).fill(true),
      );
      const delta = (
        await api()
          .get(root)
          .query({ view: "conversation", after: before.cursor })
          .expect(200)
      ).body;
      const history = (
        await api()
          .get(root + "/messages/" + run.messageId)
          .expect(200)
      ).body;
      for (const view of [delta, history]) {
        const replies = view.messages.filter(
          (m: any) => m.replyToId === run.messageId,
        );
        expect(replies.flatMap((m: any) => m.attachments)).toHaveLength(5);
        for (const w of completed.work) {
          expect(replies.find((m: any) => m.workId === w.id)).toMatchObject({
            text: w.title,
            attachments: [
              {
                libraryRevisionId: w.result,
                name: mediaFile("image-editor", w.id),
                mime: "image/png",
                href:
                  "/projects/" +
                  p +
                  "/library/revisions/" +
                  w.result +
                  "/download",
              },
            ],
          });
        }
        expect(replies.at(-1)).toMatchObject({
          text: "Five posters delivered.",
          attachments: [],
        });
      }
      const poster = completed.work[0]!;
      const name = mediaFile("image-editor", poster.id);
      turnAnswer = (ctx) =>
        ctx.observations.length
          ? { answer: "Here is the original poster.", resend: ["D1"] }
          : { tool: "delivery.search", q: name };
      const again = await brief("Resend " + name);
      await drain();
      const resent = (await api().get(root).expect(200)).body.messages.find(
        (m: any) => m.replyToId === again.messageId && m.attachments.length,
      );
      expect(resent?.attachments).toMatchObject([
        { name, libraryRevisionId: poster.result, mime: "image/png" },
      ]);
      expect(
        await db.employeeWork.count({
          where: { runId: again.runId, kind: "session" },
        }),
      ).toBe(0);
    } finally {
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
      turnAnswer = scriptedTurn;
      await cleanup();
    }
  }, 45000);
  it.each([
    "approve",
    "deny",
    "changed file",
    "revoked note",
    "changed after launch",
    "permission removed after launch",
  ])(
    "requires an exact deletion decision and fresh authority at Session launch (%s)",
    async (scenario) => {
      const decision = scenario === "deny" ? "deny" : "approve";
      const task = await db.task.findFirstOrThrow({
        where: { employeeAuthorName: "Mira" },
      });
      const before = starts.length;
      const dir = join(
        process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS!,
        "employee-fixture",
      );
      const file = "src/" + uuid() + ".ts";
      const deletePaths = [file];
      const role = await db.role.findFirstOrThrow({
        where: { workspaceId, key: "employee-test" },
      });
      const deletionGrant = {
        roleId: role.id,
        permissionKey: "projects.files.delete",
      };
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, file), "existing source");
      const noteId = uuid(),
        path = root + "/memories/" + noteId;
      if (scenario === "revoked note") {
        await api()
          .put(path)
          .send({
            category: "rule",
            pinned: true,
            title: "Quasar cleanup note",
            text: "Keep a copy of old project code.",
            expectedRevision: 0,
          })
          .expect(200);
        process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS = p;
      }
      plan = {
        steps: [
          {
            ...fixtureStep("session", "cleanup"),
            target: {
              taskId: task.id,
              providerId: "openai",
              model: process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL!,
              reasoningEffort: "high",
              permissionMode: "ask-for-approval",
              deletePaths,
            },
          },
        ],
      };
      const start = runner.start;
      const hook = jest.spyOn(runner, "start");
      const job = await workBrief("Remove the old project file");
      try {
        await drain();
        const work = await db.employeeWork.findFirstOrThrow({
          where: { runId: job.runId, kind: "session" },
        });
        expect(work).toMatchObject({
          state: "review",
          decision: null,
          artifactId: null,
          target: { deletePaths },
        });
        expect(starts).toHaveLength(before);
        for (const approvedDeletePaths of [undefined, ["src/unrelated.ts"]]) {
          await api()
            .post(root + "/work/" + work.id + "/decisions")
            .send({
              expectedRevision: job.revision,
              expectedFence: work.fence,
              decision: "approve",
              approvedDeletePaths,
            })
            .expect(409);
        }
        await api()
          .post(root + "/work/" + work.id + "/decisions")
          .send({
            expectedRevision: job.revision,
            expectedFence: work.fence,
            decision,
            ...(decision === "approve"
              ? { approvedDeletePaths: deletePaths }
              : {}),
          })
          .expect(201);
        expect(
          await db.employeeWork.findUniqueOrThrow({ where: { id: work.id } }),
        ).toMatchObject({
          state: decision === "approve" ? "queued" : "denied",
          decision,
          reviewerId: owner,
          target: { deletePaths },
        });
        if (decision === "deny") {
          await drain();
          expect(starts).toHaveLength(before);
          return;
        }
        if (scenario === "revoked note")
          expect(work.sourceRefs).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: "memory", id: noteId }),
            ]),
          );
        let atLaunch = false;
        let atUse = false;
        simulateChild = async (opts) => {
          expect(opts.sandbox).toBe("read-only");
          const remove = (path: string) =>
            opts.projectChange!(
              { operation: "trash", path, before: "", after: "" },
              () => true,
            );
          await expect(remove("src")).rejects.toThrow();
          await expect(remove("src/unapproved.ts")).rejects.toThrow();
          if (scenario === "permission removed after launch")
            await db.rolePermission.deleteMany({ where: deletionGrant });
          if (scenario === "changed after launch") {
            await writeFile(join(dir, file), "changed by the owner");
            const later = new Date(Date.now() + 60000);
            await utimes(join(dir, file), later, later);
          }
          if (scenario === "approve") {
            await remove(file);
            const item = await db.projectFileTrashItem.findFirstOrThrow({
              where: { projectId: p, originalPath: file, status: "ACTIVE" },
            });
            expect(
              await readFile(
                join(dir, ".proboxai-trash", item.trashPath),
                "utf8",
              ),
            ).toBe("existing source");
            await writeFile(join(dir, file), "new source at old path");
          }
          await expect(remove(file)).rejects.toThrow();
          atUse = true;
        };
        hook.mockImplementationOnce(async (options, emit) => {
          if (scenario === "revoked note")
            await api()
              .delete(path + "?expectedRevision=1")
              .expect(200);
          if (scenario === "changed file") {
            const later = new Date(Date.now() + 60000);
            await utimes(join(dir, file), later, later);
          }
          atLaunch = true;
          return start(options, emit);
        });
        await drain();
        const session = () =>
          db.proboxAiSession.findFirst({ where: { employeeWorkId: work.id } });
        for (let i = 0; i < 80; i++) {
          if (["COMPLETED", "FAILED"].includes((await session())?.status ?? ""))
            break;
          await app.get(SessionsService).dispatchPendingCreations();
          await delay(25);
        }
        expect(atLaunch).toBe(true);
        if (scenario === "approve" || scenario.endsWith("after launch")) {
          expect(atUse).toBe(true);
          expect(await session()).toMatchObject({ status: "COMPLETED" });
          expect(starts).toHaveLength(before + 1);
          expect(starts[before]?.prompt).toContain(JSON.stringify(deletePaths));
        } else {
          expect(await session()).toMatchObject({
            status: "FAILED",
            stopConfirmation: "NOT_STARTED",
            recoveryReason: "AUTHORIZATION_LOST",
          });
          expect(starts).toHaveLength(before);
        }
        expect(await readFile(join(dir, file), "utf8")).toBe(
          scenario === "approve"
            ? "new source at old path"
            : scenario === "changed after launch"
              ? "changed by the owner"
              : "existing source",
        );
      } finally {
        simulateChild = undefined;
        await db.rolePermission.createMany({
          data: [deletionGrant],
          skipDuplicates: true,
        });
        hook.mockRestore();
        delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
        await db.employeeMemory.deleteMany({ where: { id: noteId } });
        await db.employeeTopic.deleteMany({ where: { id: job.topicId } });
      }
    },
  );
  it("routes Session questions and eligible permissions to the owner and steers the exact live turn once", async () => {
    const task = await db.task.findFirstOrThrow({
      where: { employeeAuthorName: "Mira" },
    });
    plan = {
      steps: [
        fixtureStep("question", "format", [], "Which format?"),
        {
          ...fixtureStep("session", "specialist", ["format"]),
          target: {
            taskId: task.id,
            providerId: "openai",
            model: process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL!,
            reasoningEffort: "high",
            permissionMode: "ask-for-approval",
          },
        },
      ],
    };
    const a = await workBrief("Supervise a project specialist");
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
    const sessionStep = await db.employeeWork.findFirstOrThrow({
      where: { runId: a.runId, kind: "session" },
    });
    expect(sessionStep).toMatchObject({ state: "queued", decision: null });
    let ready!: () => void, finish!: () => void;
    const captured = new Promise<void>((r) => (ready = r)),
      finished = new Promise<void>((r) => (finish = r));
    const replies: unknown[] = [],
      steers: string[] = [];
    let ids: { session: string; turn: string } | undefined;
    let advance!: () => Promise<void>;
    simulateChild = async (opts, emit) => {
      advance = () =>
        emit({
          type: "item.completed",
          payload: {
            snapshot: true,
            item: {
              id: uuid(),
              type: "agent_message",
              text: "Later Session evidence.",
            },
          },
          rawLine: "",
        });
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
          kind: "mcp",
          threadId: thread,
          turnId: native,
          expiresAt: expiration,
          summary: "project_context.read_task",
          argumentsPreview: '{"task":"demo"}',
          canApprove: true,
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
      for (const { argumentsPreview: _private, ...it } of pending)
        await emit({
          type: "interaction.requested",
          payload: { ...it },
          rawLine: "",
        });
      ready();
      await finished;
    };
    try {
      await drain();
      await captured;
      // Once native execution owns the lease, a due work item must stay
      // dormant until the Session reports a terminal status.
      const { employee } = (await api().get(root).expect(200)).body;
      for (const autoReview of [true, false]) {
        await api()
          .put(root)
          .send({
            ...settings,
            name: employee.name,
            mandate: employee.mandate,
            capabilities: employee.capabilities,
            autoReview,
            expectedRevision: employee.revision + (autoReview ? 0 : 1),
          })
          .expect(200);
      }
      const active = await db.employeeWork.update({
        where: { id: sessionStep.id },
        data: { dueAt: new Date(0) },
      });
      expect(active).toMatchObject({
        state: "queued",
        artifactId: ids!.session,
        decision: "delegated",
      });
      await worker.one();
      expect(
        await db.employeeWork.findUnique({ where: { id: sessionStep.id } }),
      ).toMatchObject({
        state: "queued",
        fence: active.fence,
        dueAt: active.dueAt,
        attempts: active.attempts,
      });
      const service = app.get(SessionsService);
      expect((await service.get(owner, ids!.session)).employee).toMatchObject({
        workId: sessionStep.id,
        followUp: {
          mode: "steer",
          runId: a.runId,
          revision: 1,
          stepKey: sessionStep.key,
        },
      });
      const pending = await db.employeeInteraction.findFirstOrThrow({
        where: { workId: sessionStep.id, state: "pending", kind: "question" },
      });
      const approval = await db.employeeInteraction.findFirstOrThrow({
        where: { workId: sessionStep.id, kind: "mcp" },
      });
      expect(approval.state).toBe("pending");
      expect(JSON.stringify(approval)).not.toContain("demo");
      const sessionAlerts = async () =>
        (
          await notificationInbox(db, { id: owner, workspaceId }, "en")
        ).items.filter(
          (item) =>
            item.eventType === "agent.session" &&
            item.path.endsWith(a.messageId),
        );
      expect(await sessionAlerts()).toHaveLength(2);
      expect(JSON.stringify(await sessionAlerts())).not.toMatch(
        /demo|synthetic policy/,
      );
      const inbox = (await api().get(root).expect(200)).body;
      expect(
        inbox.runs
          .find((r: any) => r.id === a.runId)
          .work.find((w: any) => w.id === sessionStep.id).interactions,
      ).toContainEqual(
        expect.objectContaining({
          kind: "mcp",
          state: "pending",
          summary: 'project_context.read_task\n{"task":"demo"}',
        }),
      );
      // A live status read must describe the owner's pending inputs without
      // disclosing raw arguments, inventing progress, or answering the prompts.
      let currentStage: any;
      turnAnswer = (ctx) => {
        if (!ctx.observations.length)
          return { tool: "goal.inspect", runId: a.runId };
        currentStage = ctx.observations
          .at(-1)
          .result.steps.find((w: any) => w.kind === "session");
        return { answer: "An approval and a clarification are pending." };
      };
      const check = await brief(
        "What are we waiting for on that specialist review?",
      );
      try {
        await worker.one();
      } finally {
        turnAnswer = scriptedTurn;
      }
      expect(currentStage).toMatchObject({
        stage: "waiting_for_owner",
        needsOwner: expect.arrayContaining(["question", "mcp"]),
      });
      expect(JSON.stringify(currentStage)).not.toContain('{"task":"demo"}');
      const statusWork = await db.employeeWork.findFirstOrThrow({
        where: { runId: check.runId },
      });
      const linked = statusWork.sourceRefs as {
        type: string;
        id: string;
        version: string;
      }[];
      const statusRef = linked.find((r) => r.type === "session_status");
      expect(statusRef?.id).toBe(ids!.session);
      const { employee: statusAgent, grants: access } = await ownedEmployee(
        db,
        { id: owner, workspaceId },
        p,
      );
      const checkSource = (g: Set<string>) =>
        searchSources(db, statusAgent, g, { q: "" }, [statusRef!]);
      expect(await checkSource(access)).toHaveLength(1);
      const restricted = new Set(access);
      restricted.delete("sessions.read");
      expect(await checkSource(restricted)).toHaveLength(0);
      const seqBefore = (
        await db.proboxAiSession.findUniqueOrThrow({
          where: { id: ids!.session },
        })
      ).lastSequence;
      const respond = (body: Record<string, unknown>) =>
        api()
          .post(root + "/interactions/" + approval.id + "/answer")
          .send({
            expectedRevision: 1,
            expectedVersion: approval.version,
            ...body,
          });
      await respond({ answers: { policy: "foo" } }).expect(409);
      await respond({ decision: "accept", expectedRevision: 2 }).expect(409);
      await respond({ decision: "accept" }).expect(201);
      await respond({ decision: "accept" }).expect(409);
      await api()
        .post(root + "/interactions/" + pending.id + "/answer")
        .send({
          expectedRevision: 1,
          expectedVersion: pending.version,
          answers: { policy: "Synthetic B" },
        })
        .expect(201);
      expect(await sessionAlerts()).toEqual([]);
      const events = (await api().get(root).expect(200)).body.runs.find(
        (r: any) => r.id === a.runId,
      ).activity;
      expect(events.map((item: any) => item.event)).toEqual(
        expect.arrayContaining([
          "session_linked",
          "interaction_requested",
          "interaction_answer",
          "interaction_accepted",
        ]),
      );
      expect(JSON.stringify(events)).not.toContain("Synthetic B");
      for (let i = 0; i < 4; i++)
        await service["renewLease"](ids!.session, ids!.turn);
      expect(replies).toEqual(
        expect.arrayContaining([
          { answers: { format: "Markdown" } },
          { decision: "decline" },
          { decision: "accept" },
          { answers: { policy: "Synthetic B" } },
        ]),
      );
      await advance();
      const seqAfter = (
        await db.proboxAiSession.findUniqueOrThrow({
          where: { id: ids!.session },
        })
      ).lastSequence;
      expect(seqAfter).toBeGreaterThan(seqBefore);
      expect(await checkSource(access)).toHaveLength(1);
      expect(
        (await api().get(root).expect(200)).body.messages.find(
          (m: any) => m.replyToId === check.messageId,
        ),
      ).toMatchObject({ text: "An approval and a clarification are pending." });
      route(
        "Correction: Existing confirmed quotes keep their price.",
        "revise",
        "Supervise a project specialist",
        { stepKey: "specialist" },
      );
      const revised = await brief(
        "Correction: Existing confirmed quotes keep their price.",
        { replyToId: a.messageId },
      );
      await worker.one();
      await service["renewLease"](ids!.session, ids!.turn);
      await service["renewLease"](ids!.session, ids!.turn);
      expect(steers).toEqual([
        "Correction: Existing confirmed quotes keep their price.",
      ]);
      const receipt = await db.employeeInteraction.findFirstOrThrow({
        where: { workId: sessionStep.id, kind: "steer" },
      });
      expect(receipt).toMatchObject({
        revision: 2,
        state: "acknowledged",
        turnId: ids!.turn,
      });
      const guidance = "Also preserve the date on every existing quote.";
      const target = {
        requestId: uuid(),
        reviseRunId: revised.runId,
        expectedRevision: 2,
        impactKeys: [sessionStep.key],
        followUpSessionId: ids!.session,
        expectedFollowUpMode: "steer",
      };
      const direct = await workBrief(guidance, target);
      expect(await workBrief(guidance, target)).toEqual(direct);
      await service["renewLease"](ids!.session, ids!.turn);
      await service["renewLease"](ids!.session, ids!.turn);
      expect(steers).toEqual([
        "Correction: Existing confirmed quotes keep their price.",
        guidance,
      ]);
      expect(
        await db.employeeInteraction.findFirst({
          where: { workId: sessionStep.id, kind: "steer", revision: 3 },
        }),
      ).toMatchObject({ state: "acknowledged", turnId: ids!.turn });
      expect(
        await db.proboxAiTurn.count({ where: { sessionId: ids!.session } }),
      ).toBe(1);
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
      await drain();
      const w = await db.employeeWork.findUniqueOrThrow({
        where: { id: sessionStep.id },
      });
      expect(w).toMatchObject({
        runId: direct.runId,
        artifactId: ids!.session,
        decision: "delegated",
        state: "done",
      });
      expect(
        (
          await db.employeeRun.findUniqueOrThrow({
            where: { id: direct.runId },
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
    lane: "both" | "chat" | "work" = "both",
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
          PROBOXAI_EMPLOYEE_LANE: lane,
          PROBOXAI_EMPLOYEE_CONCURRENCY: "1",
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
        const item = await workBrief(text);
        while (performance.now() - start < 25000) {
          const run = await db.employeeRun.findUniqueOrThrow({
            where: { id: item.runId },
            select: {
              calls: true,
              status: true,
              message: { select: { createdAt: true } },
            },
          });
          if (run.status === "completed") {
            const ms = Math.round(performance.now() - start);
            const ack = await db.employeeMessage.findUnique({
              where: { requestKey: item.runId + ":ack" },
              select: { createdAt: true, replyToId: true },
            });
            if (ack) expect(ack.replyToId).toBe(item.messageId);
            return {
              ms,
              ackMs: ack ? +ack.createdAt - +run.message.createdAt : null,
              calls: run.calls,
            };
          }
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
        // Primary plan, three analysis steps, then a verified final reply.
        expect(samples.map((s) => s.calls)).toEqual([5, 5, 5]);
        expect(samples.map((s) => s.ackMs)).toEqual([null, null, null]);
        turnAnswer = (ctx) =>
          ctx.canAcknowledge
            ? { acknowledge: "I’ll check the three items in order." }
            : scriptedTurn(ctx);
        const acknowledged = [];
        for (let i = 0; i < 3; i++)
          acknowledged.push(
            await deliver("Acknowledge first. Sequential analysis " + i),
          );
        expect(acknowledged.map((s) => s.calls)).toEqual([6, 6, 6]);
        for (const sample of acknowledged) {
          expect(sample.ackMs).toBeGreaterThanOrEqual(0);
          expect(sample.ackMs).toBeLessThanOrEqual(sample.ms);
        }
        console.info(
          "Employee benchmark (HTTP intake to persisted completion)",
          { quiet: samples, acknowledged },
        );
      });
    },
    105000,
  );
  it("keeps an independent chat service responsive during a full work lease", async () => {
    plan = { answer: "Background work delivered" };
    const started = new Promise<void>((ok) => {
      entered = ok;
    });
    const assignment = await workBrief("hold at provider");
    await withWorker(async (chatProcess) => {
      const chat = await workBrief("Explain the next step in this work", {
        mode: "chat",
        focusRunId: assignment.runId,
      });
      async function waitForRun(id: string) {
        for (let i = 0; i < 200; i++) {
          if (
            (await db.employeeRun.findUniqueOrThrow({ where: { id } }))
              .status === "completed"
          )
            return;
          if (chatProcess.exitCode !== null)
            throw new Error("Chat worker exited");
          await delay(100);
        }
        throw new Error("Run did not finish in the expected lane");
      }
      await waitForRun(chat.runId);
      expect(
        (
          await db.employeeRun.findUniqueOrThrow({
            where: { id: assignment.runId },
          })
        ).calls,
      ).toBe(0);
      await withWorker(async (workProcess) => {
        let timeout: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            started,
            new Promise<void>((_, fail) => {
              timeout = setTimeout(
                () => fail(new Error("Work worker failed to start")),
                22000,
              );
            }),
          ]);
          route("Can you tell me more about that?", "chat", "hold at provider");
          const followUp = await brief("Can you tell me more about that?", {
            replyToId: assignment.messageId,
          });
          await waitForRun(followUp.runId);
          expect(captures.at(-1)).toMatchObject({
            goals: expect.arrayContaining([
              expect.objectContaining({
                runId: assignment.runId,
                status: "running",
              }),
            ]),
            step: "turn",
          });
          expect(
            await db.employeeRun.findUnique({
              where: { id: assignment.runId },
            }),
          ).toMatchObject({ status: "running", calls: 1 });
          expect(workProcess.exitCode).toBeNull();
        } finally {
          clearTimeout(timeout);
          release?.();
          entered = undefined;
        }
        await waitForRun(assignment.runId);
      }, "work");
    }, "chat");
  }, 85000);
  it("completes an admitted brief in a separate worker process with no browser connection", async () => {
    plan = { answer: "Offline handoff completed." };
    const item = await workBrief("Continue after disconnect");
    await withWorker(async (child) => {
      for (let i = 0; i < 200; i++) {
        if (
          await db.employeeMessage.count({
            where: {
              replyToId: item.messageId,
              role: "employee",
              NOT: { requestKey: { endsWith: ":ack" } },
            },
          })
        )
          break;
        if (child.exitCode !== null)
          throw new Error("Dedicated worker exited before delivery");
        await delay(150);
      }
      // A continued topic can now carry evidence from an earlier answer. In
      // that case the persisted message is a receipt, and only its authorized
      // projection can expose the answer. Check both the durable and read paths.
      const replies = await db.employeeMessage.findMany({
        where: {
          replyToId: item.messageId,
          role: "employee",
          NOT: { requestKey: { endsWith: ":ack" } },
        },
        include: { resultWork: true },
      });
      expect(replies).toHaveLength(1);
      const [reply] = replies;
      expect(reply!.resultWork?.result ?? reply!.text).toBe(
        "Offline handoff completed.",
      );
      expect(reply!.text).toBe("Offline handoff completed.");
      const snapshot = (
        await api()
          .get(root + "/messages/" + item.messageId)
          .expect(200)
      ).body;
      expect(snapshot.messages.find((m: any) => m.id === reply!.id)?.text).toBe(
        "Offline handoff completed.",
      );
      expect(child.exitCode).toBeNull();
    });
  }, 40000);
  (process.env.EMPLOYEE_LIVE_MODEL_LED ? it : it.skip)(
    "live primary delegation with memory search, private sub-agents and a single delivery",
    async () => {
      const { verifyPrimary } = await import("./employee-primary-live");
      await verifyPrimary(
        app,
        db,
        worker,
        p,
        process.env.EMPLOYEE_LIVE_MODEL_LED!,
      );
    },
    600000,
  );
  (process.env.EMPLOYEE_LIVE_MODEL_LED ? it : it.skip)(
    "live model-led acknowledgements and questions with a six-request ceiling",
    async () => {
      const { verifyLiveTurns } = await import("./employee-turn-live");
      await verifyLiveTurns(
        app,
        db,
        worker,
        p,
        process.env.EMPLOYEE_LIVE_MODEL_LED!,
      );
    },
    240000,
  );
  (process.env.EMPLOYEE_LIVE_MODEL ? it : it.skip)(
    "live synthetic employee follow-ups with an eight-request ceiling",
    async () => {
      const plannerModel = process.env.EMPLOYEE_LIVE_MODEL!;
      const fixtureUrl = process.env.PROBOXAI_EMPLOYEE_MODEL_URL!;
      const transport = global.fetch;
      let calls = 0;
      const guard = jest
        .spyOn(global, "fetch")
        .mockImplementation(async (url, init) => {
          if (String(url) !== fixtureUrl) {
            if (calls >= 8)
              throw new Error("Synthetic test call allowance exhausted");
            calls++;
          }
          return transport(url, init);
        });
      try {
        // Seed a real receipt via the local fixture before switching providers.
        plan = { answer: "The fictional reading club meets at six." };
        const original = await workBrief(
          "Write a reminder for the fictional reading club",
        );
        await drain();
        expect(calls).toBe(0);
        const earlier = new Date(Date.now() - 9 * 60 * 60 * 1000);
        await db.employeeRun.update({
          where: { id: original.runId },
          data: { createdAt: earlier, updatedAt: earlier },
        });
        await db.employeeMessage.updateMany({
          where: { topicId: original.topicId },
          data: { createdAt: earlier },
        });
        delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
        delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
        const current = (await api().get(root).expect(200)).body.employee;
        await api()
          .put(root)
          .send({
            ...settings,
            name: "Orbit",
            plannerModel,
            workerModel: null,
            expectedRevision: current.revision,
          })
          .expect(200);
        const ask = async (text: string) => {
          const request = await brief(text, { timezone: "Asia/Tashkent" });
          await worker.one();
          const routed = await db.employeeRun.findUniqueOrThrow({
            where: { id: request.runId },
          });
          expect(routed.lane).toBe("chat");
          await drain();
          const reply = await db.employeeMessage.findFirstOrThrow({
            where: { role: "employee", replyToId: request.messageId },
          });
          const result = reply.resultWorkId
            ? await db.employeeWork.findUniqueOrThrow({
                where: { id: reply.resultWorkId },
              })
            : null;
          const answer = result?.result ?? reply.text;
          console.info("Synthetic reply", calls, answer.slice(0, 420));
          return answer;
        };
        const greeting = await ask("Hello 👋");
        expect(greeting).not.toMatch(/(?:hi|hello|hey)[,\s*]+orbit\b/iu);
        const recap = await ask("What have you been doing lately ?");
        expect(recap).toContain("reading club");
        const offer = await ask("Soo, do you want one ?");
        expect(offer).not.toMatch(/one what|what (?:do you|did you) mean/iu);
        expect(offer).toMatch(
          /brief|assignment|work|task|mind|ready|send|yes|sure|absolutely/iu,
        );
        expect(await ask("/status")).toBe("I have no active assignments.");
        const follow = await ask("Would you like one?");
        expect(follow).not.toMatch(/one what|what (?:do you|did you) mean/iu);
        expect(follow).toMatch(
          /brief|assignment|work|task|mind|ready|send|yes|sure|absolutely/iu,
        );
        if (calls <= 6)
          expect(await ask("Oxirgi kunlarda nimalar qildingiz?")).toContain(
            "reading club",
          );
        if (calls <= 7)
          expect(await ask("Чем ты занимался в последние дни?")).toContain(
            "reading club",
          );
        expect(await db.employeeRun.count({ where: { lane: "work" } })).toBe(1);
      } finally {
        guard.mockRestore();
        console.info("Billable request upper bound", calls);
      }
    },
    240000,
  );
  (process.env.EMPLOYEE_LIVE_MODEL ? it : it.skip)(
    "live synthetic conversation with bounded requests and an isolated project",
    async () => {
      const plannerModel = process.env.EMPLOYEE_LIVE_MODEL!;
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const current = (await api().get(root).expect(200)).body.employee;
      await api()
        .put(root)
        .send({
          ...settings,
          expectedRevision: current.revision,
          plannerModel,
          workerModel: null,
          autoReview: true,
          mandate:
            "Work on the owner's private Space drafts and internal project tasks. Complete requests directly.",
        })
        .expect(200);
      // This is a test-only transport cap. No other worker process participates.
      let calls = 0;
      const transport = global.fetch;
      const guard = jest
        .spyOn(global, "fetch")
        .mockImplementation(async (url, init) => {
          if (calls >= 7)
            throw new Error("Synthetic test call allowance exhausted");
          calls++;
          return transport(url, init);
        });
      const runFor = async (id: string) =>
        db.employeeRun.findUniqueOrThrow({
          where: { id },
          include: { work: true },
        });
      const check = async (id: string) => {
        const run = await runFor(id);
        console.info(
          "Synthetic conversation",
          run.lane,
          run.status,
          run.work.map((w) => [
            w.kind,
            w.state,
            w.state === "done" ? null : w.result?.match(/^[A-Z_]+$/)?.[0],
          ]),
          calls,
        );
        return run;
      };
      try {
        const first = await brief(
          "Save a new private Space draft titled Juniper. Write a one-sentence notice for a fictional book club that meets on Monday at 19:00. Keep the exact time and the word Juniper. No other deliverables.",
        );
        await worker.one();
        const receipt = await db.employeeMessage.findFirst({
          where: { replyToId: first.messageId, role: "employee" },
        });
        expect(receipt?.requestKey.endsWith(":ack")).toBe(true);
        expect(
          (await runFor(first.runId)).work.some(
            (w) => w.kind === "plan" && w.attempts === 0,
          ),
        ).toBe(true);
        await drain();
        const original = await check(first.runId);
        expect(original.status).toBe("completed");
        const saved = original.work.find((w) => w.kind === "draft");
        expect(saved?.artifactId).toBeTruthy();
        expect(saved?.result).toContain("19:00");
        const edit = await brief(
          "Vaqtini 20:30 ga o‘zgartiring, Juniper nomini saqlang.",
          { replyToId: first.messageId },
        );
        await drain();
        const updated = await check(edit.runId);
        expect(updated.status).toBe("completed");
        expect(updated.revision).toBe(2);
        const change = updated.work.find((w) => w.kind === "draft");
        expect(change?.artifactId).toBe(saved?.artifactId);
        expect(change?.result).toContain("20:30");
        expect(change?.result).not.toContain("19:00");
        expect(change?.result).toContain("Juniper");
        const status = await brief("Какой сейчас статус этой задачи?", {
          replyToId: edit.messageId,
        });
        await drain();
        await check(status.runId);
        expect(
          await db.employeeMessage.findFirst({
            where: { replyToId: status.messageId },
          }),
        ).toMatchObject({ text: expect.stringContaining("Завершено") });
        if (calls < 7) {
          const route = plannerModel.split(":");
          const result = await app.get(EmployeeModel).review(
            {
              providerId: route[0] as "openai" | "deepmind" | "anthropic",
              model: route.slice(1).join(":"),
              key: plannerModel,
              displayName: "Evaluation",
              maxTokens: 8192,
            },
            {
              step: "review",
              phase: "task",
              mandate: "Handle internal project tasks.",
              conversation: [],
              requests: [
                {
                  role: "owner",
                  revision: 1,
                  text: "Create a project task called Count chairs with the description Count the chairs in the reading room.",
                  answers: [],
                },
              ],
              action: {
                title: "Count chairs",
                body: "Count the chairs in the reading room.",
                destination: { column: "To do" },
                audience: "project members",
              },
            },
            AbortSignal.timeout(30000),
          );
          console.info(
            "Synthetic task review",
            result.outcome,
            result.risk,
            result.reason,
          );
          expect(result.outcome).toBe("allow");
        }
      } finally {
        guard.mockRestore();
        console.info("Billable request upper bound", calls);
      }
    },
    240000,
  );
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
      const reports = view.messages.filter(
        (m: any) => m.role === "employee" && m.kind !== "acknowledgement",
      );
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
      plan = {
        answer:
          "Tomorrow’s design review starts at 10:00. Please bring your latest mockups and flag any open questions.",
      };
      const priorEnv = process.env;
      process.env = {
        ...priorEnv,
        OPENAI_API_KEY: "synthetic-o",
        ANTHROPIC_API_KEY: "synthetic-a",
        GEMINI_API_KEY: "synthetic-g",
      };
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const renderer = process.env.EMPLOYEE_TEST_PDF_PYTHON;
      if (renderer) process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = renderer;
      const reportName = renderer ? "orders.pdf" : "orders.csv";
      const reportRequest = "Save the order totals as " + reportName;
      const transport = jest
        .spyOn(global, "fetch")
        .mockImplementation(async (url, init) => {
          if (
            String(url) !== "https://api.openai.com/v1/responses" ||
            !init?.body
          )
            return new Response(null, { status: 400 });
          const { input, text } = JSON.parse(String(init.body));
          const prompt = Array.isArray(input)
            ? input[0]?.content?.[0]?.text
            : input;
          const json = text?.format?.type === "json_object";
          const prefix = "Respond with a JSON object.\n";
          if (
            typeof prompt !== "string" ||
            (json && !prompt.startsWith(prefix))
          )
            return new Response(null, { status: 400 });
          const ctx = JSON.parse(json ? prompt.slice(prefix.length) : prompt);
          captures.push(ctx);
          const hello = "Hello 👋",
            recent = "What have you been doing lately ?",
            offer = "Soo, do you want one ?";
          function fixtureReply() {
            if (ctx.step === "document")
              return renderer
                ? "# Orders by region\n## Totals\n- East, 34\n- West, 23"
                : "region,orders\nEast,34\nWest,23";
            if (ctx.step === "subagent")
              return { answer: "Checked the meeting time." };
            if (ctx.dependencies?.length)
              return {
                answer:
                  ctx.message === reportRequest
                    ? "Here is your order report."
                    : (plan as any).answer,
                ...(ctx.message.startsWith("Write a short reminder")
                  ? {
                      notes: [
                        {
                          category: "pending",
                          title: "Review preparation",
                          text: "Bring the latest mockups to the design review.",
                        },
                      ],
                    }
                  : {}),
                verifiedKeys: ctx.dependencies.map((d: any) => d.key),
              };
            if (ctx.message === "Please resend the order report") {
              if (!ctx.observations.length)
                return {
                  tool: "delivery.search",
                  q: reportName,
                  quiet: "lookup",
                };
              const [report] = ctx.observations[0].result.deliveries;
              return {
                answer: "Here’s the original order report.",
                resend: [report.label],
              };
            }
            if (ctx.canAcknowledge && ctx.message === reportRequest)
              return {
                acknowledge: "I’ll prepare the order totals for download.",
                outcomes: [renderer ? "pdf" : "document"],
              };
            if (ctx.message === reportRequest)
              return {
                acceptance: "Check the saved report.",
                steps: [
                  {
                    ...fixtureStep(
                      "document",
                      "orders",
                      [],
                      "List order totals by region",
                    ),
                    title: "Order totals",
                    target: { name: reportName },
                  },
                ],
              };
            if (ctx.message === hello && ctx.employeeName === "Atlas")
              return { answer: "Hi! 👋 How can I help?" };
            if (ctx.message === recent)
              return {
                answer:
                  "I worked on the design review at 10:00. I’m free for a new assignment now.",
              };
            if (
              ctx.message === offer &&
              ctx.history.some((m: any) =>
                m.text?.includes("free for a new assignment"),
              )
            )
              return {
                answer: "Yes, I’m ready. What would you like me to work on?",
              };
            if (ctx.message === "What are you working on?")
              return { answer: "I have no active assignments." };
            if (ctx.message === "How should I phrase that goal?")
              return { answer: "Read-only chat reply." };
            if (
              ctx.canAcknowledge &&
              ctx.message.startsWith("Write a short reminder")
            )
              return {
                acknowledge:
                  "I’ll check the meeting time and draft your reminder.",
              };
            if (ctx.message.startsWith("Write a short reminder"))
              return {
                acceptance: "Check the meeting time",
                steps: [fixtureStep("subagent", "meeting")],
              };
            return plan;
          }
          const value = fixtureReply();
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text:
                      typeof value === "string" ? value : JSON.stringify(value),
                  },
                ],
              },
            ],
          });
        });
      const gateway = await startInboxGateway(db, peer, workspaceId);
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
              EMPLOYEE_BROWSER_REPORT: reportName,
              EMPLOYEE_BROWSER_SOCKET: gateway.url,
              EMPLOYEE_BROWSER_ORIGIN: gateway.origin,
              EMPLOYEE_BROWSER_CSRF: gateway.csrfToken,
              EMPLOYEE_BROWSER_COOKIE: gateway.cookie,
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
        await gateway.close();
      }
    },
    115000,
  );
  it("accepts more than 40 open briefs and 20 recurring schedules and keeps old work accessible", async () => {
    const open: Awaited<ReturnType<typeof brief>>[] = [];
    for (let i = 0; i < 42; i++)
      open.push(await workBrief("Concurrent brief " + i));
    const list = (before?: string) =>
      api()
        .get(root + "/runs")
        .query({ scope: "open", ...(before ? { before } : {}) });
    const first = (await list().expect(200)).body;
    const idsBefore = open.map((r) => r.runId).reverse();
    expect(first.items.map((r: any) => r.id)).toEqual(idsBefore.slice(0, 20));
    expect(first.nextBefore).toBe(idsBefore[19]);
    expect(Object.keys(first.items[0]).sort()).toEqual([
      "brief",
      "createdAt",
      "id",
      "messageId",
      "origin",
      "revision",
    ]);
    await list("invalid").expect(400);
    await list(uuid()).expect(404);
    await list(first.nextBefore).set("x-peer", "1").expect(404);
    await api()
      .get(root + "/runs")
      .query({ scope: "unknown" })
      .expect(400);
    open.push(await workBrief("Arrived after page one"));
    const second = (await list(first.nextBefore).expect(200)).body;
    expect(second.items.map((r: any) => r.id)).toEqual(idsBefore.slice(20, 40));
    const third = (await list(second.nextBefore).expect(200)).body;
    expect(third.items.slice(0, 2).map((r: any) => r.id)).toEqual(
      idsBefore.slice(40),
    );
    const live = (
      await api().get(root).query({ view: "conversation" }).expect(200)
    ).body;
    expect(live.openWorkCount).toBeGreaterThanOrEqual(43);
    expect(live.runs.some((r: any) => r.id === open[0]!.runId)).toBe(false);
    await db.employeeWork.updateMany({
      where: { runId: open[1]!.runId },
      data: {
        state: "review",
        kind: "question",
        instruction: "Still needed?",
        target: { options: [{ label: "Yes" }, { label: "No" }] },
      },
    });
    const prioritized = (
      await api()
        .get(root)
        .query({ view: "conversation", after: live.cursor })
        .expect(200)
    ).body;
    expect(prioritized.openWorkCount).toBe(live.openWorkCount);
    expect(prioritized.runIds).toContain(open[1]!.runId);
    expect(
      prioritized.runs.find((r: any) => r.id === open[1]!.runId),
    ).toMatchObject({ work: [{ state: "review" }] });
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
    const occurrence = {
      role: "schedule",
      requestKey: { contains: ":schedule:" + dto.requestId + ":" },
    };
    try {
      await worker.tick();
      const run = await db.employeeRun.findFirstOrThrow({
        where: { message: occurrence },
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
      expect(await db.employeeMessage.count({ where: occurrence })).toBe(1);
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
        app.get(ModelCatalogService),
      ).tick(),
    ]);
    await drain();
    expect(await db.employeeMessage.count({ where: occurrence })).toBe(2);
    await api()
      .delete(root + "/schedules/" + dto.requestId)
      .expect(200);
    const last = await workBrief("Revoked before dispatch");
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
  it("saves only the native primary model, rejects injected endpoints, and retries only the failed stage after model repair", async () => {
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
    let call = 0;
    const transport = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url) => {
        if (++call === 2) return new Response("synthetic-a", { status: 401 });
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
                      steps: [fixtureStep("subagent", "report")],
                      acceptance: "Confirm the report",
                      quiet: { instruction: quietInstruction },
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
                      text: JSON.stringify(
                        call === 3
                          ? { answer: "Private research" }
                          : {
                              answer: "Recovered synthetic report",
                              verifiedKeys: ["report"],
                            },
                      ),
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
      expect(saved).toMatchObject({ plannerModel, workerModel: null });
      expect((await requestAsPeer()).body.runtime).toMatchObject({
        planner: true,
        plannerModel,
        workerModel: null,
        subAgents: true,
      });
      const item = (
        await api()
          .post(root + "/messages")
          .set("x-peer", "1")
          .send({ requestId: uuid(), text: "Make a report", mode: "work" })
          .expect(201)
      ).body;
      await drain();
      const view = (await requestAsPeer()).body;
      expect(JSON.stringify(view)).not.toContain("synthetic-a");
      const blocked = view.runs.find((r: any) => r.id === item.runId);
      expect(blocked).toMatchObject({ status: "queued", calls: 2 });
      expect(
        blocked.work.find((w: any) => w.kind === "subagent"),
      ).toMatchObject({ model: plannerModel, result: "MODEL_AUTH_FAILED" });
      expect(transport).toHaveBeenCalledTimes(2);
      const repaired = "deepmind:gemini-3.5-flash-lite";
      await put({
        ...input,
        expectedRevision: saved.revision,
        plannerModel: repaired,
      }).expect(200);
      // Saving a repaired route wakes only the parked step.
      await drain();
      const done = (await requestAsPeer()).body;
      expect(done.runs.find((r: any) => r.id === item.runId)).toMatchObject({
        status: "completed",
        calls: 4,
      });
      expect(
        done.messages.filter(
          (m: any) => m.replyToId === item.messageId && m.kind === "message",
        ),
      ).toMatchObject([{ text: "Recovered synthetic report" }]);
      expect(
        done.messages
          .filter((m: any) => m.replyToId === item.messageId)
          .map((m: any) => m.kind),
      ).toEqual(["message"]);
      expect(transport).toHaveBeenCalledTimes(4);
      expect(
        transport.mock.calls.map(([url]) => new URL(String(url)).hostname),
      ).toEqual([
        "api.openai.com",
        "api.openai.com",
        "generativelanguage.googleapis.com",
        "generativelanguage.googleapis.com",
      ]);
      delete process.env.GEMINI_API_KEY;
      const unavailable = (await requestAsPeer()).body;
      expect(unavailable.runtime.planner).toBe(false);
      expect(unavailable.employee.plannerModel).toBe(repaired);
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
  it.each([
    {
      plannerModel: "openai:gpt-6.3-astra",
      endpoint: "https://api.openai.com/v1/responses",
      envelope: (text: string) => ({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text }] }],
      }),
    },
    {
      plannerModel: "anthropic:claude-sonnet-5-5",
      endpoint: "https://api.anthropic.com/v1/messages",
      envelope: (text: string) => ({
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      }),
    },
    {
      plannerModel: "deepmind:gemini-4-carbon",
      endpoint:
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent",
      envelope: (text: string) => ({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
      }),
    },
  ])(
    "retries on $plannerModel and delivers one contextual chat reply",
    async ({ plannerModel, endpoint, envelope }) => {
      const priorEnv = process.env;
      process.env = {
        ...priorEnv,
        OPENAI_API_KEY: "synthetic-o",
        ANTHROPIC_API_KEY: "synthetic-a",
        GEMINI_API_KEY: "synthetic-g",
      };
      delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
      delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
      const reply = "Tushundim. Uchta filialingiz ham Toshkentda ekan.";

      const transport = jest
        .spyOn(global, "fetch")
        .mockRejectedValue(new Error("Unexpected model request"))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(
          Response.json(envelope(JSON.stringify({ answer: reply }))),
        );
      try {
        const inbox = () => api().get(root).set("x-peer", "1").expect(200);
        const before = (await inbox()).body;
        await api()
          .put(root)
          .set("x-peer", "1")
          .send({
            ...settings,
            expectedRevision: before.employee?.revision ?? 0,
            plannerModel,
          })
          .expect(200);
        const { runId, messageId } = (
          await api()
            .post(root + "/messages")
            .set("x-peer", "1")
            .send({
              requestId: uuid(),
              text: "Uchta filialimiz ham Toshkentda.",
            })
            .expect(201)
        ).body;
        const replies = async () =>
          (await inbox()).body.messages.filter(
            (m: { replyToId: string }) => m.replyToId === messageId,
          );
        await worker.one();
        const step = await db.employeeWork.findFirstOrThrow({
          where: { runId, kind: "route" },
        });
        expect(step).toMatchObject({
          state: "queued",
          model: plannerModel,
          result: "MODEL_UNAVAILABLE",
          attempts: 1,
        });
        expect(await replies()).toEqual([]);
        await db.employeeWork.update({
          where: { id: step.id },
          data: { dueAt: new Date(0) },
        });
        await drain();
        expect(await replies()).toMatchObject([
          { kind: "message", text: reply },
        ]);
        expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
          endpoint,
          endpoint,
        ]);
        expect(
          await db.employeeWork.findMany({
            where: { runId },
            orderBy: { key: "asc" },
            select: { kind: true, model: true, attempts: true, state: true },
          }),
        ).toEqual([
          { kind: "chat", model: plannerModel, attempts: 2, state: "done" },
        ]);
      } finally {
        transport.mockRestore();
        process.env = priorEnv;
      }
    },
  );
});
