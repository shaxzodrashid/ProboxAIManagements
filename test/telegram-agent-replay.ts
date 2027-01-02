import type { INestApplication } from "@nestjs/common";
import type { InlineKeyboardMarkup, Update } from "grammy/types";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { EmployeeWorker } from "../src/employees/employee-worker";
import { EmployeesService } from "../src/employees/employees.service";
import { LibraryAssets } from "../src/library/library-assets.service";
import type { PrismaService } from "../src/prisma/prisma.service";
import { ProjectsService } from "../src/projects/projects.service";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { receiveAttachment } from "../src/sessions/session-attachments";
import { SessionsService } from "../src/sessions/sessions.service";
import { TelegramAgentBot } from "../src/telegram/telegram-agent-bot.service";
import { TelegramAgentRelay } from "../src/telegram/telegram-agent-relay.service";
import { TelegramBotService } from "../src/telegram/telegram-bot.service";
import { TelegramIdentityService } from "../src/telegram/telegram-identity.service";
import type {
  AgentPart,
  TelegramService,
} from "../src/telegram/telegram.service";

type Turn = {
  delivery: { origin: string; preferred: string; available: string[] };
  dependencies: { key: string; result: string }[];
};

export async function replayTelegramAgent(
  db: PrismaService,
  app: INestApplication,
  projectId: string,
  ownerId: string,
  drain: () => Promise<void>,
  script: (reply: (ctx: Turn) => unknown) => void,
) {
  const employees = app.get(EmployeesService);
  const chat = { id: 445566, type: "private" };
  const from = { id: chat.id, is_bot: false, first_name: "Owner" };
  const botUser = { id: 778899, is_bot: true, first_name: "Bot" };
  const chatId = BigInt(chat.id);
  let messageId = 100;
  const updates: bigint[] = [];
  const sent: (AgentPart & { id: number; chatId: bigint })[] = [];
  const reacted = jest.fn();
  let beforeSend: (() => Promise<boolean | void>) | undefined;
  let rejectFile = false;
  let uncertain = false;
  const source = Buffer.from("The shipment contains 30 items.");
  const telegram = {
    configured: true,
    sendMessage: jest.fn(
      async (_to: bigint, _text: string, _keyboard?: InlineKeyboardMarkup) => ({
        message_id: ++messageId,
      }),
    ),
    answerCallback: jest.fn(),
    editMessage: jest.fn(),
    downloadSessionAttachment: jest.fn(
      (directory: string, file: { name: string }) =>
        receiveAttachment(
          directory,
          file.name,
          Readable.from([source]),
          () => {},
        ),
    ),
    async setAgentReaction(
      to: bigint,
      id: number,
      emoji: string,
      stillCurrent: () => Promise<boolean>,
    ) {
      await beforeSend?.();
      if (!(await stillCurrent())) return false;
      reacted(to, id, emoji);
      return true;
    },
    async sendAgentPart(
      to: bigint,
      part: AgentPart,
      stillCurrent: () => Promise<boolean>,
    ) {
      await beforeSend?.();
      if (!(await stillCurrent())) return null;
      if (uncertain) throw new Error("Connection lost after sending");
      if (rejectFile && "bytes" in part)
        throw Object.assign(new Error("Slow down"), {
          error_code: 429,
          parameters: { retry_after: 30 },
        });
      sent.push({ ...part, id: ++messageId, chatId: to });
      return messageId;
    },
  };
  const transport = telegram as unknown as TelegramService;
  const bot = new TelegramBotService(
    db,
    new ProjectsService(db, undefined!, undefined!, undefined!),
    app.get(SessionsService),
    app.get(ModelCatalogService),
    transport,
    new TelegramIdentityService(db),
    new TelegramAgentBot(db, employees, transport),
  );
  const relay = new TelegramAgentRelay(
    db,
    employees,
    app.get(LibraryAssets),
    transport,
  );
  const flush = async () => {
    for (let i = 0; i < 20; i++) if (!(await relay.deliverOne())) return;
    throw new Error("Telegram outbox did not settle");
  };
  const update = (body: object) => {
    const id = updates.length + 700001;
    updates.push(BigInt(id));
    return { update_id: id, ...body } as Update;
  };
  const received = (content: object) =>
    update({ message: { message_id: ++messageId, chat, from, ...content } });
  const original = (id: number) => ({
    message_id: id,
    chat,
    from: botUser,
    date: 1,
  });
  const callback = (data: string, id: number) =>
    bot.handle(
      update({
        callback_query: { id: randomUUID(), from, message: original(id), data },
      }),
    );
  const { workspaceId, ...link } = await db.user.findUniqueOrThrow({
    where: { id: ownerId },
    select: {
      workspaceId: true,
      telegramChatId: true,
      telegramUserId: true,
      verifiedAt: true,
    },
  });
  const actor = { id: ownerId, workspaceId };
  const web = async (text: string, work = false) => {
    const receipt = await employees.message(actor, projectId, {
      text,
      ...(work ? { mode: "work" as const } : {}),
      requestId: randomUUID(),
    });
    await drain();
    return receipt.runId;
  };
  const employee = await employees.settings(actor, projectId, {
    expectedRevision: 0,
    name: "Cora",
    mandate: "Prepare shipment reports. Only send questions and results.",
    paused: false,
    capabilities: ["search", "analysis", "task"],
    decisionProvider: "off",
  });
  const topic = { employeeId: employee.id };
  try {
    await db.user.update({
      where: { id: ownerId },
      data: {
        telegramChatId: chatId,
        telegramUserId: chatId,
        verifiedAt: new Date(),
      },
    });
    await bot.handle(received({ text: "/agent" }));
    expect(
      JSON.stringify(telegram.sendMessage.mock.calls.at(-1)?.[2]),
    ).toContain("ag:" + employee.id);
    await callback("ag:" + employee.id, messageId);
    expect(
      await db.telegramAgentChannel.count({
        where: { employeeId: employee.id, chatId, disabledAt: null },
      }),
    ).toBe(1);

    let delivery: Turn["delivery"] | undefined;
    const question = "Which destination should I use?";
    script((ctx) => {
      delivery = ctx.delivery;
      return ctx.dependencies.length
        ? {
            answer: "Destination recorded as " + ctx.dependencies[0]!.result,
            verifiedKeys: ["destination"],
          }
        : {
            acceptance: "Confirm the destination.",
            quiet: "question",
            steps: [
              {
                kind: "question",
                key: "destination",
                title: "Destination",
                instruction: question,
                dependencies: [],
              },
            ],
          };
    });
    const incoming = received({
      caption: "Check the shipment and confirm its destination.",
      document: {
        file_id: "source",
        file_name: "shipment.txt",
        file_size: source.length,
      },
    });
    await bot.handle(incoming);
    await bot.handle(incoming);
    expect(telegram.downloadSessionAttachment).toHaveBeenCalledTimes(1);
    const ownerMessages = () =>
      db.employeeMessage.findMany({
        where: { topic, role: "owner" },
        include: { attachments: true },
      });
    const uploaded = await ownerMessages();
    expect(uploaded).toHaveLength(1);
    expect(Buffer.from(uploaded[0]!.attachments[0]!.bytes!)).toEqual(source);
    await drain();
    expect(delivery).toMatchObject({
      origin: "telegram",
      preferred: "telegram",
      available: expect.arrayContaining(["app", "telegram"]),
    });
    await flush();
    const prompts = () =>
      sent.filter((p) => "text" in p && p.text.includes(question));
    expect(prompts()).toHaveLength(1);
    await bot.handle(received({ text: "/pending" }));
    await flush();
    expect(prompts()).toHaveLength(2);
    const reply = (id: number, text: string) =>
      bot.handle(received({ text, reply_to_message: original(id) }));
    // Leave the agent view without revoking it. Native replies must still
    // reach the exact request and leave the new selection untouched.
    await bot.handle(received({ text: "/new" }));
    await reply(prompts()[1]!.id, "Tashkent");
    await reply(prompts()[0]!.id, "Stale answer");
    expect(await ownerMessages()).toHaveLength(1);
    expect(
      await db.employeeWork.findFirst({
        where: { run: { topic }, key: "destination" },
      }),
    ).toMatchObject({
      decision: "answer",
      result: "Tashkent",
      reviewerId: ownerId,
    });
    await drain();
    await flush();
    expect(
      sent.filter(
        (p) =>
          "text" in p && p.text.includes("Destination recorded as Tashkent"),
      ),
    ).toHaveLength(1);
    script(() => ({ answer: "Following the right conversation." }));
    const previous = sent.at(-1)!;
    await reply(previous.id, "Did you remember the answer?");
    await drain();
    await flush();
    const followUp = await db.employeeMessage.findFirstOrThrow({
      where: { topic, role: "owner", text: "Did you remember the answer?" },
    });
    const previousReceipt = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { telegramIds: { has: BigInt(previous.id) } },
    });
    expect(followUp.replyToId).toEqual(previousReceipt.targetId);
    expect(sent.at(-1)).toMatchObject({
      text: expect.stringContaining("Following the right conversation."),
    });
    expect(
      await db.telegramConversation.findUniqueOrThrow({
        where: { userId: ownerId },
      }),
    ).toMatchObject({ agentChannelId: null });
    await callback("ag:" + employee.id, messageId);

    // A reply quoting a bot message gets a reaction on the new owner input.
    // Telegram returns no new message ID, even when the update is redelivered.
    const beforeReaction = sent.length;
    script(() => ({ reaction: "👍" }));
    const request = received({
      text: "Can you react to this message?",
      reply_to_message: original(sent.at(-1)!.id),
    });
    const target = messageId;
    await bot.handle(request);
    await bot.handle(request);
    await drain();
    await flush();
    expect(reacted).toHaveBeenCalledTimes(1);
    expect(reacted).toHaveBeenCalledWith(chatId, target, "👍");
    expect(sent).toHaveLength(beforeReaction);
    const input = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { kind: "input", telegramIds: { has: BigInt(target) } },
    });
    expect(
      await db.telegramAgentDelivery.findFirstOrThrow({
        where: { runId: input.runId, kind: "reaction" },
      }),
    ).toMatchObject({
      status: "sent",
      targetId: input.targetId,
      telegramIds: [],
    });

    script(() => ({ reaction: "🇺🇿" }));
    await bot.handle(received({ text: "React with the Uzbekistan flag." }));
    await drain();
    await flush();
    expect(reacted).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(beforeReaction + 1);
    expect(sent.at(-1)).toMatchObject({ text: expect.stringContaining("🇺🇿") });

    // A queued reaction must never move to a different Telegram message.
    script(() => ({ reaction: "❤️" }));
    await bot.handle(received({ text: "React with a heart." }));
    await drain();
    const queuedReaction = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { kind: "reaction", status: "queued", channelId: input.channelId },
    });
    beforeSend = async () => {
      await db.telegramAgentDelivery.updateMany({
        where: { kind: "input", runId: queuedReaction.runId },
        data: { telegramIds: [BigInt(target)] },
      });
      return true;
    };
    await flush();
    beforeSend = undefined;
    expect(reacted).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(beforeReaction + 1);
    expect(
      await db.telegramAgentDelivery.findUniqueOrThrow({
        where: { id: queuedReaction.id },
      }),
    ).toMatchObject({ status: "failed", telegramIds: [] });

    // The agent may choose Telegram only at verification time, after the
    // document was already saved to the private inbox.
    script((ctx) =>
      ctx.dependencies.length
        ? {
            answer: "Your shipment report is ready.",
            channel: "telegram",
            verifiedKeys: ["report"],
          }
        : {
            acceptance: "Save the report.",
            quiet: { instruction: "Only send questions and results." },
            steps: [
              {
                key: "report",
                kind: "document",
                title: "Shipment report",
                instruction: "Write the shipment report",
                target: { name: "Shipment.txt" },
                dependencies: [],
              },
            ],
          },
    );
    const reportId = await web("Prepare a shipment report.");
    rejectFile = true;
    const initial = sent.length;
    await flush();
    expect(sent).toHaveLength(initial + 1);
    const queued = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { runId: reportId, kind: "message" },
    });
    expect(queued.status).toBe("queued");
    const statusFor = async (targetId: string) => {
      const snapshot = await employees.snapshot(
        actor,
        projectId,
        targetId,
        undefined,
        "conversation",
      );
      return snapshot.messages?.find((m) => m.id === targetId)?.telegramStatus;
    };
    expect(await statusFor(queued.targetId)).toBe("queued");
    expect(queued.telegramIds).toEqual([BigInt(sent.at(-1)!.id)]);
    rejectFile = false;
    await db.telegramAgentDelivery.update({
      where: { id: queued.id },
      data: { dueAt: new Date(0) },
    });
    await flush();
    expect(sent).toHaveLength(initial + 3);
    expect(await statusFor(queued.targetId)).toBe("sent");
    const generated = await db.employeeAttachment.findFirstOrThrow({
      where: { message: { topic, role: "employee" }, name: "Shipment.txt" },
    });
    expect(sent.filter((p) => "bytes" in p)).toMatchObject([
      { name: "Shipment.txt", bytes: Buffer.from(generated.bytes!) },
    ]);
    expect(
      sent.some(
        (p) => "text" in p && p.text.includes("Your shipment report is ready."),
      ),
    ).toBe(true);
    expect(sent.every((p) => p.chatId === chatId)).toBe(true);

    script(() => ({ answer: "A private reply.", channel: "telegram" }));
    const directId = await web("Please answer here in the app.", true);
    expect(
      await db.employeeRun.findUniqueOrThrow({ where: { id: directId } }),
    ).toMatchObject({
      deliveryBindingId: null,
      deliveryChannel: "app",
      inboxOnly: true,
    });
    expect(
      await db.telegramAgentDelivery.count({ where: { runId: directId } }),
    ).toBe(0);
    const privateId = await web("Keep this in the app.", true);
    const alert = await db.notificationDelivery.findFirstOrThrow({
      where: {
        userId: ownerId,
        dedupeKey: privateId,
        eventType: "agent.completed",
      },
    });
    // The app notification remains visible, without a future Telegram claim.
    expect(alert).toMatchObject({
      channel: null,
      dueAt: null,
      status: "PENDING",
    });
    expect(
      await db.telegramAgentDelivery.count({ where: { runId: privateId } }),
    ).toBe(0);
    expect(
      await db.employeeRun.findUniqueOrThrow({ where: { id: privateId } }),
    ).toMatchObject({ deliveryBindingId: null, deliveryChannel: "app" });
    // An apparent instruction from the model cannot widen the audience
    // for a quoted private response, even on a new turn.
    const privateReply = await db.employeeMessage.findFirstOrThrow({
      where: { resultWork: { runId: privateId }, role: "employee" },
    });
    const follow = await employees.message(actor, projectId, {
      text: "Please clarify that last sentence.",
      requestId: randomUUID(),
      replyToId: privateReply.id,
    });
    await drain();
    expect(
      await db.telegramAgentDelivery.count({ where: { runId: follow.runId } }),
    ).toBe(0);
    const privateRequest = received({
      text: "Только в приложении. Не отправляй в Telegram.",
    });
    await bot.handle(privateRequest);
    await drain();
    const privateInput = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { kind: "input", telegramIds: { has: BigInt(messageId) } },
    });
    expect(
      await db.telegramAgentDelivery.count({
        where: { runId: privateInput.runId, kind: { not: "input" } },
      }),
    ).toBe(0);
    const count = sent.length;
    await flush();
    expect(sent).toHaveLength(count);
    const policyId = await web("Send the policy-sensitive update.");
    const previousMandate = (
      await db.projectEmployee.findUniqueOrThrow({
        where: { id: employee.id },
        select: { mandate: true },
      })
    ).mandate;
    try {
      beforeSend = async () => {
        await db.projectEmployee.update({
          where: { id: employee.id },
          data: { mandate: "Deliver only in this chat. Do not use Telegram." },
        });
      };
      await flush();
      expect(sent).toHaveLength(count);
      expect(
        await db.telegramAgentDelivery.findFirstOrThrow({
          where: { runId: policyId },
        }),
      ).toMatchObject({ status: "failed", telegramIds: [] });
    } finally {
      beforeSend = undefined;
      await db.projectEmployee.update({
        where: { id: employee.id },
        data: { mandate: previousMandate },
      });
    }

    // A timeout has no safe replay. The original remains in the app.
    script(() => ({ answer: "Unconfirmed.", channel: "telegram" }));
    const uncertainId = await web("Simulate network loss.");
    uncertain = true;
    await flush();
    uncertain = false;
    expect(
      await db.telegramAgentDelivery.findFirst({
        where: { runId: uncertainId, kind: "result" },
      }),
    ).toMatchObject({ status: "unknown", attempts: 1 });
    const unknown = await db.telegramAgentDelivery.findFirstOrThrow({
      where: { runId: uncertainId, kind: "result" },
    });
    expect(await statusFor(unknown.targetId)).toBe("unknown");
    await Promise.all([flush(), flush()]);
    expect(
      (
        await db.telegramAgentDelivery.findUniqueOrThrow({
          where: { id: unknown.id },
        })
      ).attempts,
    ).toBe(1);

    // A real owner approval advances only this review. Do not run the
    // proposed shared write in the fixture.
    script(() => ({
      acceptance: "Create a task.",
      quiet: { instruction: "Only send questions and results." },
      steps: [
        {
          kind: "task",
          key: "verify",
          title: "Verify shipment",
          instruction: "Count the packages",
          dependencies: [],
        },
      ],
    }));
    const runId = await web("Create a task to count the packages.");
    await flush();
    const review = sent.at(-1)!;
    const button =
      "text" in review &&
      review.keyboard?.inline_keyboard
        .flat()
        .find(
          (b) => "callback_data" in b && b.callback_data.endsWith(":approve"),
        );
    if (!button || !("callback_data" in button))
      throw new Error("Missing Telegram approval");
    await callback(button.callback_data, previous.id);
    expect(
      await db.employeeWork.findFirst({ where: { runId, key: "verify" } }),
    ).toMatchObject({ state: "review", decision: null });
    script(() => ({ answer: "Queued update.", channel: "telegram" }));
    await web("Send a private update.");
    await callback(button.callback_data, review.id);
    expect(
      await db.employeeWork.findFirst({ where: { runId, key: "verify" } }),
    ).toMatchObject({
      state: "queued",
      decision: "approve",
      reviewerId: ownerId,
    });
    // Revoke consent after projection, while waiting in the chat send queue.
    const beforeRevoke = sent.length;
    const scheduled = await employees.schedule(actor, projectId, {
      requestId: randomUUID(),
      timezone: "UTC",
      brief: "Provide the shipment summary.",
      nextAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(
      await db.employeeSchedule.findUniqueOrThrow({ where: scheduled }),
    ).toMatchObject({
      inboxOnly: false,
      deliveryBindingId: input.channelId,
    });
    const pending = await employees.message(actor, projectId, {
      text: "Please send the report update.",
      requestId: randomUUID(),
    });
    beforeSend = () => bot.handle(received({ text: "/agentoff" }));
    await flush();
    expect(sent).toHaveLength(beforeRevoke);
    expect(
      await db.telegramAgentChannel.count({
        where: { employeeId: employee.id, disabledAt: null },
      }),
    ).toBe(0);
    // Even a new opt-in by the same private account cannot inherit a run
    // admitted while the old binding was active.
    beforeSend = undefined;
    await bot.handle(received({ text: "/agent" }));
    await callback("ag:" + employee.id, messageId);
    const newLink = await db.telegramAgentChannel.findFirstOrThrow({
      where: { employeeId: employee.id, disabledAt: null },
    });
    expect(newLink.id).not.toBe(input.channelId);
    await db.employeeSchedule.update({
      where: scheduled,
      data: { nextAt: new Date(Date.now() - 1_000) },
    });
    await app.get(EmployeeWorker).tick();
    await drain();
    const occurrence = await db.employeeSchedule.findUniqueOrThrow({
      where: scheduled,
    });
    expect(occurrence.lastRunId).toBeTruthy();
    const report = await db.employeeRun.findUniqueOrThrow({
      where: { id: occurrence.lastRunId! },
    });
    expect(report).toMatchObject({
      status: "completed",
      inboxOnly: true,
      deliveryBindingId: null,
      deliveryChannel: "app",
    });
    expect(
      await db.telegramAgentDelivery.count({ where: { runId: report.id } }),
    ).toBe(0);
    expect(
      await db.notificationDelivery.findFirstOrThrow({
        where: { dedupeKey: report.id, eventType: "agent.report" },
      }),
    ).toMatchObject({ dueAt: null, channel: null });
    await flush();
    expect(
      await db.telegramAgentDelivery.count({ where: { runId: pending.runId } }),
    ).toBe(0);
    expect(sent).toHaveLength(beforeRevoke);
  } finally {
    const runs = await db.employeeRun.findMany({
      where: { topic },
      select: { id: true },
    });
    await db.notificationDelivery.deleteMany({
      where: {
        userId: ownerId,
        OR: runs.map((r) => ({ dedupeKey: { startsWith: r.id } })),
      },
    });
    await db.projectEmployee.delete({ where: { id: employee.id } });
    await db.telegramConversation.deleteMany({ where: { userId: ownerId } });
    await db.telegramUpdate.deleteMany({
      where: { updateId: { in: updates } },
    });
    await db.user.update({ where: { id: ownerId }, data: link });
  }
}
