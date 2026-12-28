import { randomUUID } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf, type Tx } from "./employee-access";
import { mergeEvidence, readableWork } from "./employee-context-summary";
import { fingerprint } from "./employee-contract";
import { excerpt } from "./employee-conversation";
import { memoryVersion, recallMemories } from "./employee-memory";
import type { EmployeeModel } from "./employee-model";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import { workPreferences } from "./employee-priorities";
import { notice } from "./employee-runs";
import { refsJson, type SourceRef } from "./employee-search";
import { liveStages } from "./employee-stage";

type Claim = { id: string; workspaceId: string; due: Date };

// The scheduled time also fences this optional check. It advances before
// inference, so a crash or a lost call cannot create a hot loop. Work claims,
// retries and completion never depend on a report being generated.
async function claimDue(db: PrismaService) {
  const [claim] = await db.$queryRaw<Claim[]>`
    WITH due AS (
      SELECT r.id,e."workspaceId"
      FROM "EmployeeRun" r JOIN "EmployeeTopic" t ON t.id=r."topicId"
      JOIN "ProjectEmployee" e ON e.id=t."employeeId"
      WHERE r.pro AND r.lane='work' AND r.status IN ('queued','running')
        AND NOT e.paused AND e.revision=r."policyRevision"
        AND r."createdAt"<=statement_timestamp()-interval '2 hours'
        AND (r."progressDueAt" IS NULL OR r."progressDueAt"<=statement_timestamp())
        AND EXISTS (SELECT 1 FROM "EmployeeWork" w WHERE w."runId"=r.id AND
          ((w.state='leased' AND w."leaseUntil">statement_timestamp())
             OR (w.kind='session' AND w.state='queued' AND w."artifactId" IS NOT NULL)))
      ORDER BY r."progressDueAt" NULLS FIRST,r."createdAt",r.id
      LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE "EmployeeRun" r SET "progressDueAt"=statement_timestamp()+interval '1 hour'
    FROM due WHERE r.id=due.id RETURNING r.id,due."workspaceId",r."progressDueAt" AS due`;
  return claim;
}

async function snapshot(tx: Tx, claim: Claim) {
  await lockWorkspace(tx, claim.workspaceId);
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "EmployeeRun" WHERE id=${claim.id} AND "progressDueAt"=${claim.due}
      AND "progressDueAt">clock_timestamp() AND status IN ('queued','running') FOR UPDATE`;
  if (!locked) return;
  const run = await tx.employeeRun.findUniqueOrThrow({
    where: { id: claim.id },
    include: {
      topic: { include: { employee: true } },
      message: true,
      work: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] },
    },
  });
  const e = run.topic.employee;
  if (
    !run.modelLed ||
    run.lane !== "work" ||
    e.paused ||
    e.revision !== run.policyRevision ||
    e.workspaceId !== claim.workspaceId
  )
    return;
  const grants = await employeeAccess(tx, ownerOf(e), e.projectId, true);
  const { planner } = (await EmployeeModelCatalog.load(tx)).resolve(e);
  if (!planner) return;
  const latest = await tx.employeeMessage.findFirst({
    where: { topicId: run.topicId },
    orderBy: { sequence: "desc" },
    select: { id: true, createdAt: true, role: true },
  });
  if (
    latest &&
    latest.id !== run.messageId &&
    latest.createdAt.getTime() > Date.now() - 30 * 60000
  )
    return;
  const reports = run.work.filter((w) => w.kind === "progress");
  const assigned = run.work.filter(
    (w) => !["route", "plan", "progress", "summary"].includes(w.kind),
  );
  const readable = await readableWork(
    tx,
    e,
    grants,
    [...assigned, ...reports.slice(0, 3)],
    "session_status",
  );
  const visible = assigned.filter((w) => readable(w));
  const getStage = await liveStages(tx, e, grants, visible);
  const states = visible.map((w) => ({ w, status: getStage(w) }));
  if (
    !states.some(
      ({ status }) =>
        status.stage === "in_progress" || status.stage === "in_session",
    )
  )
    return;
  const refs: SourceRef[] = [];
  const memories = await recallMemories(tx, e, run.message.text);
  mergeEvidence(
    refs,
    memories.map((m) => ({
      type: "memory",
      id: m.id,
      version: memoryVersion(m),
    })),
  );
  const previous = reports
    .slice(0, 3)
    .filter((w) => readable(w))
    .map((w) => {
      mergeEvidence(refs, readable(w)!.refs);
      return { at: w.createdAt, text: w.result };
    });
  // Ignore lease renewals, Session polling times and other technical noise.
  const digest = fingerprint(
    states
      .map(({ w, status }) => [
        w.key,
        status.stage,
        status.sessionStatus,
        status.needsOwner,
        status.issue,
        w.state === "done" ? (w.digest ?? w.result) : null,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
  if (reports.some((w) => w.digest === digest)) return;
  const checkpoints = [];
  let room = 24000;
  const ranked = states.sort(
    (a, b) =>
      Number(
        a.status.stage === "queued" ||
          a.status.stage === "waiting_for_dependencies",
      ) -
        Number(
          b.status.stage === "queued" ||
            b.status.stage === "waiting_for_dependencies",
        ) || +b.w.updatedAt - +a.w.updatedAt,
  );
  for (const { w, status } of ranked) {
    const data = {
      title: excerpt(w.title, 160),
      kind: w.kind,
      ...status,
      ...(w.state === "done" && w.result
        ? { finding: excerpt(w.result, 800) }
        : {}),
      ...(w.decision ? { decision: w.decision } : {}),
    };
    const size = JSON.stringify(data).length;
    if (size > room) continue;
    checkpoints.push(data);
    room -= size;
    mergeEvidence(refs, readable(w)!.refs);
  }
  const context = {
    step: "progress",
    employeeName: e.name,
    mandate: e.mandate,
    language: run.message.language,
    timezone: run.message.timezone,
    message: run.message.text,
    startedAt: run.createdAt,
    now: new Date(),
    workPreferences: workPreferences(e.priorities),
    memories,
    previous,
    checkpoints,
    partial: checkpoints.length < assigned.length,
  };
  const version = fingerprint([
    run.revision,
    e.revision,
    planner.key,
    latest?.id,
    digest,
    // Polling can change checkpoint order without changing any evidence.
    [...refs].sort(
      (a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id),
    ),
    assigned.map((w) => [
      w.id,
      w.title,
      w.artifactId,
      ...(w.kind === "session" && w.artifactId ? [] : [w.fence, w.state]),
    ]),
  ]);
  return { run, e, planner, context, refs, digest, version };
}

export async function checkLongRunningWork(
  db: PrismaService,
  models: EmployeeModel,
  signal: AbortSignal,
) {
  const claim = await claimDue(db);
  if (!claim) return false;
  const before = await db.$transaction(
    async (tx) => {
      const state = await snapshot(tx, claim);
      if (state)
        await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${claim.id}`;
      return state;
    },
    { timeout: 15000 },
  );
  if (!before) return false;
  signal.throwIfAborted();
  const output = await models.reviewProgress(
    before.planner,
    before.context,
    signal,
  );
  signal.throwIfAborted();
  return db.$transaction(
    async (tx) => {
      const current = await snapshot(tx, claim);
      if (!current || current.version !== before.version || signal.aborted)
        return false;
      const { run, e, refs, digest } = current;
      const { minutes, update } = output.value;
      await tx.$executeRaw`UPDATE "EmployeeRun" SET "progressDueAt"=statement_timestamp() + ${minutes} * interval '1 minute' WHERE id=${claim.id}`;
      if (
        !update ||
        run.work.some(
          (w) =>
            w.kind === "progress" &&
            w.result &&
            excerpt(w.result, 501).toLowerCase() ===
              excerpt(update, 501).toLowerCase(),
        )
      )
        return false;
      const id = randomUUID();
      await tx.employeeWork.create({
        data: {
          id,
          runId: run.id,
          key: "_progress_" + id,
          kind: "progress",
          state: "done",
          title: "Progress update",
          instruction: "",
          result: update,
          sourceRefs: refsJson(refs),
          digest,
          model: current.planner.key,
          inputTokens: output.inputTokens,
          outputTokens: output.outputTokens,
          attempts: 1,
        },
      });
      await notice(tx, e, run, "progress:" + id, "", "employee", id);
      return true;
    },
    { timeout: 15000 },
  );
}
