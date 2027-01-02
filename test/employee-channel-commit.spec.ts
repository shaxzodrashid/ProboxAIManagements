import type { ProjectEmployee } from "@prisma/client";
import type { Tx } from "../src/employees/employee-access";
import { agentDeliveryOptions } from "../src/employees/employee-channels";
import type { InboxItem } from "../src/employees/employee-conversation";
import { commitTurn } from "../src/employees/employee-turn-commit";
import type { TurnContext } from "../src/employees/employee-turn-context";
import type { ModelCatalogService } from "../src/sessions/model-catalog.service";

function setup(origin: "app" | "telegram") {
  const binding = { id: "binding", chatId: 15n, mandate: "Prepare reports." };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([binding]),
    telegramAgentDelivery: {
      findFirst: jest
        .fn()
        .mockResolvedValue(origin === "telegram" ? { id: "input" } : null),
      createMany: jest.fn(),
    },
    employeeMessage: {
      upsert: jest.fn().mockResolvedValue({ id: "response" }),
      findMany: jest.fn().mockResolvedValue([{ id: "export" }]),
    },
    employeeWork: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([
          { key: "next", state: "queued", dependencies: [] },
        ]),
      createMany: jest.fn(),
      update: jest.fn(),
    },
    employeeRun: {
      update: jest.fn().mockResolvedValue({ id: "run", lane: "work" }),
    },
  };
  const item = {
    id: "route",
    kind: "route",
    runId: "run",
    dependencies: [],
    run: {
      id: "run",
      revision: 1,
      deliveryChannel: origin,
      messageId: "brief",
    },
  } as unknown as InboxItem;
  const agent = { id: "agent", capabilities: ["analysis"] } as ProjectEmployee;
  const db = tx as unknown as Tx;
  return {
    tx,
    async commit(response: Parameters<typeof commitTurn>[8]) {
      const delivery = await agentDeliveryOptions(db, agent, item.run);
      await commitTurn(
        db,
        agent,
        item,
        new Set(),
        {} as ModelCatalogService,
        { delivery } as TurnContext,
        [],
        new Map(),
        response,
        [],
      );
      return delivery;
    },
  };
}

it("chooses Telegram before scheduling work that will publish a file", async () => {
  const { tx, commit } = setup("app");
  const delivery = await commit({
    channel: "telegram",
    steps: [
      {
        key: "report",
        title: "Write report",
        kind: "document",
        target: { name: "report.md" },
        instruction: "Summarize the approved results.",
        dependencies: [],
      },
    ],
    acceptance: "Send the report.",
  });
  expect(delivery).toEqual({
    origin: "app",
    preferred: "app",
    available: ["app", "telegram"],
  });
  expect(tx.employeeRun.update).toHaveBeenCalledWith({
    where: { id: "run" },
    data: { lane: "work", deliveryChannel: "telegram" },
  });
  expect(tx.telegramAgentDelivery.createMany).not.toHaveBeenCalled();
});

it("queues verified file receipts before a Telegram reply and never copies response text into the queue", async () => {
  const { tx, commit } = setup("telegram");
  const delivery = await commit({ answer: "The report is ready." });
  expect(delivery).toEqual({
    origin: "telegram",
    preferred: "telegram",
    available: ["app", "telegram"],
  });
  expect(
    tx.telegramAgentDelivery.createMany.mock.calls[0]?.[0].data,
  ).toMatchObject([
    { kind: "message", targetId: "export", channelId: "binding" },
    { kind: "result", targetId: "response", channelId: "binding" },
  ]);
  expect(
    JSON.stringify(tx.telegramAgentDelivery.createMany.mock.calls),
  ).not.toContain("The report is ready.");
});

it("keeps an explicit app reply private and rechecks a revoked link at commit", async () => {
  const app = setup("telegram");
  await app.commit({ channel: "app", answer: "Private answer." });
  expect(app.tx.telegramAgentDelivery.createMany).not.toHaveBeenCalled();
  const revoked = setup("app");
  revoked.tx.$queryRaw
    .mockResolvedValueOnce([
      { id: "binding", chatId: 15n, mandate: "Prepare reports." },
    ])
    .mockResolvedValue([]);
  await revoked.commit({
    channel: "telegram",
    answer: "Keep this in the app.",
  });
  expect(revoked.tx.employeeMessage.upsert).toHaveBeenCalledTimes(1);
  expect(revoked.tx.telegramAgentDelivery.createMany).not.toHaveBeenCalled();
});
