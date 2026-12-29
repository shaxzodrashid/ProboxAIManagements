import type { EmployeeRun, ProjectEmployee } from "@prisma/client";
import { unavailable, type Tx } from "./employee-access";

// Only the server can choose a destination account. A new link, even to the
// same Telegram ID, requires a fresh opt-in and never inherits old deliveries.
export async function activeAgentChannel(
  tx: Tx,
  employeeId: string,
  runId?: string,
) {
  const [channel] = await tx.$queryRaw<{ id: string; chatId: bigint }[]>`
    SELECT c.id,c."chatId" FROM "TelegramAgentChannel" c
    JOIN "ProjectEmployee" e ON e.id=c."employeeId"
    JOIN "User" u ON u.id=e."ownerId" AND u."workspaceId"=e."workspaceId"
    WHERE e.id=${employeeId} AND c."disabledAt" IS NULL AND u.status='OPEN'
      AND u."verifiedAt"=c."verifiedAt" AND u."telegramChatId"=c."chatId"
      AND u."telegramUserId"=c."chatId"
      AND NOT EXISTS (
        SELECT 1 FROM "TelegramAgentDelivery" d WHERE d."runId"=${runId ?? null}
          AND d.kind='input' AND d."channelId"<>c.id
      )`;
  return channel;
}

export async function agentDeliveryOptions(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
) {
  const channel = await activeAgentChannel(tx, e.id, run.id);
  const input =
    channel &&
    (await tx.telegramAgentDelivery.findFirst({
      where: { runId: run.id, kind: "input", channelId: channel.id },
      select: { id: true },
    }));
  return {
    available: channel ? ["app", "telegram"] : ["app"],
    preferred: channel ? run.deliveryChannel : "app",
    origin: input ? "telegram" : "app",
  };
}

export type AgentInput = {
  channelId: string;
  chatId: bigint;
  messageIds: number[];
};
export type AgentLink = Pick<AgentInput, "channelId" | "chatId">;
export async function requireAgentLink(
  tx: Tx,
  e: ProjectEmployee,
  link: AgentLink,
) {
  const channel = await activeAgentChannel(tx, e.id);
  if (
    !channel ||
    channel.id !== link.channelId ||
    channel.chatId !== link.chatId
  )
    throw unavailable();
}
export async function recordAgentInput(
  tx: Tx,
  e: ProjectEmployee,
  input: AgentInput,
  receipt: { runId: string; messageId: string; revision: number },
) {
  await requireAgentLink(tx, e, input);
  await tx.telegramAgentDelivery.createMany({
    data: [
      {
        channelId: input.channelId,
        runId: receipt.runId,
        revision: receipt.revision,
        kind: "input",
        key: "input:" + receipt.messageId,
        targetId: receipt.messageId,
        telegramIds: input.messageIds.map(BigInt),
        status: "sent",
      },
    ],
    skipDuplicates: true,
  });
}

export async function queueAgentMessage(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  messageId: string,
  kind: "message" | "result" | "reaction" | "progress",
) {
  const channel = await activeAgentChannel(tx, e.id, run.id);
  if (!channel) return;
  // A final answer may select Telegram after the worker already attached
  // its deliverables in the app. Reuse only this assignment's file receipts.
  const files =
    kind === "result"
      ? await tx.employeeMessage.findMany({
          where: {
            topicId: run.topicId,
            role: "employee",
            replyToId: run.messageId,
            requestKey: { startsWith: run.id + ":file:" },
            resultWorkId: { not: null },
          },
          select: { id: true },
          orderBy: { sequence: "asc" },
        })
      : [];
  const deliveries = [
    ...files.map((f) => ({ kind: "message", id: f.id })),
    { kind, id: messageId },
  ];
  await tx.telegramAgentDelivery.createMany({
    data: deliveries.map((item) => ({
      kind: item.kind,
      key: item.kind + ":" + item.id,
      targetId: item.id,
      channelId: channel.id,
      runId: run.id,
      revision: run.revision,
    })),
    skipDuplicates: true,
  });
}

export async function queueAgentReview(
  tx: Tx,
  e: ProjectEmployee,
  run: Pick<EmployeeRun, "id" | "revision">,
  kind: "work" | "interaction",
  targetId: string,
  version: number,
) {
  const channel = await activeAgentChannel(tx, e.id, run.id);
  if (!channel) return;
  await tx.telegramAgentDelivery.createMany({
    data: [
      {
        channelId: channel.id,
        runId: run.id,
        revision: run.revision,
        kind,
        targetId,
        version,
        key: [kind, targetId, run.revision, version].join(":"),
      },
    ],
    skipDuplicates: true,
  });
}
