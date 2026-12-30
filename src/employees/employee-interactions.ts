import { ConflictException } from "@nestjs/common";
import { Prisma, type EmployeeInteraction } from "@prisma/client";
import { Tx } from "./employee-access";
import { notifyAgentOwner } from "./employee-notifications";
import { queueAgentReview } from "./employee-channels";
import { fingerprint } from "./employee-contract";
import { pendingNativeTurn } from "./employee-session-follow-up";
import type { Interaction } from "../sessions/app-server-session";
import {
  protectSessionPrompt,
  sessionExecutionInput,
} from "../sessions/session-history";
import {
  employeeSessionAuthority,
  sessionTarget,
} from "./employee-session-policy";

export interface WorkerQuestion {
  id: string;
  question: string;
  options: { label: string; description: string }[];
}
export function questionsOf(value: unknown): WorkerQuestion[] {
  if (!Array.isArray(value) || value.length > 8) return [];
  return value.filter(
    (q): q is WorkerQuestion =>
      q &&
      typeof q.id === "string" &&
      typeof q.question === "string" &&
      Array.isArray(q.options) &&
      q.options.every(
        (o: Record<string, unknown>) =>
          o && typeof o.label === "string" && typeof o.description === "string",
      ),
  );
}
export function interactionKey(v: Interaction) {
  return fingerprint([
    v.id,
    v.kind,
    v.threadId,
    v.turnId,
    v.expiresAt,
    v.questions?.map((q) => [
      q.id,
      q.question,
      q.options.map((o) => o.label),
    ]) ?? null,
    v.summary ?? null,
    ...(v.kind === "question"
      ? []
      : [v.canApprove === true, v.argumentsPreview ?? null, v.itemId ?? null]),
  ]);
}
// The worker and inbox can run in different processes. Only the sponsor can
// see the bounded MCP disclosure while deciding. Never persist plaintext args.
export function interactionSummary(i: EmployeeInteraction) {
  if (i.kind !== "mcp" || i.state !== "pending" || i.expiresAt <= new Date())
    return i.summary;
  const details = i.questions as { encryptedPreview?: string } | null;
  if (!details?.encryptedPreview || !i.summary) return null;
  try {
    const { prompt } = sessionExecutionInput({
      id: "approval:" + i.id,
      sessionId: i.sessionId,
      prompt: "",
      encryptedPrompt: details.encryptedPreview,
    });
    return i.summary + "\n" + prompt;
  } catch {
    return null;
  }
}

export async function captureInteraction(
  tx: Tx,
  workId: string,
  sessionId: string,
  turnId: string,
  v: Interaction,
) {
  const step = await tx.employeeWork.findUnique({
    where: { id: workId },
    include: { run: { include: { topic: { include: { employee: true } } } } },
  });
  if (!step || step.artifactId !== sessionId) return;
  const questions = questionsOf(v.questions);
  // Only an exact question already answered by the sponsor in this revision can be answered autonomously.
  let answers: Record<string, string> | undefined;
  if (v.kind === "question" && questions.length) {
    const decisions = await tx.employeeWork.findMany({
      where: {
        runId: step.runId,
        kind: "question",
        state: "done",
        decision: "answer",
        reviewerId: step.run.topic.employee.ownerId,
      },
    });
    const matches: Record<string, string> = Object.create(null);
    for (const q of questions) {
      const values = new Set(
        decisions
          .filter((d) => d.instruction === q.question && d.result)
          .map((d) => d.result!),
      );
      if (values.size !== 1) break;
      const value = [...values][0]!;
      const option = q.options.findIndex((o) => o.label === value);
      if (q.options.length && option < 0) break;
      matches[q.id] = q.options.length ? "#" + String(option + 1) : value;
    }
    if (Object.keys(matches).length === questions.length) answers = matches;
  }
  const target = sessionTarget(step.target);
  const review =
    v.kind !== "question" &&
    v.canApprove === true &&
    !!v.summary &&
    !!target.model &&
    target.permissionMode !== "full-access" &&
    (v.kind !== "mcp" || !!v.argumentsPreview);
  const disclosure =
    review && v.kind === "mcp" && v.argumentsPreview
      ? {
          encryptedPreview: protectSessionPrompt(
            v.argumentsPreview,
            sessionId,
            "approval:" + v.id,
            true,
          ).encryptedPrompt,
        }
      : undefined;
  const pending = review || (v.kind === "question" && !answers);
  const interaction = await tx.employeeInteraction.upsert({
    where: { id: v.id },
    update: {},
    create: {
      id: v.id,
      workId,
      sessionId,
      turnId,
      nativeTurnId: v.turnId,
      revision: step.run.revision,
      kind: v.kind,
      questions: disclosure ?? (questions as unknown as Prisma.InputJsonValue),
      summary: v.summary ?? null,
      fingerprint: interactionKey(v),
      expiresAt: new Date(v.expiresAt),
      state: pending ? "pending" : "authorized",
      disposition: pending ? null : answers ? "answer" : "decline",
      answers,
      actorId: pending ? null : step.run.topic.employeeId,
    },
  });
  if (
    pending &&
    interaction.state === "pending" &&
    interaction.workId === step.id
  ) {
    await queueAgentReview(
      tx,
      step.run.topic.employee,
      step.run,
      "interaction",
      interaction.id,
      interaction.version,
    );
    await notifyAgentOwner(
      tx,
      step.run.topic.employee,
      step.runId,
      "agent.session",
      {
        interactionId: v.id,
      },
    );
  }
}
export function validateAnswers(
  questions: WorkerQuestion[],
  answers: unknown,
): Record<string, string> {
  if (
    !answers ||
    typeof answers !== "object" ||
    Array.isArray(answers) ||
    !questions.length ||
    Object.keys(answers).length !== questions.length
  )
    throw new ConflictException("Answer every current question");
  const result: Record<string, string> = Object.create(null);
  for (const q of questions) {
    const value = Object.hasOwn(answers, q.id)
      ? (answers as Record<string, unknown>)[q.id]
      : undefined;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > 2000 ||
      (q.options.length &&
        !q.options.some((_o, i) => "#" + String(i + 1) === value))
    )
      throw new ConflictException("Invalid question answer");
    result[q.id] = value.trim();
  }
  return result;
}
// Commit the dispatch claim before touching the live RPC. A lost acknowledgement stays inspectable.
export async function claimInteraction(
  tx: Tx,
  workId: string,
  sessionId: string,
  turnId: string,
) {
  const { grants } = await employeeSessionAuthority(tx, workId, sessionId);
  if (!grants.has("sessions.manage")) return null;
  const where = {
    workId,
    sessionId,
    turnId,
    state: "authorized",
    NOT: [
      { nativeTurnId: { startsWith: "image:" } },
      { nativeTurnId: pendingNativeTurn(turnId) },
    ],
    expiresAt: { gt: new Date() },
  };
  let row = await tx.employeeInteraction.findFirst({
    where,
    orderBy: [{ revision: "asc" }, { expiresAt: "asc" }],
  });
  // A lease renewal may overlap the previous RPC. Never overtake an
  // in-flight correction or send past a lost acknowledgement. A question
  // or permission request from the worker can still need an answer.
  if (
    row?.kind === "steer" &&
    (await tx.employeeInteraction.findFirst({
      where: {
        workId,
        kind: "steer",
        revision: { lt: row.revision },
        state: { not: "acknowledged" },
      },
      select: { id: true },
    }))
  )
    row = await tx.employeeInteraction.findFirst({
      where: { ...where, kind: { not: "steer" } },
      orderBy: { expiresAt: "asc" },
    });
  if (!row) return null;
  const changed = await tx.employeeInteraction.updateMany({
    where: { id: row.id, state: "authorized" },
    data: { state: "dispatching", version: { increment: 1 } },
  });
  return changed.count ? row : null;
}

// Claude's offline editor has no interactive Codex connection. Fold all owner
// corrections into its next request, ordered by revision. Serialize acceptance
// with closing the export window so a stale preview cannot win the race.
export async function imageGuidance(
  tx: Tx,
  workId: string,
  sessionId: string,
  turnId: string,
  owner: string,
  acknowledged: string[],
  exporting: boolean,
) {
  await tx.$queryRaw`SELECT id FROM "EmployeeWork" WHERE id=${workId} FOR UPDATE`;
  const { step, e, tool, grants } = await employeeSessionAuthority(
    tx,
    workId,
    sessionId,
  );
  const live = await tx.proboxAiTurn.findFirst({
    where: {
      id: turnId,
      sessionId,
      status: "RUNNING",
      session: {
        status: "RUNNING",
        employeeWorkId: workId,
        runOwner: owner,
        runLeaseExpiresAt: { gt: new Date() },
        interruptRequestedAt: null,
        providerId: "anthropic",
      },
    },
    select: { id: true },
  });
  if (!live || tool?.tool !== "image-editor" || !grants.has("sessions.manage"))
    throw new ConflictException("SESSION_NEEDS_VERIFICATION");
  const scope = {
    workId,
    sessionId,
    turnId,
    nativeTurnId: "image:" + turnId,
    actorId: e.ownerId,
    kind: "steer",
    revision: { lte: step.run.revision },
  };
  if (acknowledged.length) {
    const claimed = await tx.employeeInteraction.updateMany({
      where: { ...scope, state: "dispatching", id: { in: acknowledged } },
      data: { state: "acknowledged", version: { increment: 1 } },
    });
    if (claimed.count !== acknowledged.length)
      throw new ConflictException("SESSION_NEEDS_VERIFICATION");
  }
  const pending = await tx.employeeInteraction.findMany({
    where: { ...scope, state: { in: ["authorized", "dispatching"] } },
    orderBy: { revision: "asc" },
  });
  if (
    pending.some(
      (i) =>
        !i.summary || i.state !== "authorized" || i.expiresAt <= new Date(),
    )
  )
    throw new ConflictException("SESSION_NEEDS_VERIFICATION");
  if (pending.length) {
    await tx.employeeInteraction.updateMany({
      where: { ...scope, id: { in: pending.map((i) => i.id) } },
      data: { state: "dispatching", version: { increment: 1 } },
    });
  } else if (exporting) {
    await tx.employeeWork.update({
      where: { id: workId },
      data: { steeringClosed: true },
    });
  }
  return pending.map((i) => ({ id: i.id, text: i.summary! }));
}
