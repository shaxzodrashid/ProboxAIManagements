import { randomUUID } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf, type Tx } from "./employee-access";
import { agentDeliveryOptions } from "./employee-channels";
import { selectedChannel } from "./employee-channel-contract";
import { mergeEvidence, readableWork } from "./employee-context-summary";
import { fingerprint } from "./employee-contract";
import { excerpt } from "./employee-conversation";
import { postedFiles } from "./employee-deliveries";
import {
  classifyWithFallback,
  decisionMetrics,
  decisionOrder,
  decisionPolicy,
  prepareDecision,
  reserveAlternative,
  type DecisionJob,
} from "./employee-decision-runtime";
import {
  memoryVersion,
  recallMemories,
  savePersonalNotes,
} from "./employee-memory";
import { EmployeeModelError, type EmployeeModel } from "./employee-model";
import {
  modelCooldown,
  recordRateLimit,
  reviewRetryAt,
} from "./employee-model-cooldown";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import { workPreferences } from "./employee-priorities";
import { notice } from "./employee-runs";
import { refsJson, type SourceRef } from "./employee-search";
import { liveStages } from "./employee-stage";
import { shouldSleep, wakeBatch } from "./employee-wake-decision";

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
        AND COALESCE(r."progressDueAt",r."createdAt"+interval '2 hours')<=statement_timestamp()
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
  const catalog = await EmployeeModelCatalog.load(tx);
  const { planner } = catalog.resolve(e);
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
  const posted = await postedFiles(tx, e, grants, run);
  mergeEvidence(refs, posted.refs);
  const memories = await recallMemories(tx, e, run.message.text, [], grants);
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
  const digest = fingerprint([
    ...posted.versions,
    ...states
      .map(({ w, status }) => [
        w.key,
        status.stage,
        status.sessionStatus,
        status.needsOwner,
        status.issue,
        w.state === "done" ? (w.digest ?? w.result) : null,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ]);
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
    allowNotes:
      ["owner", "schedule"].includes(run.message.role) &&
      !run.work.some(
        (w) => (w.target as { readOnly?: boolean } | null)?.readOnly,
      ),
    delivery: await agentDeliveryOptions(tx, e, run),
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
    filesInChat: posted.filesInChat,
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
  return {
    run,
    e,
    grants,
    catalog,
    planner,
    context,
    refs,
    digest,
    version,
    states,
    readable,
  };
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshot>>>;

async function reserveReview(tx: Tx, state: Snapshot) {
  const { run, e, catalog, planner, states, readable } = state;
  if (await modelCooldown(tx, e.id, planner.key)) return;
  const policy = decisionPolicy(e, planner.providerId);
  const anchor = run.work.find(
    (w) => w.kind === "plan" && w.state === "queued",
  );
  let job: DecisionJob | undefined;
  // Restrict the secondary provider to a complete, small, source-free view.
  // Private Session contents, owner text, memories and titles stay out.
  if (
    policy &&
    anchor &&
    !state.context.partial &&
    states.every(
      ({ w, status }) =>
        !status.issue &&
        !status.needsOwner &&
        [
          "completed",
          "in_progress",
          "in_session",
          "queued",
          "waiting_for_dependencies",
          "waiting_until",
        ].includes(status.stage) &&
        (w.state !== "done" ||
          w.kind === "wait" ||
          (w.kind === "subagent" && !!w.result && !readable(w)!.refs.length)),
    )
  ) {
    const batch = wakeBatch(
      states.map(({ w, status }) => ({
        kind: w.kind,
        stage: status.stage,
        ...(w.state === "done" && w.kind === "subagent" && w.result
          ? { finding: w.result }
          : {}),
      })),
    );
    if (
      batch &&
      decisionOrder(policy, catalog.decisionProviders(), batch).length
    ) {
      job = await prepareDecision(
        tx,
        anchor,
        e,
        catalog,
        policy,
        batch,
        "wake",
        fingerprint(["wake-v1", run.id, state.version, policy]),
        "live",
      );
      // A replica already reserved this exact snapshot. A lease renewal or
      // another progress timer must not repeatedly invoke either model.
      if (!job) return;
    }
  }
  // An early worker alarm is only for Decisions. Keep the normal two-hour
  // grace period if scoring is disabled or the evidence isn't eligible.
  if (!job && Date.now() - +run.createdAt < 2 * 3600000) return;
  await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${run.id}`;
  return { state, job };
}

export async function checkLongRunningWork(
  db: PrismaService,
  models: EmployeeModel,
  signal: AbortSignal,
) {
  const claim = await claimDue(db);
  if (!claim) return false;
  const review = await db.$transaction(
    async (tx) => {
      const state = await snapshot(tx, claim);
      if (state) return reserveReview(tx, state);
    },
    { timeout: 15000 },
  );
  if (!review) return false;
  const { state: before, job } = review;
  if (job) {
    const current = async (tx: Tx) => {
      const state = await snapshot(tx, claim);
      if (!state || state.version !== before.version || signal.aborted) return;
      return state;
    };
    const result = await classifyWithFallback(
      models,
      job,
      signal,
      (provider, deadline) =>
        db.$transaction(
          async (tx) => {
            const state = await current(tx);
            const policy =
              state && decisionPolicy(state.e, state.planner.providerId);
            if (
              !state ||
              !policy ||
              Date.now() >= deadline ||
              !decisionOrder(
                policy,
                state.catalog.decisionProviders(),
                job.batch,
              ).includes(provider) ||
              !(await reserveAlternative(tx, job, state.e.id))
            )
              return false;
            await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${claim.id}`;
            return true;
          },
          { timeout: 15000 },
        ),
    );
    const sleep = shouldSleep(result.result?.answers);
    const proceed = await db.$transaction(
      async (tx) => {
        const state = await current(tx);
        const outcome = !state ? "stale" : sleep ? "sleep" : "wake";
        await tx.employeeDecisionObservation.updateMany({
          where: job.key,
          data: {
            metrics: decisionMetrics(
              job,
              result,
              result.result ? outcome : "unavailable",
            ),
            outcome,
          },
        });
        if (
          !state ||
          sleep ||
          (await modelCooldown(tx, state.e.id, state.planner.key))
        )
          return false;
        await tx.$executeRaw`UPDATE "EmployeeRun" SET calls=calls+1 WHERE id=${claim.id}`;
        return true;
      },
      { timeout: 15000 },
    );
    if (!proceed) return false;
  }
  signal.throwIfAborted();
  let output;
  try {
    output = await models.reviewProgress(
      before.planner,
      before.context,
      signal,
    );
  } catch (error) {
    if (
      !(error instanceof EmployeeModelError) ||
      error.code !== "MODEL_RATE_LIMITED"
    )
      throw error;
    await recordRateLimit(
      db,
      before.e.id,
      before.planner.key,
      reviewRetryAt(error.retryAfterMs),
    );
    return false;
  }
  signal.throwIfAborted();
  return db.$transaction(
    async (tx) => {
      const current = await snapshot(tx, claim);
      if (!current || current.version !== before.version || signal.aborted)
        return false;
      const { run, e, refs, digest } = current;
      const { minutes, update } = output.value;
      if (current.context.allowNotes && output.value.notes?.length) {
        await savePersonalNotes(
          tx,
          e,
          current.grants,
          run.message,
          refs,
          output.value.notes,
          false,
        );
      }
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
      await notice(
        tx,
        e,
        run,
        "progress:" + id,
        "",
        "employee",
        id,
        selectedChannel(output.value.channel, before.context.delivery),
      );
      return true;
    },
    { timeout: 15000 },
  );
}
