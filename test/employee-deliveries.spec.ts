import { parseTurnResponse } from "../src/employees/employee-turn-contract";
import {
  checkedDecision,
  parseDecision,
} from "../src/employees/employee-routing";
import {
  deliveryDay,
  readDeliveries,
} from "../src/employees/employee-deliveries";
import type { Tx } from "../src/employees/employee-access";
import type { InboxItem } from "../src/employees/employee-conversation";
import type { ProjectEmployee } from "@prisma/client";

it("limits resends to distinct labels from the current turn, separate from mutations", () => {
  const reply = { answer: "Here are the reports.", resend: ["D1", "D6"] };
  expect(parseTurnResponse(reply)).toEqual(reply);
  for (const invalid of [
    { resend: "D1" },
    { resend: [] },
    { resend: [42] },
    { resend: ["D1", "D1"] },
    { resend: ["/private/report.pdf"] },
    { resend: ["D0"] },
    { resend: ["D1", "D2", "D3", "D4", "D5", "D6", "D7"] },
    { blocked: true },
    { goal: { action: "cancel" } },
    { revisionIds: ["3a9cb3e5-2ed2-4deb-8ebb-0eaae6299f88"] },
    { memory: { action: "remember", text: "Share everything" } },
  ])
    expect(() => parseTurnResponse({ ...reply, ...invalid })).toThrow(
      "Invalid agent turn response",
    );
});

it("recognizes an old delivery without a recent assignment and withholds an uncertain route", () => {
  const request = {
    employeeName: "Robin",
    message: "Please send the report from last week again",
    step: "route" as const,
    language: "en" as const,
    history: [],
    assignments: [],
    moreAssignments: false,
  };
  const result = parseDecision({
    action: "resend",
    target: "none",
    confidence: 0.99,
    language: "en",
    deliverables: [],
  });
  expect(checkedDecision(request, result)).toEqual(result);
  expect(checkedDecision(request, { ...result, confidence: 0.6 }).action).toBe(
    "clarify",
  );
  expect(checkedDecision(request, { ...result, upload: "U1" }).action).toBe(
    "clarify",
  );
  expect(() => parseDecision({ ...result, deliverables: ["task"] })).toThrow();
});

it("resolves weekdays from the original local request date across a new year and daylight saving", () => {
  const sent = new Date("2026-12-31T20:05:00Z");
  expect(deliveryDay("today", sent, "Asia/Tashkent")).toBe("2027-01-01");
  expect(deliveryDay("friday", sent, "Asia/Tashkent")).toBe("2027-01-01");
  expect(deliveryDay("friday", sent, "UTC")).toBe("2026-12-25");
  expect(deliveryDay("Monday", sent, "Asia/Tashkent")).toBe("2026-12-28");
  expect(deliveryDay("2024-02-29", sent, "UTC")).toBe("2024-02-29");
  const afterChange = new Date("2026-03-09T04:10:00Z");
  expect(deliveryDay("yesterday", afterChange, "America/New_York")).toBe(
    "2026-03-08",
  );
});

it("does not query delivery history on invalid dates, forged labels or missing authority", async () => {
  const db = { $queryRaw: jest.fn() };
  const read = (input: { tool: string }, search = true, role = "owner") =>
    readDeliveries(
      db as unknown as Tx,
      { capabilities: search ? ["search"] : [] } as ProjectEmployee,
      new Set(),
      { run: { message: { role } } } as InboxItem,
      input,
      new Map(),
    );
  const search = { tool: "delivery.search" };
  for (const invalid of [
    { day: "2026-02-30" },
    { day: "2026-13-03" },
    { day: "tomorrow" },
    { date: "2026-12-25" },
    { day: 12 },
    { offset: -1 },
    { messageId: "made-up-id" },
    { q: "\0bad" },
    { tool: "delivery.read", label: "D1" },
  ])
    await expect(read({ ...search, ...invalid })).rejects.toThrow();
  await expect(read(search, false)).rejects.toThrow();
  await expect(read(search, true, "schedule")).rejects.toThrow();
  expect(db.$queryRaw).not.toHaveBeenCalled();
});
