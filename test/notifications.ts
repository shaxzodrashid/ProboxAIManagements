import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { BrowserSessionService } from "../src/browser-sessions/browser-session.service";
import { refreshRun } from "../src/employees/employee-runs";
import { notifyAgentOwner } from "../src/employees/employee-notifications";
import { NotificationDispatcher } from "../src/notifications/notification-dispatcher";
import {
  notificationInbox,
  confirmNotifications,
} from "../src/notifications/notification-inbox";
import type { PrismaService } from "../src/prisma/prisma.service";
import { TelegramService } from "../src/telegram/telegram.service";
import { startInboxGateway } from "./employee-inbox-socket";

export async function verifyNotifications(
  db: PrismaService,
  userId: string,
  peer: string,
  workspaceId: string,
  projectId: string,
) {
  const agent = await db.projectEmployee.findUniqueOrThrow({
    where: { projectId_ownerId: { projectId, ownerId: userId } },
  });
  const gateway = await startInboxGateway(db, userId, workspaceId);
  const { cookie, origin, csrfToken, url } = gateway;
  const base = url + "/api/v1/browser/notifications";
  const headers = { cookie, origin };
  const post = (path: string, ids: string[], csrf = csrfToken) =>
    fetch(base + "/" + path, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({ ids }),
    });
  const topic = await db.employeeTopic.create({
    data: { employeeId: agent.id, title: "Private brief" },
  });
  const telegram = new TelegramService();
  const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
  Object.defineProperty(telegram, "bot", { value: { api: { sendMessage } } });
  const dispatcher = () =>
    new NotificationDispatcher(
      db,
      telegram,
      gateway.app.get(BrowserSessionService),
    );
  const actor = { id: userId, workspaceId };
  const deliveries = db.notificationDelivery;
  const due = (id: string) =>
    deliveries.update({ where: { id }, data: { dueAt: new Date(0) } });
  const item = (id: string) => deliveries.findUniqueOrThrow({ where: { id } });
  const createdRuns: string[] = [];
  const create = async (state: string, lane = "work") => {
    const message = await db.employeeMessage.create({
      data: {
        topicId: topic.id,
        requestKey: randomUUID(),
        text: "Confidential input",
        role: "schedule",
        language: "uz",
        authorName: "Private owner",
      },
    });
    const run = await db.employeeRun.create({
      data: {
        topicId: topic.id,
        lane,
        messageId: message.id,
        initiativeId: randomUUID(),
        revision: 1,
        policyRevision: agent.revision,
        limit: 0,
        work: {
          create: {
            key: "check",
            kind: state === "review" ? "question" : "task_check",
            state,
            title: "Confidential details",
            instruction: "Confidential prompt",
          },
        },
      },
    });
    createdRuns.push(run.id);
    await db.$transaction((tx) => refreshRun(tx, agent, run));
    return run;
  };
  let socket: WebSocket | undefined;
  try {
    expect((await fetch(base)).status).toBe(401);
    expect((await post("displayed", [randomUUID()], "wrong")).status).toBe(403);
    expect((await post("read", [])).status).toBe(400);
    expect((await post("read", ["bad"])).status).toBe(400);
    const issued = await post("socket-ticket", []);
    expect(issued.status).toBe(200);
    const { ticket } = (await issued.json()) as { ticket: string };
    socket = new WebSocket(
      url.replace("http:", "ws:") + "/api/v1/browser/employee/socket",
      { origin },
    );
    await once(socket, "open");
    const next = async () =>
      JSON.parse(
        (
          await once(socket!, "message", { signal: AbortSignal.timeout(5000) })
        )[0].toString(),
      );
    const ready = next();
    socket.send(ticket);
    expect(await ready).toEqual({ type: "ready" });
    const rolledBack = randomUUID();
    await expect(
      db.$transaction(async (tx) => {
        await notifyAgentOwner(
          tx,
          agent,
          { id: rolledBack, inboxOnly: false },
          "agent.completed",
        );
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await deliveries.count({ where: { dedupeKey: rolledBack } })).toBe(
      0,
    );
    const changed = next();
    const run = await create("done");
    expect(await changed).toEqual({ type: "changed" });
    await db.$transaction((tx) =>
      notifyAgentOwner(tx, agent, run, "agent.report"),
    );
    await create("done", "chat");
    const response = await fetch(base + "?locale=ru", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const inbox = (await response.json()) as Awaited<
      ReturnType<typeof notificationInbox>
    >;
    expect(inbox.items).toHaveLength(1);
    expect(JSON.stringify(inbox)).not.toMatch(
      /Confidential|Private|telegramChatId|payload/,
    );
    const first = inbox.items[0]!;
    expect(first).toMatchObject({
      eventType: "agent.report",
      pending: true,
      readAt: null,
      title: "Отчёт по расписанию готов",
      subject: agent.name,
      context: "Test Project",
      path: "/projects/" + projectId + "/employee?message=" + run.messageId,
    });
    expect(
      (await notificationInbox(db, { id: peer, workspaceId }, "en")).items,
    ).toEqual([]);
    expect(
      (
        await notificationInbox(
          db,
          { id: userId, workspaceId: randomUUID() },
          "en",
        )
      ).items,
    ).toEqual([]);
    await confirmNotifications(db, { id: peer, workspaceId }, [first.id], true);
    expect((await item(first.id)).status).toBe("PENDING");
    expect(await dispatcher().deliverOne()).toBe(false);
    expect((await post("displayed", [first.id])).status).toBe(204);
    expect((await post("displayed", [first.id])).status).toBe(204);
    expect(await item(first.id)).toMatchObject({
      status: "SENT",
      channel: "web",
      readAt: null,
      attempts: 0,
    });
    expect((await post("read", [first.id])).status).toBe(204);
    expect((await item(first.id)).readAt).toBeInstanceOf(Date);
    expect(
      (await db.browserSession.findUniqueOrThrow({ where: { id: gateway.id } }))
        .idleExpiresAt,
    ).toEqual(gateway.expiresAt);
    const newest = async () =>
      (await notificationInbox(db, actor, "en")).items[0]!;
    await create("blocked");
    const blocked = await newest();
    expect(blocked.eventType).toBe("agent.blocked");
    await due(blocked.id);
    await dispatcher().deliverOne();
    expect(await item(blocked.id)).toMatchObject({
      status: "FAILED",
      failureCode: "TELEGRAM_UNLINKED",
    });
    expect(sendMessage).not.toHaveBeenCalled();
    await db.user.update({
      where: { id: userId },
      data: {
        telegramUserId: 123456n,
        telegramChatId: 123456n,
        verifiedAt: new Date(),
      },
    });
    // The mandate can be narrowed after an ordinary notification has
    // become due. Keep the web inbox usable and never call Telegram.
    await create("done");
    const privateAlert = await newest();
    await due(privateAlert.id);
    try {
      await db.projectEmployee.update({
        where: { id: agent.id },
        data: { mandate: "Faqat shu yerga yuboring." },
      });
      expect(await dispatcher().deliverOne()).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
      expect((await newest()).id).toBe(privateAlert.id);
      expect(await item(privateAlert.id)).toMatchObject({
        channel: null,
        dueAt: null,
        status: "PENDING",
      });
      await post("displayed", [privateAlert.id]);
      expect(await item(privateAlert.id)).toMatchObject({
        channel: "web",
        status: "SENT",
      });
    } finally {
      await db.projectEmployee.update({
        where: { id: agent.id },
        data: { mandate: agent.mandate },
      });
    }
    await create("done");
    const changedInQueue = await newest();
    await due(changedInQueue.id);
    const original = telegram.sendNotification.bind(telegram);
    const pending = jest
      .spyOn(telegram, "sendNotification")
      .mockImplementationOnce(async (...args) => {
        await db.projectEmployee.update({
          where: { id: agent.id },
          data: { mandate: "Только в приложении." },
        });
        return original(...args);
      });
    try {
      expect(await dispatcher().deliverOne()).toBe(true);
      expect(pending).toHaveBeenCalledTimes(1);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(await item(changedInQueue.id)).toMatchObject({
        channel: null,
        dueAt: null,
        status: "PENDING",
      });
      await post("displayed", [changedInQueue.id]);
    } finally {
      pending.mockRestore();
      await db.projectEmployee.update({
        where: { id: agent.id },
        data: { mandate: agent.mandate },
      });
    }
    const question = await create("review");
    const decision = await newest();
    expect(decision.eventType).toBe("agent.question");
    await due(decision.id);
    await Promise.all([dispatcher().deliverOne(), dispatcher().deliverOne()]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "123456",
      "ProboxAI · Agentingizda savol bor",
      {
        link_preview_options: { is_disabled: true },
        reply_markup: {
          inline_keyboard: [
            [{ text: "ProboxAI’da ochish", url: origin + decision.path }],
          ],
        },
      },
    );
    expect(await item(decision.id)).toMatchObject({
      status: "SENT",
      channel: "telegram",
      readAt: null,
      attempts: 1,
    });
    await post("displayed", [decision.id]);
    expect((await item(decision.id)).channel).toBe("telegram");
    await db.employeeWork.updateMany({
      where: { runId: question.id },
      data: { state: "done" },
    });
    expect((await newest()).id).not.toBe(decision.id);
    await create("done");
    const limited = await newest();
    await due(limited.id);
    sendMessage.mockRejectedValueOnce({
      error_code: 429,
      parameters: { retry_after: 30 },
    });
    await dispatcher().deliverOne();
    expect(await item(limited.id)).toMatchObject({
      channel: null,
      status: "PENDING",
      attempts: 1,
    });
    expect(await dispatcher().deliverOne()).toBe(false);
    await due(limited.id);
    sendMessage.mockRejectedValueOnce(new Error("unconfirmed"));
    await dispatcher().deliverOne();
    expect(await item(limited.id)).toMatchObject({
      status: "FAILED",
      failureCode: "OUTCOME_UNKNOWN",
      attempts: 2,
    });
    // A user opening this entry while the preceding bot send cools down
    // must still suppress the actual API call.
    await create("done");
    const queued = await newest();
    await due(queued.id);
    const send = telegram.sendNotification.bind(telegram);
    const started = jest
      .spyOn(telegram, "sendNotification")
      .mockImplementationOnce(async (...args) => {
        await post("read", [queued.id]);
        return send(...args);
      });
    await dispatcher().deliverOne();
    expect(started).toHaveBeenCalledTimes(1);
    started.mockRestore();
    expect(await item(queued.id)).toMatchObject({
      failureCode: "NO_LONGER_APPLICABLE",
      readAt: expect.any(Date),
    });
    expect(sendMessage).toHaveBeenCalledTimes(3);
    await create("done");
    const revoked = await newest();
    await due(revoked.id);
    const member = await db.projectMember.delete({
      where: { projectId_userId: { projectId, userId } },
    });
    try {
      expect((await notificationInbox(db, actor, "en")).items).toEqual([]);
      await dispatcher().deliverOne();
      expect(await item(revoked.id)).toMatchObject({
        status: "FAILED",
        failureCode: "NO_LONGER_APPLICABLE",
      });
      expect(sendMessage).toHaveBeenCalledTimes(3);
    } finally {
      await db.projectMember.create({ data: member });
    }
  } finally {
    socket?.terminate();
    await deliveries.deleteMany({
      where: {
        userId,
        OR: createdRuns.map((id) => ({
          payload: { path: ["runId"], equals: id },
        })),
      },
    });
    await db.employeeTopic.delete({ where: { id: topic.id } });
    await db.user.update({
      where: { id: userId },
      data: { telegramChatId: null, telegramUserId: null, verifiedAt: null },
    });
    await gateway.close();
  }
}
