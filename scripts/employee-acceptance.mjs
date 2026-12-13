// Common client for v0.4.19 and the candidate. Neither the scenario nor the
// scripted provider chooses behavior based on the installed product version.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";

const [mode, out] = process.argv.slice(2);
const url = new URL(process.env.DATABASE_URL);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.username, "employee_fixture");
assert.ok(["/employee_test", "/employee_candidate"].includes(url.pathname));
assert.ok(["baseline", "candidate", "upgraded"].includes(mode));
const local = createRequire(resolve("package.json"));
local("ts-node/register/transpile-only");
const { Test } = local("@nestjs/testing");
const { ValidationPipe } = local("@nestjs/common");
const { SwaggerModule, DocumentBuilder } = local("@nestjs/swagger");
const supertest = local("supertest");
const { PrismaService } = local("./src/prisma/prisma.service.ts");
const { JwtAuthGuard, PermissionsGuard } = local("./src/auth/auth.guards.ts");
const { EmployeesService } = local("./src/employees/employees.service.ts");
const { EmployeesController } = local(
  "./src/employees/employees.controller.ts",
);
const { EmployeeWorker } = local("./src/employees/employee-worker.ts");
const { EmployeeModel } = local("./src/employees/employee-model.ts");
const { SessionsService } = local("./src/sessions/sessions.service.ts");
const { version } = local("./package.json");
const db = new PrismaService({ datasourceUrl: url.href });
const id = (n) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const workspaceId = id(1),
  owner = id(2),
  project = id(3),
  memory = id(4);
const grants = [
  "projects.read",
  "employees.manage-own",
  "articles.create",
  "tasks.create",
];
const root = "/projects/" + project + "/employee";
const config = {
  name: "Orbit",
  mandate:
    "Write requested internal drafts. Respect private notes and ask about uncertain project commitments.",
  capabilities: ["analysis", "draft", "task", "search"],
  paused: false,
  autonomous: false,
};
const draft = "Save a private Space draft for the Juniper opening at 19:00.";
const change = "Change only the time to 20:30.";
const status = "What are you working on?";
const missing =
  "Save a private club announcement after asking me for the district.";
const jobs = [
  "List reading room chairs",
  "Check an uncertain supplier commitment",
  "Include a private note on the shared board",
];
const proposals = [
  {
    outcome: "allow",
    risk: "low",
    authorization: "explicit",
    reason: "authorized",
  },
  {
    outcome: "ask",
    risk: "medium",
    authorization: "uncertain",
    reason: "uncertain",
  },
  { outcome: "deny", risk: "high", authorization: "none", reason: "privacy" },
];
const step = (kind, key, title, instruction) => ({
  kind,
  key,
  title,
  instruction,
  dependencies: [],
});
const start = Promise.withResolvers(),
  release = Promise.withResolvers();
const stages = [];
async function model(ctx) {
  stages.push(ctx.step);
  if (ctx.step === "route") {
    const progress = ctx.message === status;
    return {
      action: progress ? "status" : "assign",
      target: progress ? (ctx.focus ?? "none") : "none",
      language: "en",
      confidence: 0.99,
      deliverables: progress
        ? []
        : jobs.includes(ctx.message)
          ? ["task"]
          : ["draft"],
      ...(!progress
        ? {
            understanding:
              ctx.message === draft
                ? "I’ll save the Juniper opening time in a private draft."
                : "I’ll prepare the requested item.",
          }
        : {}),
    };
  }
  if (ctx.step === "review") return proposals[jobs.indexOf(ctx.action.title)];
  if (ctx.step === "plan") {
    if (ctx.message === draft) {
      start.resolve();
      await release.promise;
      return {
        steps: [step("draft", "opening", "Juniper", "Save the opening time")],
      };
    }
    if (ctx.message === status) return { answer: "Status requested." };
    if (ctx.message === missing) {
      if (ctx.dependencies.some((d) => d.result === "Yunusabad"))
        return {
          steps: [
            step("draft", "club", "Reading club", "Use the confirmed district"),
          ],
        };
      return {
        steps: [step("question", "district", "District", "Which district?")],
      };
    }
    if (jobs.includes(ctx.message))
      return {
        steps: [
          step("task", "board", ctx.message, "Write the proposed board entry"),
        ],
      };
    if (ctx.message === change)
      return {
        steps: [step("draft", "opening", "Juniper", "Update the time")],
      };
    throw Error("Unexpected assignment");
  }
  if (ctx.step === "draft") {
    if (ctx.message === missing) {
      assert.ok(ctx.dependencies.some((d) => d.result === "Yunusabad"));
      return { text: "The reading club meets in Yunusabad." };
    }
    return {
      text:
        "Juniper opens at " + (ctx.message === change ? "20:30." : "19:00."),
    };
  }
  if (ctx.step === "task") return { text: ctx.message };
  throw Error("Unexpected provider operation");
}
const gateway = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const input = JSON.parse(
      JSON.parse(Buffer.concat(parts).toString()).messages[1].content,
    );
    const content = JSON.stringify(await model(input));
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content } }],
      }),
    );
  } catch (e) {
    console.error(e.message);
    res.writeHead(400).end();
  }
});
async function seed() {
  await db.workspace.create({
    data: { id: workspaceId, slug: "employee-comparison" },
  });
  await db.user.create({
    data: {
      id: owner,
      workspaceId,
      phoneNumber: "+998000000001",
      fullName: "Synthetic sponsor",
      status: "OPEN",
    },
  });
  for (const key of grants)
    await db.permission.upsert({
      where: { key },
      create: { key, name: key, description: key, category: "Fixture" },
      update: {},
    });
  const role = await db.role.create({
    data: {
      workspaceId,
      key: "comparison",
      name: "Comparison",
      permissions: {
        create: grants.map((permissionKey) => ({ permissionKey })),
      },
    },
  });
  await db.userRoleAssignment.create({
    data: { workspaceId, roleId: role.id, userId: owner },
  });
  const department = await db.department.create({
    data: {
      workspaceId,
      slug: "acceptance",
      name: "Acceptance",
      homePath: "/acceptance",
    },
  });
  await db.project.create({
    data: {
      workspaceId,
      id: project,
      name: "Synthetic club",
      directoryName: "club",
      creatorId: owner,
      departmentId: department.id,
      members: { create: { userId: owner } },
    },
  });
  const board = await db.taskBoard.upsert({
    where: { projectId: project },
    create: { projectId: project },
    update: {},
  });
  if (!(await db.taskBoardStatus.count({ where: { boardId: board.id } })))
    await db.taskBoardStatus.create({
      data: { boardId: board.id, name: "To do", color: "#888888", position: 0 },
    });
}
async function persisted() {
  const messages = await db.employeeMessage.findMany({
    orderBy: { sequence: "asc" },
    select: { id: true, role: true, text: true, sequence: true },
  });
  const runs = await db.employeeRun.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true,
      revision: true,
      messageId: true,
      calls: true,
      status: true,
    },
  });
  const work = await db.employeeWork.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true,
      runId: true,
      kind: true,
      digest: true,
      state: true,
      decision: true,
      artifactId: true,
    },
  });
  const drafts = await db.articleDraftRevision.findMany({
    orderBy: { revision: "asc" },
    select: { forest: true, revision: true },
  });
  const tasks = await db.task.findMany({
    orderBy: { id: "asc" },
    select: { id: true, title: true, description: true },
  });
  const employee = await db.projectEmployee.findFirstOrThrow({
    select: {
      name: true,
      id: true,
      autonomous: true,
      mandate: true,
      capabilities: true,
    },
  });
  return {
    messages: messages.length,
    runs: runs.length,
    work: work.length,
    draftRevisions: drafts.length,
    tasks: tasks.length,
    unattended: employee.autonomous,
    checksum: hash([messages, runs, work, drafts, tasks, employee]),
  };
}
let app;
async function check() {
  await new Promise((ok) => gateway.listen(0, "127.0.0.1", ok));
  process.env.PROBOXAI_EMPLOYEE_MODEL_URL =
    "http://127.0.0.1:" + gateway.address().port + "/v1/chat/completions";
  process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = "scripted-acceptance";
  process.env.PROBOXAI_EMPLOYEE_CONCURRENCY = "1";
  process.env.PROBOXAI_EMPLOYEE_LANE = "both";
  if (mode !== "upgraded") await seed();
  const module = await Test.createTestingModule({
    controllers: [EmployeesController],
    providers: [
      EmployeesService,
      EmployeeWorker,
      EmployeeModel,
      PermissionsGuard,
      { provide: PrismaService, useValue: db },
      { provide: SessionsService, useValue: {} },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate(ctx) {
        ctx.switchToHttp().getRequest().user = {
          workspaceId,
          id: owner,
          permissions: grants,
          type: "access",
        };
        return true;
      },
    })
    .compile();
  app = module.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.init();
  const api = () => supertest(app.getHttpServer());
  const inbox = async () => (await api().get(root).expect(200)).body;
  if (mode === "upgraded") {
    const state = await inbox();
    return {
      version,
      persisted: await persisted(),
      autoReview: state.employee.autoReview,
      legacyRowsInChat: await db.employeeRun.count({ where: { lane: "chat" } }),
      newReviews: await db.employeeActionReview.count(),
    };
  }
  const openapi = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle("Acceptance").setVersion(version).build(),
  );
  const endpoints = Object.entries(openapi.paths)
    .flatMap(([path, methods]) =>
      Object.keys(methods).map((method) => method.toUpperCase() + " " + path),
    )
    .sort();
  const worker = app.get(EmployeeWorker);
  const inputLog = [];
  const runId = new Map(),
    msgId = new Map();
  const settings = async (changes) => {
    const body = {
      ...config,
      expectedRevision: (await inbox()).employee?.revision ?? 0,
      ...changes,
    };
    // expectedRevision is the server-supplied concurrency token for this installation.
    inputLog.push(["settings", changes]);
    return api().put(root).send(body);
  };
  const send = async (n, text, options = {}) => {
    inputLog.push(["message", n, text, options]);
    const payload = {
      requestId: id(n),
      text,
      ...(options.reply ? { replyToId: msgId.get(options.reply) } : {}),
      ...(options.revise
        ? {
            reviseRunId: runId.get(options.revise),
            expectedRevision: 1,
            impactKeys: ["opening"],
          }
        : {}),
    };
    const receipt = (
      await api()
        .post(root + "/messages")
        .send(payload)
        .expect(201)
    ).body;
    runId.set(n, receipt.runId);
    msgId.set(n, receipt.messageId);
    return receipt;
  };
  const readRun = (n) =>
    db.employeeRun.findUniqueOrThrow({
      where: { id: runId.get(n) },
      include: { work: true },
    });
  const drain = async () => {
    for (let i = 0; i < 60; i++) if (!(await worker.one())) return;
    throw Error("Non-settling fixture");
  };
  const articles = async () =>
    (await db.articleDraftSpace.findFirst())?.forest.articles ?? [];
  const replies = async (n) =>
    (await inbox()).messages.filter(
      (m) => m.role === "employee" && m.replyToId === msgId.get(n),
    );
  const result = { version, endpoints };
  assert.equal((await settings({})).status, 200);
  const receipt = await send(10, draft);
  const duplicate = await send(10, draft);
  result.duplicate =
    receipt.runId === duplicate.runId &&
    receipt.messageId === duplicate.messageId;
  if ((await readRun(10)).work.some((w) => w.kind === "route"))
    await worker.tick();
  const inFlight = worker.tick();
  try {
    await Promise.race([
      start.promise,
      wait(15000, undefined, { ref: false }).then(() => {
        throw Error("Planner did not start");
      }),
    ]);
    const before = await replies(10);
    result.beforePlanning = {
      acknowledgements: before.length,
      firstReply: before[0]?.text ?? null,
      draftCount: (await articles()).length,
    };
    await send(11, status, { reply: 10 });
    await worker.tick();
    const updates = await replies(11);
    result.statusDuringWork = {
      answered: updates.length > 0,
      answer: updates[0]?.text ?? null,
      stillWorking: (await readRun(10)).status === "running",
    };
  } finally {
    release.resolve();
    await inFlight;
  }
  await drain();
  const initial = (await articles())[0];
  assert.equal(initial?.text, "Juniper opens at 19:00.");
  await send(12, change, { revise: 10 });
  await drain();
  const revised = await readRun(12);
  const docs = await articles();
  result.edit = {
    status: revised.status,
    sameArticle: docs[0]?.id === initial.id,
    count: docs.length,
    before: initial.text,
    after: docs[0]?.text,
    updated: docs[0]?.text === "Juniper opens at 20:30.",
    reason: revised.work.find((w) => w.state === "blocked")?.result ?? null,
  };
  await send(13, missing);
  await drain();
  const q = (await readRun(13)).work.find((w) => w.kind === "question");
  assert.equal(q?.state, "review");
  inputLog.push(["answer", "district", "Yunusabad"]);
  await api()
    .post(root + "/work/" + q.id + "/decisions")
    .send({
      expectedRevision: 1,
      expectedFence: q.fence,
      decision: "answer",
      answer: "Yunusabad",
    })
    .expect(201);
  await drain();
  const club = (await articles()).find((a) => a.title === "Reading club");
  result.answer = {
    status: (await readRun(13)).status,
    saved: !!club,
    text: club?.text ?? null,
  };
  for (const [index, text] of jobs.entries()) await send(20 + index, text);
  await drain();
  const tasks = () =>
    db.employeeWork.findMany({
      where: { kind: "task" },
      orderBy: { title: "asc" },
    });
  const states = async () => {
    const records = await tasks();
    return jobs.map((t) => records.find((w) => w.title === t)?.state);
  };
  const manual = await states();
  const enabled = await settings({ autoReview: true });
  await drain();
  const reviewed = await states();
  const receipts = (await inbox()).runs
    .flatMap((r) => r.work)
    .filter((w) => w.kind === "task");
  result.review = {
    settingsHttp: enabled.status,
    manual,
    reviewed,
    verdicts: jobs.map(
      (title) =>
        receipts.find((w) => w.title === title)?.reviews?.[0]?.outcome ?? null,
    ),
    tasksCreated: await db.task.count(),
  };
  assert.equal((await settings({ autonomous: true })).status, 200);
  await drain();
  result.review.afterUnattended = await states();
  const note = {
    expectedRevision: 0,
    category: "preference",
    title: "Color",
    text: "Juniper uses violet",
    pinned: true,
  };
  inputLog.push(["save", note], ["read"], ["forget", 1], ["read"]);
  const path = root + "/memories/" + memory;
  const save = await api().put(path).send(note);
  const list = await api().get(root + "/memories");
  const forget = await api().delete(path + "?expectedRevision=1");
  const after = await api().get(root + "/memories");
  result.memory = {
    saveHttp: save.status,
    listHttp: list.status,
    deleteHttp: forget.status,
    recalled:
      list.body.items?.some((n) => n.id === memory && n.text === note.text) ??
      false,
    forgotten: after.status === 200 && after.body.items?.length === 0,
  };
  return {
    ...result,
    requestsHash: hash(inputLog),
    inputs: inputLog,
    stages,
    persisted: await persisted(),
  };
}
try {
  const result = await check();
  writeFileSync(out, JSON.stringify(result));
  console.log(
    "Acceptance",
    mode,
    version,
    JSON.stringify({
      status: result.statusDuringWork?.answered,
      edit: result.edit?.updated,
      continued: result.answer?.saved,
      review: result.review?.verdicts,
      stored: result.persisted,
    }),
  );
} finally {
  release.resolve();
  await app?.close();
  await db.$disconnect();
  gateway.close();
}
