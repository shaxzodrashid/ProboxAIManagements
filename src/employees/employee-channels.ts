import type { EmployeeRun, ProjectEmployee } from "@prisma/client";
import { unavailable, type Tx } from "./employee-access";
import { appOnly } from "./employee-channel-contract";

export type DeliveryScope = Pick<
  EmployeeRun,
  "deliveryBindingId" | "inboxOnly"
>;

// A scheduled occurrence, revision or reply may narrow the original
// audience. It cannot turn an old opt-in into consent for a new link.
export async function deliveryScope(
  tx: Tx,
  employee: Pick<ProjectEmployee, "id" | "mandate">,
  text: string,
  parents: readonly DeliveryScope[] = [],
): Promise<DeliveryScope> {
  const restricted = { deliveryBindingId: null, inboxOnly: true };
  if (
    appOnly(text) ||
    appOnly(employee.mandate) ||
    parents.some((r) => r.inboxOnly)
  )
    return restricted;
  const binding = (await activeAgentChannel(tx, employee.id))?.id ?? null;
  if (parents.some((r) => r.deliveryBindingId !== binding)) return restricted;
  return { deliveryBindingId: binding, inboxOnly: false };
}

// Only the server can choose a destination account. A new link, even to the
// same Telegram ID, requires a fresh opt-in and never inherits old deliveries.
export async function activeAgentChannel(
  tx: Tx,
  employeeId: string,
  runId?: string,
) {
  const [channel] = await tx.$queryRaw<
    { id: string; chatId: bigint; mandate: string }[]
  >`
    SELECT c.id,c."chatId",e.mandate FROM "TelegramAgentChannel" c
    JOIN "ProjectEmployee" e ON e.id=c."employeeId"
    JOIN "User" u ON u.id=e."ownerId" AND u."workspaceId"=e."workspaceId"
    WHERE e.id=${employeeId} AND c."disabledAt" IS NULL AND u.status='OPEN'
      AND u."verifiedAt"=c."verifiedAt" AND u."telegramChatId"=c."chatId"
      AND u."telegramUserId"=c."chatId"
      AND (${runId ?? null}::text IS NULL OR EXISTS (
        SELECT 1 FROM "EmployeeRun" r JOIN "EmployeeTopic" t ON r."topicId"=t.id
        WHERE r.id=${runId ?? null} AND t."employeeId"=e.id AND r."deliveryBindingId"=c.id AND NOT r."inboxOnly"
      ))
      AND NOT EXISTS (
        SELECT 1 FROM "TelegramAgentDelivery" d WHERE d."runId"=${runId ?? null}
          AND d.kind='input' AND d."channelId"<>c.id
      )`;
  if (!channel || (runId && appOnly(channel.mandate))) return;
  return { id: channel.id, chatId: channel.chatId };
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
