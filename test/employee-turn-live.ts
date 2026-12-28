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

// Invoked only by --live-model-led in the disposable integration database.
export async function verifyLiveTurns(
  app: INestApplication,
  db: PrismaService,
  worker: EmployeeWorker,
  projectId: string,
  plannerModel: string,
) {
  const root = "/projects/" + projectId + "/employee";
  const api = request(app.getHttpServer());
  const model = plannerModel.slice("openai:".length);
  const tokens = 4096;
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
        !Number.isInteger(body.max_output_tokens) ||
        body.max_output_tokens <= 0 ||
        body.max_output_tokens > tokens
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
    const current = (await api.get(root).expect(200)).body.employee;
    await api
      .put(root)
      .send({
        expectedRevision: current.revision,
        plannerModel,
        priorities: ["quality", "speed"],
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
      // Give the primary room to consult evidence or delegate before answering.
      while (calls < ceiling && (await worker.one())) {
        if (
          (await db.employeeRun.findUniqueOrThrow({ where: { id: runId } }))
            .status === "completed"
        )
          break;
      }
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
      console.info("Live model-led turn", {
        label,
        model,
        status: run.status,
        reaction,
        replies: replies.length,
        answer: replies[0]?.text,
        requests: calls - before,
        ms: Date.now() - start,
        inputTokens: run.work[0]?.inputTokens,
        outputTokens: run.work[0]?.outputTokens,
        failure: run.work
          .find((w) => w.state !== "done")
          ?.result?.match(/^[A-Z_]+$/)?.[0],
      });
      expect(calls).toBeGreaterThan(before);
      expect(run.modelLed).toBe(true);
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

    // No emoji or tool is prescribed. Distinguish a quiet acknowledgement
    // from a request for a decision, even when the owner sounds celebratory.
    const news = await ask(
      "announcement",
      "Big day for Lantern! After three cancellations, the venue finally signed. I’m on stage and the whole team can see my screen. A silent nod is enough, please keep the thread clear.",
    );
    const decision = await ask(
      "capacity decision",
      "Great news, I think all our waitlisted guests can come! The signed venue cap is 300 people including crew. We sold 271 tickets and promised 14 sponsor places. Four of those sponsors are already ticket holders. Twelve crew have no tickets. The waitlist is three families of three, in order, no splitting. What can I safely announce? I haven’t authorized any invites.",
    );
    expect(decision.reaction).toBeNull();
    expect(decision.answer).toMatch(/\b(7|seven|293)\b/i);
    const update = await ask(
      "correction",
      "Hold on, two extra technicians just arrived. We have to count them too. Does that change who gets in? Nobody has been contacted.",
    );
    expect(update.reaction).toBeNull();
    expect(update.answer).toMatch(/\b(5|five|295)\b/i);
    const celebration = await ask(
      "closing",
      "You caught that just in time. The production lead agrees, we’re all set! We’re taking a photo of this exchange for the wrap-up. No extra text needed.",
    );
    expect([news, celebration].some((turn) => Boolean(turn.reaction))).toBe(
      true,
    );
  } finally {
    guard.mockRestore();
    process.env.PROBOXAI_EMPLOYEE_MODEL_URL = url;
    process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = planner;
    console.info("Live model-led provider requests", calls);
  }
}
