import { HttpException } from "@nestjs/common";
import type { EmployeeIssueReport } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf, type Tx } from "./employee-access";
import { nextRetry } from "./employee-chat";
import { failureCode } from "./employee-failures";
import {
  modelCooldown,
  recordRateLimit,
  reviewRetryAt,
} from "./employee-model-cooldown";
import { EmployeeModelError, type EmployeeModel } from "./employee-model";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import { localIssueOnly, systemIssueStatus } from "./employee-issue-status";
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
      WHERE i."dueAt" <= statement_timestamp() AND i."reportedGeneration" < i.generation
        AND NOT e.paused AND e.revision=r."policyRevision"
        AND r.status NOT IN ('cancelled','superseded','stopping')
      ORDER BY i."dueAt", i."workId" LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    )
    UPDATE "EmployeeIssueReport" i SET attempts=i.attempts+1,
      "dueAt"=statement_timestamp()+interval '3 minutes'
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
  const grants = await employeeAccess(tx, ownerOf(e), e.projectId, true).catch(
    (error: unknown) => {
      if (
        error instanceof HttpException &&
        [403, 404, 409].includes(error.getStatus())
      )
        return;
      throw error;
    },
  );
  if (!grants || (work.kind === "session" && !grants.has("sessions.read")))
    return;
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
  const status = systemIssueStatus(row.reason, row.phase, run.message.language);
  if (!status) return;
  const planner =
    localIssueOnly(row.reason) || claim.attempts >= 3
      ? null
      : (await EmployeeModelCatalog.load(tx)).resolve(e).planner;
  return {
    e,
    run,
    planner,
    status,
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
      previousUpdate: !!row.messageId,
    },
  };
}

class IssueChanged extends Error {}

export async function explainIssue(
  db: PrismaService,
  models: EmployeeModel,
  signal: AbortSignal,
) {
  const claim = await claimIssue(db);
  if (!claim) return false;
  const where = {
    workId: claim.workId,
    generation: claim.generation,
    attempts: claim.attempts,
  };
  const before = await db.$transaction(async (tx) => {
    const state = await currentIssue(tx, claim);
    if (!state) {
      // The work advanced, the retry elapsed or the owner lost access.
      // A later generation can enqueue again. Do not poll a revoked grant.
      await tx.employeeIssueReport.updateMany({ where, data: { dueAt: null } });
      return;
    }
    const ask =
      state.planner &&
      !(await modelCooldown(tx, state.e.id, state.planner.key));
    if (ask)
      await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${state.run.id}`;
    return { ...state, ask };
  });
  if (!before) return false;
  signal.throwIfAborted();
  const matches = (state: Awaited<ReturnType<typeof currentIssue>>) =>
    !!state &&
    state.fence === before.fence &&
    state.planner?.key === before.planner?.key &&
    JSON.stringify(state.context) === JSON.stringify(before.context);
  let output: Awaited<ReturnType<EmployeeModel["explainIssue"]>> | undefined;
  if (before.ask && before.planner) {
    const planner = before.planner;
    try {
      output = await models.explainIssue(
        planner,
        before.context,
        signal,
        async () => {
          const current = await db.$transaction(async (tx) => {
            const issue = await currentIssue(tx, claim);
            if (matches(issue)) return true;
            // Park a revoked or obsolete claim. Repeated failure after a
            // restored grant re-arms the same unreported generation.
            await tx.employeeIssueReport.updateMany({
              where,
              data: { dueAt: issue ? new Date() : null },
            });
            return false;
          });
          if (!current) throw new IssueChanged();
        },
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof IssueChanged) return false;
      if (
        error instanceof EmployeeModelError &&
        error.code === "MODEL_RATE_LIMITED"
      ) {
        await db.$transaction((tx) =>
          recordRateLimit(
            tx,
            before.e.id,
            planner.key,
            reviewRetryAt(error.retryAfterMs),
          ),
        );
      } else if (
        error instanceof EmployeeModelError &&
        error.code === "MODEL_RESPONSE_INVALID" &&
        claim.attempts === 1
      ) {
        // One correction chance. A crash on this or the next claim still
        // leaves an expiring lease and a deterministic, provider-free exit.
        throw error;
      }
    }
  }
  signal.throwIfAborted();
  return db.$transaction(async (tx) => {
    const state = await currentIssue(tx, claim);
    if (!state || !matches(state)) {
      await tx.employeeIssueReport.updateMany({
        where,
        data: { dueAt: state ? new Date() : null },
      });
      return false;
    }
    const { e, run } = state;
    // One immutable message per transition. A later recovery cannot
    // change the meaning of a quote or reaction on the failure notice.
    const key = "attention:" + claim.workId + ":" + claim.generation;
    const changed = await tx.employeeIssueReport.updateMany({
      where: {
        workId: claim.workId,
        generation: claim.generation,
        attempts: claim.attempts,
      },
      data: {
        dueAt: null,
        reportedGeneration: claim.generation,
        inputTokens: { increment: output?.inputTokens ?? 0 },
        outputTokens: { increment: output?.outputTokens ?? 0 },
      },
    });
    if (!changed.count) return false;
    const receipt = await notice(
      tx,
      e,
      run,
      key,
      output?.text ?? state.status,
      output ? "employee" : "system",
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
