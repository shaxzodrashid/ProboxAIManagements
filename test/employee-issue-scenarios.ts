import { failureReasons } from "../src/employees/employee-failures";
import { systemIssueStatus } from "../src/employees/employee-issue-status";
import { reportFailure } from "../src/employees/employee-runs";
import { nextRetry } from "../src/employees/employee-chat";
import type { PrismaService } from "../src/prisma/prisma.service";

// Run the entire code matrix through generation fencing and the PostgreSQL
// recovery trigger. Simulate a worker lost on its second claim. The next
// claim must use the system fallback without calling a provider.
export async function replayIssueTransitions(
  db: PrismaService,
  claim: () => Promise<boolean>,
  runId: string,
  language: string,
) {
  const step = await db.employeeWork.findFirstOrThrow({
    where: { runId, key: "permit" },
    include: { run: { include: { topic: { include: { employee: true } } } } },
  });
  const run = step.run;
  const employee = run.topic.employee;
  const where = { workId: step.id };
  await db.employeeMessage.update({
    where: { id: run.messageId },
    data: { language },
  });
  let generation = 0;
  const timings = { explanation: [] as number[], recovery: [] as number[] };
  const recover = async (reason: string, phase: string) => {
    const start = performance.now();
    await db.employeeIssueReport.update({
      where,
      data: { dueAt: new Date(0), attempts: 2 },
    });
    expect(await claim()).toBe(true);
    timings[phase === "recovered" ? "recovery" : "explanation"].push(
      performance.now() - start,
    );
    const receipt = await db.employeeIssueReport.findUniqueOrThrow({ where });
    generation++;
    expect(receipt).toMatchObject({
      generation,
      reportedGeneration: generation,
      phase,
      reason,
      dueAt: null,
      attempts: 3,
    });
    expect(
      await db.employeeMessage.findUniqueOrThrow({
        where: { id: receipt.messageId! },
      }),
    ).toMatchObject({
      role: "system",
      authorName: "ProboxAI",
      replyToId: run.messageId,
      topicId: run.topicId,
      text: systemIssueStatus(reason, phase, language),
      telegramStatus: null,
      requestKey: run.id + ":attention:" + step.id + ":" + generation,
    });
  };
  for (const reason of failureReasons) {
    const dueAt = new Date(Date.now() + 60000);
    const delayed = !!nextRetry({ result: reason, dueAt }, new Date());
    for (const phase of delayed ? ["delayed", "blocked"] : ["blocked"]) {
      const current = await db.employeeWork.update({
        where: { id: step.id },
        data: {
          state: phase === "delayed" ? "queued" : "blocked",
          leaseUntil: null,
          result: reason,
          dueAt,
        },
      });
      const enqueue = () =>
        reportFailure(db, employee, run, current, phase === "delayed");
      await Promise.all([enqueue(), enqueue()]);
      if (["OWNER_DECLINED", "AUTO_DENIED"].includes(reason)) {
        expect(
          (await db.employeeIssueReport.findUnique({ where }))?.generation ?? 0,
        ).toBe(generation);
        continue;
      }
      await recover(reason, phase);
      await enqueue();
      expect(
        (await db.employeeIssueReport.findUniqueOrThrow({ where })).dueAt,
      ).toBeNull();
    }
    if (["OWNER_DECLINED", "AUTO_DENIED"].includes(reason)) continue;
    await db.employeeWork.update({
      where: { id: step.id },
      data: { state: "done", result: "private success data" },
    });
    await recover(reason, "recovered");
  }
  expect(
    await db.employeeMessage.count({
      where: {
        role: "system",
        replyToId: run.messageId,
        requestKey: { startsWith: run.id + ":attention:" },
      },
    }),
  ).toBe(generation);
  if (process.env.EMPLOYEE_REPLAY_REPORT)
    for (const [phase, values] of Object.entries(timings)) {
      values.sort((a, b) => a - b);
      console.info("Failure and recovery notices (ms)", {
        language,
        phase,
        receipts: values.length,
        p50: Math.round(values[Math.ceil(values.length * 0.5) - 1]!),
        p95: Math.round(values[Math.ceil(values.length * 0.95) - 1]!),
      });
    }
}
