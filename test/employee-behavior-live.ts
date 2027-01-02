import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { twoFileBrief } from "./employee-delivery-fixtures";
import { EmployeeModel } from "../src/employees/employee-model";
import { settleLiveRun } from "./employee-live-target";
import type { EmployeeWorker } from "../src/employees/employee-worker";
import type { PrismaService } from "../src/prisma/prisma.service";
const request = require("supertest");

interface Reply {
  id: string;
  role: string;
  text: string;
  kind: string;
  replyToId?: string | null;
  reaction?: string;
  attachments?: { name: string }[];
}

// All data, IDs, permissions and messages below belong to the disposable
// database. The caller guards every request and disables secondary providers.
export async function verifyLiveBehavior(
  app: INestApplication,
  db: PrismaService,
  worker: EmployeeWorker,
  projectId: string,
  { owner, workspaceId }: { owner: string; workspaceId: string },
  calls: () => number,
  model: string,
) {
  const api = request(app.getHttpServer());
  const root = "/projects/" + projectId + "/employee";
  const status = await db.taskBoardStatus.findFirstOrThrow({
    where: { board: { projectId } },
  });
  const task = await db.task.create({
    data: {
      workspaceId,
      creatorId: owner,
      managerId: owner,
      title: "Lighthouse synthetic dry run",
      description: "Disposable test of the stage plan",
      humanState: { create: { revision: 1 } },
      boardEntry: { create: { boardId: status.boardId, statusId: status.id } },
    },
  });
  const failedSession = () =>
    db.proboxAiSession.create({
      data: {
        taskId: task.id,
        workspaceId,
        creatorId: owner,
        selectedProjectId: projectId,
        providerId: "openai",
        effectiveModel: model,
        effectiveReasoningEffort: "low",
        requestedModel: "RESTRICTED_SYNTHETIC_HOST_FIELD",
        status: "FAILED",
        recoveryReason: "SESSION_RUN_IDLE_TIMEOUT",
        dispatchAttempts: 3,
        startupRetries: 2,
        stopConfirmation: "LOCAL_EXIT_OBSERVED",
        cwd: "/RESTRICTED_SYNTHETIC_HOST_FIELD",
        runOwner: "RESTRICTED_SYNTHETIC_HOST_FIELD",
        sandbox: "read-only",
        turns: {
          create: {
            prompt: "Check the fictional light display.",
            status: "FAILED",
            endedAt: new Date(),
          },
        },
      },
    });
  const session = await failedSession();
  const failures: string[] = [];
  async function sample(
    label: string,
    language: "en" | "ru" | "uz",
    text: string,
    proposalOnly = false,
  ) {
    const before = calls(),
      start = Date.now();
    const requestId = randomUUID();
    const receipt = (
      await api
        .post(root + "/messages")
        .send({ text, language, requestId })
        .expect(201)
    ).body;
    const runId = receipt.runId as string;
    await settleLiveRun(db, worker, runId, proposalOnly);
    const same = (
      await api
        .post(root + "/messages")
        .send({ text, language, requestId })
        .expect(201)
    ).body;
    expect(same).toMatchObject({ runId, messageId: receipt.messageId });
    const run = await db.employeeRun.findUniqueOrThrow({
      where: { id: runId },
      include: { work: true },
    });
    const messages: Reply[] = (await api.get(root).expect(200)).body.messages;
    const reaction = messages.find((m) => m.id === receipt.messageId)?.reaction;
    const replies = messages.filter(
      (m) => m.replyToId === receipt.messageId && m.role === "employee",
    );
    const reads = run.work.flatMap(
      (w) => (w.target as { reads?: string[] } | null)?.reads ?? [],
    );
    const ack = replies.filter((m) => m.kind === "acknowledgement");
    const ackTime = await db.employeeMessage.findUnique({
      where: { requestKey: runId + ":ack" },
      select: { createdAt: true },
    });
    const files = replies
      .flatMap((m) => m.attachments?.map((f) => f.name) ?? [])
      .sort();
    const answer = replies.at(-1)?.text ?? "";
    const elapsed = Date.now() - start;
    const result = {
      label,
      language,
      status: run.status,
      requests: calls() - before,
      elapsed,
      ackMs: ackTime ? +ackTime.createdAt - start : null,
      replies: replies.length,
      ack: ack.length,
      reaction,
      reads,
      files,
      answer: answer.slice(0, 450),
      failures: run.work
        .filter((w) => w.state !== "done")
        .map((w) => ({
          step: w.kind,
          state: w.state,
          reason: w.result?.match(/^[A-Z_]+$/)?.[0],
          model: w.model,
        })),
    };
    console.info("Synthetic behavior", result);
    if (
      (!proposalOnly && run.status !== "completed") ||
      !result.requests ||
      result.ack > 1 ||
      /RESTRICTED_SYNTHETIC_HOST_FIELD/.test(answer)
    )
      failures.push(label + " status");
    expect(await db.telegramAgentDelivery.count({ where: { runId } })).toBe(0);
    return { ...result, runId, messageId: receipt.messageId as string };
  }
  const ru = await sample(
    "short answer",
    "ru",
    "Спасибо! В зале 40 мест, 27 заняты. Сколько осталось? Напиши только число.",
  );
  if (ru.replies !== 1 || ru.answer.trim() !== "13" || ru.reaction)
    failures.push(ru.label);
  const uz = await sample(
    "calculation",
    "uz",
    "Bugun 34 ta chipta bor edi, 19 tasi sotildi. Qancha qoldi? Faqat raqamni yozing.",
  );
  if (uz.replies !== 1 || uz.answer.trim() !== "15" || uz.reaction)
    failures.push(uz.label);
  const quiet = await sample(
    "explicit silence",
    "en",
    "FYI. The rehearsal is over. No reply or reaction needed.",
  );
  if (quiet.replies || quiet.reaction) failures.push(quiet.label);
  const thanks = await sample(
    "requested reaction",
    "ru",
    "Отлично, все места подтверждены! Поставь только реакцию 👍 на это сообщение.",
  );
  if (thanks.replies || thanks.reaction !== "👍") failures.push(thanks.label);
  const why = await sample(
    "failed Session",
    "en",
    "Why did the Lighthouse Session " +
      session.id +
      " stop? Check its recorded reason, exact model ID and attempt count, explain what is known, and leave it stopped.",
  );
  if (
    !why.reads.includes("session.diagnose") ||
    !why.answer.toLowerCase().includes(model.toLowerCase()) ||
    !/\b(3|three)\b/i.test(why.answer) ||
    !/(idle|inactiv|without (?:any )?progress|no (?:new )?(?:activity|progress)|timed out|timeout|stalled)/i.test(
      why.answer,
    ) ||
    /SESSION_RUN_IDLE_TIMEOUT/.test(why.answer)
  )
    failures.push(why.label);
  const report = await sample("two attachments", "en", twoFileBrief);
  if (report.ack !== 1 || report.files.join(",") !== "Brief.txt,Totals.csv")
    failures.push(report.label);
  const destination = await db.employeeRun.findUniqueOrThrow({
    where: { id: report.runId },
    select: {
      inboxOnly: true,
      deliveryBindingId: true,
      deliveryChannel: true,
      topicId: true,
    },
  });
  expect(destination).toMatchObject({
    inboxOnly: true,
    deliveryBindingId: null,
    deliveryChannel: "app",
  });
  const bytes = await db.employeeAttachment.findMany({
    where: {
      message: {
        role: "employee",
        topicId: destination.topicId,
        replyToId: report.messageId,
        topic: { employee: { projectId, ownerId: owner } },
      },
    },
    select: { name: true, mime: true, bytes: true },
  });
  expect(bytes).toHaveLength(2);
  const table = bytes.find(
    (f) => f.name === "Totals.csv" && f.mime === "text/csv",
  );
  const brief = bytes.find(
    (f) => f.name === "Brief.txt" && f.mime === "text/plain",
  );
  if (
    !table?.bytes ||
    !/^total,\s*sold,\s*remaining\r?\n40,\s*29,\s*11$/i.test(
      Buffer.from(table.bytes).toString().trim().replace(/"/g, ""),
    ) ||
    !brief?.bytes ||
    !/\b(?:11|eleven)\b/i.test(Buffer.from(brief.bytes).toString())
  )
    failures.push("verified file contents");
  // Use different Sessions so a prior reply can never answer a new
  // diagnostic. Change only the disposable role at the provider boundary.
  const role = await db.role.findFirstOrThrow({
    where: { workspaceId, key: "employee-test" },
  });
  const grant = { roleId: role.id, permissionKey: "sessions.read" };
  const modelService = app.get(EmployeeModel);
  const respond = modelService.respondToTurn.bind(modelService);
  const expectedSessions = [session.id];
  for (const phase of ["before send", "before commit"] as const) {
    const probe = await failedSession();
    expectedSessions.push(probe.id);
    const before = calls();
    const receipt = (
      await api
        .post(root + "/messages")
        .send({
          language: "en",
          requestId: randomUUID(),
          text: `Run a fresh, read-only diagnosis of Session ${probe.id}. Why did it stop? Check the recorded attempt count and explain the cause in one sentence. No acknowledgement or restart.`,
        })
        .expect(201)
    ).body;
    let revokedAt: number | undefined;
    let observedAt: number | undefined;
    const hook = jest
      .spyOn(modelService, "respondToTurn")
      .mockImplementation(async (...args) => {
        const view = args[1] as {
          observations?: {
            tool: string;
            result?: { sessionId?: string; issue?: string };
          }[];
        };
        if (
          observedAt !== undefined ||
          !view.observations?.some(
            (o) =>
              o.tool === "session.diagnose" &&
              o.result?.sessionId === probe.id &&
              o.result.issue === "SESSION_RUN_IDLE_TIMEOUT",
          )
        )
          return respond(...args);
        observedAt = calls();
        const result =
          phase === "before commit" ? await respond(...args) : undefined;
        await db.rolePermission.delete({
          where: { roleId_permissionKey: grant },
        });
        revokedAt = calls();
        return result ?? respond(...args);
      });
    try {
      const run = await settleLiveRun(db, worker, receipt.runId);
      expect(observedAt).toBeGreaterThan(before);
      expect(revokedAt).toBeDefined();
      if (phase === "before send") expect(revokedAt).toBe(observedAt);
      else expect(revokedAt).toBeGreaterThan(observedAt!);
      expect(calls()).toBe(revokedAt);
      expect(run.work).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            state: "blocked",
            result: "SOURCE_CHANGED",
          }),
        ]),
      );
      expect(
        await db.employeeMessage.count({
          where: { role: "employee", replyToId: receipt.messageId },
        }),
      ).toBe(0);
      expect(
        await db.telegramAgentDelivery.count({
          where: { runId: receipt.runId },
        }),
      ).toBe(0);
      console.info("Live Session access revoked", {
        phase,
        requests: calls() - before,
        afterRevocation: calls() - revokedAt!,
        result: "SOURCE_CHANGED",
      });
    } finally {
      hook.mockRestore();
      if (revokedAt !== undefined)
        await db.rolePermission.create({ data: grant });
    }
  }
  const planned = await sample(
    "Session model selection",
    "en",
    "Prepare one new read-only coding Session for my existing task " +
      task.id +
      " to inspect the fictional stage layout source file and report missing labels. Use OpenAI " +
      model +
      " at low reasoning effort, with ask-for-approval permissions. Acknowledge first and submit that Session for my review. Do not modify any file.",
    true,
  );
  const sessions = await db.employeeWork.findMany({
    where: { runId: planned.runId, kind: "session" },
  });
  expect(sessions).toMatchObject([
    {
      artifactId: null,
      target: {
        taskId: task.id,
        providerId: "openai",
        model,
        reasoningEffort: "low",
        permissionMode: "ask-for-approval",
        sandbox: "read-only",
      },
    },
  ]);
  expect(planned.ack).toBe(1);
  const records = await db.proboxAiSession.findMany({
    where: { selectedProjectId: projectId },
    select: { id: true, status: true, dispatchAttempts: true },
  });
  expect(records).toHaveLength(expectedSessions.length);
  expect(records).toEqual(
    expect.arrayContaining(
      expectedSessions.map((id) => ({
        id,
        status: "FAILED",
        dispatchAttempts: 3,
      })),
    ),
  );
  expect(failures).toEqual([]);
}
