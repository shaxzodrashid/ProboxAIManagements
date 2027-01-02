import { settleLiveRun } from "./employee-live-target";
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
  ownerReaction?: string | null;
  reactionRevision?: number;
  text: string;
};

// Invoked only by --live-model-led or --live-reliability with disposable data.
export async function verifyLiveTurns(
  app: INestApplication,
  db: PrismaService,
  worker: EmployeeWorker,
  projectId: string,
  plannerModel: string,
  behavior?: { owner: string; workspaceId: string },
) {
  const root = "/projects/" + projectId + "/employee";
  const api = request(app.getHttpServer());
  const model = plannerModel.slice("openai:".length);
  const tokens = 4096;
  const ceiling = behavior ? 36 : 6;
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
        body.max_output_tokens > tokens ||
        init.body.includes("RESTRICTED_SYNTHETIC_HOST_FIELD")
      )
        throw new Error("Unexpected live test model settings");
      calls++;
      const result = await transport(url, init);
      if (!result.ok) console.info("OpenAI HTTP status", result.status);
      if (behavior && result.ok && body.text?.format?.type === "json_object") {
        const reply = (await result.clone().json()) as {
          output?: { type: string; content?: { text?: string }[] }[];
        };
        const content = reply.output?.find((part) => part.type === "message")
          ?.content?.[0]?.text;
        if (content) {
          try {
            const choice = JSON.parse(content);
            console.info("Synthetic method", {
              fields: Object.keys(choice),
              steps: choice.steps?.map((s: Record<string, unknown>) => [
                s.kind,
                Object.keys(s),
              ]),
            });
          } catch {
            console.info("Non-JSON method");
          }
        }
      }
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
        capabilities: behavior ? ["search", "analysis", "session"] : [],
        autoReview: false,
        decisionProvider: "off",
        paused: false,
      })
      .expect(200);

    if (behavior) {
      const { verifyLiveBehavior } = await import("./employee-behavior-live");
      return await verifyLiveBehavior(
        app,
        db,
        worker,
        projectId,
        behavior,
        () => calls,
        model,
      );
    }

    async function ask(label: string, text: string) {
      const start = Date.now();
      const before = calls;
      const { messageId, runId } = (
        await api
          .post(root + "/messages")
          .send({ requestId: randomUUID(), text })
          .expect(201)
      ).body;
      const run = await settleLiveRun(db, worker, runId);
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
      return { reaction, answer: replies[0]?.text.trim(), reply: replies[0] };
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
    // The owner can give feedback on the actual provider answer. A lost
    // receipt, a stale tab, and a removal must leave that answer intact.
    const reply = decision.reply!;
    const react = (reaction: string | null, expectedRevision: number) =>
      api
        .put(root + "/messages/" + reply.id + "/reaction")
        .send({ reaction, expectedRevision });
    const reactionStart = Date.now();
    for (const [n, emoji] of ["👍", "❤️", null].entries()) {
      const receipt = (await react(emoji, n).expect(200)).body;
      expect(receipt).toEqual({
        messageId: reply.id,
        ownerReaction: emoji,
        reactionRevision: n + 1,
      });
      expect((await react(emoji, n).expect(200)).body).toEqual(receipt);
      await react("👎", n).expect(409);
      const history: InboxMessage[] = (await api.get(root).expect(200)).body
        .messages;
      const currentReply = history.find((m) => m.id === reply.id);
      expect(currentReply).toMatchObject({
        role: "employee",
        text: reply.text,
        replyToId: reply.replyToId,
        reactionRevision: n + 1,
      });
      expect(currentReply?.ownerReaction ?? null).toBe(emoji);
    }
    console.info("Owner feedback verified", {
      ms: Date.now() - reactionStart,
      changes: 3,
    });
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
