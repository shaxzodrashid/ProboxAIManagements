import { ConflictException } from "@nestjs/common";
import type {
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
  Prisma,
} from "@prisma/client";
import type { Tx } from "./employee-access";
import { mergeEvidence, readableWork } from "./employee-context-summary";
import { stepFailure } from "./employee-failures";
import { documentTarget } from "./employee-documents";
import type { InboxItem } from "./employee-conversation";
import { sourceRefs, type SourceRef } from "./employee-search";
import type { TurnContext } from "./employee-turn-context";

type Step = Pick<EmployeeWork, "kind" | "key">;

// An exact quote can fill in one omitted step key, never choose between
// multiple outputs or infer permission to replay another kind of effect.
export function onlyDocument<T extends Step>(steps: T[]) {
  const docs = steps.filter((w) => w.kind === "document");
  return docs.length === 1 &&
    steps.every((w) =>
      [
        "plan",
        "route",
        "progress",
        "document",
        "analysis",
        "subagent",
        "search",
        "read_file",
        "task_check",
        "browser",
      ].includes(w.kind),
    )
    ? docs[0]
    : undefined;
}

export class RefreshDocument extends ConflictException {
  constructor(
    readonly runId: string,
    readonly revision: number,
    readonly stepKey: string,
    readonly recoveryOf?: string,
  ) {
    super("GOAL_CHANGED");
  }
}

export function retryDocument(target: unknown) {
  return (
    target as {
      refreshDocument?: {
        runId: string;
        revision: number;
        stepKey: string;
        recoveryOf?: string;
      };
    } | null
  )?.refreshDocument;
}

export const recoverableReplyReasons = new Set([
  "GOAL_CHANGED",
  "MODEL_PLAN_INVALID",
  "MODEL_JSON_INVALID",
  "MODEL_RESPONSE_INVALID",
  "MODEL_UNAVAILABLE",
  "MODEL_RATE_LIMITED",
  "MODEL_NO_PROGRESS",
  "MODEL_OUTPUT_TOO_LONG",
  "MODEL_OUTPUT_TRUNCATED",
  "DELIVERABLE_NOT_PLANNED",
  "DELIVERY_UNVERIFIED",
]);

// Only a previously observed failed reply to this very assignment can supply
// missing correction text. The server pins the original failure generation.
export async function recoveryInput(
  tx: Tx,
  e: ProjectEmployee,
  current: InboxItem,
  context: TurnContext,
  refs: SourceRef[],
  messageId: string,
  original: EmployeeRun,
  stepKey: string,
) {
  const observed = context.replyFailures?.find(
    (failure) =>
      failure.messageId === messageId &&
      failure.recovery?.runId === original.id &&
      failure.recovery.stepKey === stepKey,
  );
  if (
    !observed ||
    observed.recovery?.revision !== original.revision ||
    current.run.deliveryChannel !== "app" ||
    original.deliveryChannel !== "app" ||
    original.policyRevision !== e.revision
  )
    throw new ConflictException("GOAL_CHANGED");
  const failed = await tx.employeeWork.findFirst({
    where: {
      key: "_route",
      kind: { in: ["route", "chat"] },
      state: "blocked",
      fence: observed.recovery.fence,
      artifactId: null,
      updatedAt: observed.at,
      target: { path: ["focusRunId"], equals: original.id },
      run: {
        messageId,
        topicId: original.topicId,
        topic: { employeeId: e.id },
        policyRevision: e.revision,
        deliveryChannel: "app",
        lane: "chat",
        status: "blocked",
        message: {
          role: "owner",
          replyToId: { not: null },
          sequence: { lt: current.run.message.sequence },
        },
        work: { every: { key: "_route" } },
      },
    },
    include: { run: { select: { message: { select: { text: true } } } } },
  });
  if (
    !failed ||
    stepFailure(failed) !== observed.reason ||
    !recoverableReplyReasons.has(observed.reason) ||
    (failed.target as { readOnly?: boolean } | null)?.readOnly
  )
    throw new ConflictException("GOAL_CHANGED");
  mergeEvidence(refs, sourceRefs(failed.sourceRefs));

  return {
    correction: failed.run.message.text,
    receipt: {
      workId: failed.id,
      fence: failed.fence,
      messageId,
      originalId: original.id,
      stepKey,
    },
  };
}

// The historical resolution remains true if the owner deletes the file.
// Recheck the destination before offering a link, including anchored reads
// where the replacement is outside the current inbox window.
export async function visibleRecoveries(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  runs: (EmployeeRun & { work: EmployeeWork[] })[],
) {
  const links = new Map<
    string,
    { workId: string; runId: string; topicId: string }
  >();
  for (const run of runs) {
    for (const w of run.work) {
      if (w.key !== "_route" || w.state !== "superseded") continue;
      const target = w.target as {
        recoveryMessageId?: string;
        resolvedBy?: string;
      } | null;
      if (target?.recoveryMessageId && target.resolvedBy)
        links.set(target.recoveryMessageId, {
          workId: w.id,
          runId: target.resolvedBy,
          topicId: run.topicId,
        });
    }
  }
  const visible = new Map<string, string>();
  if (!links.size) return visible;
  const messages = await tx.employeeMessage.findMany({
    where: {
      id: { in: [...links.keys()] },
      role: "employee",
      topic: { employeeId: e.id },
      resultWork: {
        kind: "document",
        state: "done",
        run: { topic: { employeeId: e.id } },
      },
    },
    select: {
      id: true,
      topicId: true,
      replyToId: true,
      resultWork: {
        select: {
          kind: true,
          artifactId: true,
          digest: true,
          sourceRefs: true,
          run: { select: { id: true, messageId: true, topicId: true } },
        },
      },
      attachments: {
        where: { size: { gt: 0 }, bytes: { not: null } },
        select: { id: true, sha256: true },
      },
    },
  });
  const readable = await readableWork(
    tx,
    e,
    grants,
    messages.flatMap((m) => m.resultWork ?? []),
  );
  for (const m of messages) {
    const link = links.get(m.id)!;
    const w = m.resultWork;
    if (
      w &&
      w.run.id === link.runId &&
      w.run.messageId === m.replyToId &&
      w.run.topicId === link.topicId &&
      m.topicId === link.topicId &&
      m.attachments.some(
        (f) => f.id === w.artifactId && f.sha256 === w.digest,
      ) &&
      readable(w)
    )
      visible.set(link.workId, m.id);
  }
  return visible;
}

// Do not erase an earlier failure or treat a new plan as its resolution.
// Retire only the same untouched, blocked reply after its replacement has
// passed verification and posted a new file in the same private thread.
export async function reconcileDocument(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  steps: Pick<EmployeeWork, "key" | "id" | "kind" | "artifactId">[],
) {
  if (
    run.revision < 2 ||
    run.deliveryChannel !== "app" ||
    !steps.some((w) => w.key === "_route")
  )
    return;
  const route = await tx.employeeWork.findUnique({
    where: { runId_key: { runId: run.id, key: "_route" } },
    select: { target: true },
  });
  const receipt = (
    route?.target as {
      recovery?: Awaited<ReturnType<typeof recoveryInput>>["receipt"];
    } | null
  )?.recovery;
  if (!receipt) return;
  const step = steps.find(
    (item) => item.key === receipt.stepKey && item.kind === "document",
  );
  if (!step?.artifactId) return;
  const doc = await tx.employeeWork.findUniqueOrThrow({
    where: { id: step.id },
    select: { digest: true, target: true },
  });
  if (!doc.digest) return;
  const posted = await tx.employeeAttachment.findFirst({
    where: {
      id: step.artifactId,
      size: { gt: 0 },
      bytes: { not: null },
      sha256: doc.digest,
      name: documentTarget(doc.target).name,
      message: {
        role: "employee",
        topicId: run.topicId,
        resultWorkId: step.id,
        replyToId: run.messageId,
      },
    },
    select: { messageId: true },
  });
  if (!posted) return;
  const failed = await tx.employeeWork.findFirst({
    where: {
      id: receipt.workId,
      fence: receipt.fence,
      state: "blocked",
      artifactId: null,
      target: { path: ["focusRunId"], equals: receipt.originalId },
      run: {
        status: "blocked",
        lane: "chat",
        topicId: run.topicId,
        topic: { employeeId: e.id },
        messageId: receipt.messageId,
        policyRevision: e.revision,
        deliveryChannel: "app",
      },
    },
    select: { runId: true, target: true },
  });
  if (!failed) return;
  const applied = await tx.employeeWork.updateMany({
    where: { id: receipt.workId, fence: receipt.fence, state: "blocked" },
    data: {
      state: "superseded",
      fence: { increment: 1 },
      leaseUntil: null,
      target: {
        ...(failed.target as Prisma.JsonObject),
        resolvedBy: run.id,
        recoveryMessageId: posted.messageId,
      },
    },
  });
  if (!applied.count) return;
  await tx.employeeRun.update({
    where: { id: failed.runId },
    data: { status: "superseded" },
  });
  await tx.employeeIssueReport.updateMany({
    where: { workId: receipt.workId },
    data: { dueAt: null },
  });
}
