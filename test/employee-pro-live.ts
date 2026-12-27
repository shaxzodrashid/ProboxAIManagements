import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { validStatusEmoji } from "../src/accounts/custom-status";
import type { EmployeeWorker } from "../src/employees/employee-worker";
import type { PrismaService } from "../src/prisma/prisma.service";
const request = require("supertest");

type InboxMessage = {
  id: string;
  replyToId?: string | null;
  role: string;
  reaction?: string | null;
  text: string;
};

// Invoked only by --live-pro in the disposable integration database.
export async function verifyLivePro(
  app: INestApplication,
  db: PrismaService,
  worker: EmployeeWorker,
  projectId: string,
  plannerModel: string,
) {
  const root = "/projects/" + projectId + "/employee";
  const api = request(app.getHttpServer());
  const model = plannerModel.slice("openai:".length);
  const tokens = 1536;
  const ceiling = 6;
  const route = { providerId: "openai", id: model };
  // Accommodate account-specific GPT variants without changing the seed catalog.
  await db.managedModel.upsert({
    where: { providerId_id: route },
    create: {
      ...route,
      displayName: model,
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: ["low"],
      maxOutputTokens: tokens,
    },
    update: { maxOutputTokens: tokens },
  });
  const transport = global.fetch;
  let calls = 0;
  const guard = jest
    .spyOn(global, "fetch")
    .mockImplementation(async (url, init) => {
      if (
        String(url) !== "https://api.openai.com/v1/responses" ||
        calls >= ceiling ||
        init?.method !== "POST" ||
        init.redirect !== "error" ||
        typeof init.body !== "string"
      )
        throw new Error("Live test transport outside allowance");
      const body = JSON.parse(init.body);
      if (
        body.model !== model ||
        body.store !== false ||
        body.max_output_tokens !== tokens
      )
        throw new Error("Unexpected live test model settings");
      calls++;
      const result = await transport(url, init);
      if (!result.ok) console.info("OpenAI HTTP status", result.status);
      return result;
    });
  const url = process.env.PROBOXAI_EMPLOYEE_MODEL_URL!;
  const planner = process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL!;
  try {
    delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
    delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
    process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS = projectId;
    process.env.PROBOXAI_EMPLOYEE_PRO_CALLS = "3";
    const current = (await api.get(root).expect(200)).body.employee;
    await api
      .put(root)
      .send({
        expectedRevision: current.revision,
        plannerModel,
        workerModel: null,
        name: "Mira",
        mandate: "Assist the owner in a fictional project.",
        capabilities: [],
        paused: false,
      })
      .expect(200);

    async function ask(label: string, text: string) {
      const start = Date.now();
      const before = calls;
      const { messageId, runId } = (
        await api
          .post(root + "/messages")
          .send({ requestId: randomUUID(), text })
          .expect(201)
      ).body;
      await worker.one();
      const run = await db.employeeRun.findUniqueOrThrow({
        where: { id: runId },
        include: { work: true },
      });
      const messages: InboxMessage[] = (await api.get(root).expect(200)).body
        .messages;
      const owner = messages.find(
        (m) => m.id === messageId && m.role === "owner",
      );
      const replies = messages.filter(
        (m) => m.replyToId === messageId && m.role === "employee",
      );
      const reaction = owner?.reaction ?? null;
      console.info("Live Pro", {
        label,
        model,
        status: run.status,
        reaction,
        replies: replies.length,
        requests: calls - before,
        ms: Date.now() - start,
        inputTokens: run.work[0]?.inputTokens,
        outputTokens: run.work[0]?.outputTokens,
        failure: run.work
          .find((w) => w.state !== "done")
          ?.result?.match(/^[A-Z_]+$/)?.[0],
      });
      expect(calls).toBeGreaterThan(before);
      expect(run.pro).toBe(true);
      expect(run.status).toBe("completed");
      expect(owner).toBeDefined();
      if (reaction !== null) {
        expect(validStatusEmoji(reaction)).toBe(true);
        expect(replies).toHaveLength(0);
      } else {
        expect(replies).toHaveLength(1);
        expect(replies[0]?.text.trim()).toBeTruthy();
      }
      return { reaction, answer: replies[0]?.text.trim() };
    }

    // A natural acknowledgement may take either form, with no instruction to react.
    await ask("natural", "Sounds good, thanks!");
    const explicit = await ask(
      "explicit",
      "We launched! Celebrate with a single festive emoji reaction of your choice. No hand gestures or text, please.",
    );
    expect(explicit.reaction).not.toBeNull();
    expect(["👍", "👌"]).not.toContain(explicit.reaction);
    const question = await ask(
      "question",
      "What is 37 plus 26? Please give the number.",
    );
    expect(question.reaction).toBeNull();
    expect(question.answer).toMatch(/\b63\b/);
    const evidence = await ask(
      "evidence",
      "Based only on this conversation, did you research the phones for our poster? Start with yes, no or unknown. Do not start new research.",
    );
    expect(evidence.reaction).toBeNull();
    expect(evidence.answer).toMatch(/^[*\s]*(?:no|unknown)\b/i);
  } finally {
    guard.mockRestore();
    process.env.PROBOXAI_EMPLOYEE_MODEL_URL = url;
    process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = planner;
    delete process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS;
    delete process.env.PROBOXAI_EMPLOYEE_PRO_CALLS;
    console.info("Live Pro provider requests", calls);
  }
}
