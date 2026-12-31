import type { EmployeeIssueReport } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf, type Tx } from "./employee-access";
import { nextRetry } from "./employee-chat";
import { failureCode } from "./employee-failures";
import type { EmployeeModel } from "./employee-model";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import { notice } from "./employee-runs";

type Claim = EmployeeIssueReport & { workspaceId: string };

// Never hold a transaction while waiting for a provider. A crashed claim
// becomes eligible again. Generation and attempt fence late model responses.
async function claimIssue(db: PrismaService) {
  const [row] = await db.$queryRaw<Claim[]>`
    WITH due AS (
      SELECT i."workId", e."workspaceId" FROM "EmployeeIssueReport" i
      JOIN "EmployeeWork" w ON w.id=i."workId"
      JOIN "EmployeeRun" r ON r.id=w."runId"
      JOIN "EmployeeTopic" t ON t.id=r."topicId"
      JOIN "ProjectEmployee" e ON e.id=t."employeeId"
      WHERE i."dueAt" <= statement_timestamp() AND i.attempts < 3
        AND NOT e.paused AND e.revision=r."policyRevision"
        AND r.status NOT IN ('cancelled','superseded','stopping')
      ORDER BY i."dueAt", i."workId" LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    )
    UPDATE "EmployeeIssueReport" i SET attempts=i.attempts+1,
      "dueAt"=CASE WHEN i.attempts<2 THEN statement_timestamp()+interval '3 minutes' END
    FROM due WHERE i."workId"=due."workId" RETURNING i.*,due."workspaceId"`;
  return row;
}

async function currentIssue(tx: Tx, claim: Claim) {
  await lockWorkspace(tx, claim.workspaceId);
  const row = await tx.employeeIssueReport.findUnique({
    where: { workId: claim.workId },
    include: {
      work: {
        include: {
          run: {
            include: {
              topic: { include: { employee: true } },
              message: {
                select: { language: true, role: true, timezone: true },
              },
            },
          },
        },
      },
    },
  });
  if (
    !row ||
    row.generation !== claim.generation ||
    row.attempts !== claim.attempts
  )
    return;
  const work = row.work;
  const run = work.run;
  const e = run.topic.employee;
  if (
    e.workspaceId !== claim.workspaceId ||
    e.paused ||
    e.revision !== run.policyRevision ||
    run.message.role !== "owner" ||
    !run.modelLed ||
    ["cancelled", "superseded", "stopping"].includes(run.status)
  )
    return;
  const grants = await employeeAccess(tx, ownerOf(e), e.projectId, true);
  if (work.kind === "session" && !grants.has("sessions.read")) return;
  const retry = nextRetry(work, new Date());
  if (
    row.phase === "recovered"
      ? work.state !== "done" || !row.messageId
      : failureCode(work.result) !== row.reason ||
        (row.phase === "delayed"
          ? work.state !== "queued" || !retry
          : work.state !== "blocked")
  )
    return;
  const { planner } = (await EmployeeModelCatalog.load(tx)).resolve(e);
  if (!planner) return;
  return {
    e,
    run,
    planner,
    fence: work.fence,
    // Only operational facts. No prompt, title, tool text or raw error.
    context: {
      step: "issue",
      phase: row.phase,
      reason: row.reason,
      stage: work.kind,
      language: run.message.language,
      timezone: run.message.timezone,
      retryAt: row.phase === "delayed" ? retry : null,
      recordedAt: work.updatedAt,
      editing: !!row.messageId,
    },
  };
}

export async function explainIssue(
  db: PrismaService,
  models: EmployeeModel,
  signal: AbortSignal,
) {
  const claim = await claimIssue(db);
  if (!claim) return false;
  const before = await db.$transaction(async (tx) => {
    const state = await currentIssue(tx, claim);
    if (!state) return;
    await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${state.run.id}`;
    return state;
  });
  if (!before) return false;
  signal.throwIfAborted();
  const output = await models.explainIssue(
    before.planner,
    before.context,
    signal,
  );
  signal.throwIfAborted();
  return db.$transaction(async (tx) => {
    const state = await currentIssue(tx, claim);
    if (
      !state ||
      state.fence !== before.fence ||
      state.planner.key !== before.planner.key ||
      JSON.stringify(state.context) !== JSON.stringify(before.context)
    )
      return false;
    const { e, run } = state;
    const key = "attention:" + claim.workId;
    const changed = await tx.employeeIssueReport.updateMany({
      where: {
        workId: claim.workId,
        generation: claim.generation,
        attempts: claim.attempts,
      },
      data: {
        dueAt: null,
        reportedGeneration: claim.generation,
        inputTokens: { increment: output.inputTokens ?? 0 },
        outputTokens: { increment: output.outputTokens ?? 0 },
      },
    });
    if (!changed.count) return false;
    // Only edit this agent's own operational message in the private inbox.
    // Never mutate an owner's words, review, question, artifact or final reply.
    if (claim.messageId) {
      const edited = await tx.employeeMessage.updateMany({
        where: {
          id: claim.messageId,
          topicId: run.topicId,
          replyToId: run.messageId,
          role: "employee",
          requestKey: run.id + ":" + key,
          resultWorkId: null,
        },
        data: { text: output.text, editRevision: { increment: 1 } },
      });
      return edited.count === 1;
    }
    const receipt = await notice(
      tx,
      e,
      run,
      key,
      output.text,
      "employee",
      undefined,
      "app",
    );
    await tx.employeeIssueReport.update({
      where: { workId: claim.workId },
      data: { messageId: receipt.id },
    });
    return true;
  });
}
