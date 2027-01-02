import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
  Prisma,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { Tx, unavailable, employeeAccess, ownerOf } from "./employee-access";
import { failureCode } from "./employee-failures";
import { onlyDocument, reconcileDocument } from "./employee-document-recovery";
import { documentTarget } from "./employee-documents";
import { mergeOutcomes, type Outcome } from "./employee-outcomes";
import {
  requestedFiles,
  requestedDrafts,
  requestedTasks,
  fileOutcomes,
  type FileRequirement,
} from "./employee-deliverable-request";
import { displayQuestion } from "./employee-questions";
import {
  fingerprint,
  intakeTitle,
  validTimezone,
  resolvedRuns,
} from "./employee-contract";
import { EmployeeMessageDto } from "./employee.dto";
import {
  searchSources,
  sourceRefs,
  refsJson,
  type SourceRef,
} from "./employee-search";
import { sessionTarget } from "./employee-session-policy";
import { resolveSessionFollowUp } from "./employee-session-follow-up";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import { sessionRevision, type SessionChange } from "./employee-session-change";
import { mergeEvidence } from "./employee-context-summary";
import { reactionContext, type ReactionContext } from "./employee-conversation";
import type { MessageReads } from "./employee-message-reads";
import { mediaVersion } from "./employee-revisions";
import { focusForChat, messageMode } from "./employee-chat";
import type { Output } from "./employee-routing";
import {
  reportEvidence,
  type TaskReport,
  type TaskFilter,
} from "./employee-task-check";
import { attach, fileRef, type PreparedFile } from "./employee-attachments";
import { notifyAgentOwner } from "./employee-notifications";
import {
  deliveryScope,
  type DeliveryScope,
  queueAgentMessage,
  queueAgentReview,
} from "./employee-channels";

export const stoppedRuns = [...resolvedRuns, "stopping", "needs_verification"];
export const openWork = ["queued", "leased", "review", "blocked"];

// The server chooses the original owner message. The model supplies only
// the validated emoji. The caller holds the work lease in this transaction.
export async function reactToMessage(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  reaction: string,
) {
  const acknowledged = await tx.employeeMessage.updateMany({
    where: {
      id: run.messageId,
      topic: { employeeId: e.id },
      role: "owner",
      reaction: null,
    },
    data: { reaction },
  });
  if (acknowledged.count !== 1) throw new ConflictException("MESSAGE_CHANGED");
  if (run.deliveryChannel === "telegram")
    await queueAgentMessage(tx, e, run, run.messageId, "reaction");
}

export async function notice(
  tx: Tx,
  e: ProjectEmployee,
  r: EmployeeRun,
  key: string,
  text: string,
  role = "employee",
  resultWorkId?: string,
  channel = r.deliveryChannel,
) {
  const receipt = await tx.employeeMessage.upsert({
    where: { requestKey: r.id + ":" + key },
    update: {},
    create: {
      topicId: r.topicId,
      requestKey: r.id + ":" + key,
      replyToId: r.messageId,
      // Unless the transactional outbox records a matching destination,
      // all that is certain is that the app received this message.
      telegramStatus:
        channel === "telegram" &&
        role === "employee" &&
        !key.startsWith("question:")
          ? "failed"
          : null,
      text,
      role,
      resultWorkId,
      authorName:
        role === "decision" ? "Owner" : role === "system" ? "ProboxAI" : e.name,
    },
  });
  // Questions use the actionable review receipt created by refreshRun.
  if (
    channel === "telegram" &&
    role === "employee" &&
    !key.startsWith("question:")
  )
    await queueAgentMessage(
      tx,
      e,
      r,
      receipt.id,
      key.startsWith("file:") || key === "ack"
        ? "message"
        : key.startsWith("progress:")
          ? "progress"
          : "result",
    );
  return receipt;
}
export async function cancelPending(tx: Tx, id: string) {
  const children = await tx.employeeWork.findMany({
    where: { runId: id, kind: "session", artifactId: { not: null } },
    select: { artifactId: true },
  });
  const pending =
    children.length &&
    (await tx.proboxAiSession.count({
      where: {
        id: { in: children.map((w) => w.artifactId!) },
        OR: [
          { status: { in: ["QUEUED", "RUNNING"] } },
          { stopConfirmation: "STOP_UNCONFIRMED" },
        ],
      },
    }));
  const status = pending ? "stopping" : "cancelled";
  await tx.employeeWork.updateMany({
    where: { runId: id, state: { in: openWork } },
    data: {
      state: "cancelled",
      fence: { increment: 1 },
      leaseUntil: null,
    },
  });
  await tx.employeeRun.update({
    where: { id },
    data: { status },
  });

  return status;
}
// A failure receipt must not depend on the very model or tool that failed.
// Keep source material out of durable messages, even for a denied proposal.
export async function reportFailure(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  step: Pick<EmployeeWork, "id" | "fence"> & { result?: string | null },
  delayed = false,
) {
  const reason = failureCode(step.result ?? null);
  // Persist facts independently of the provider. Explicit review decisions
  // already have an owner-visible receipt. Free text is never a reason code.
  if (
    run.modelLed &&
    reason &&
    !["AUTO_DENIED", "OWNER_DECLINED"].includes(reason)
  ) {
    const phase = delayed ? "delayed" : "blocked";
    await tx.$executeRaw`INSERT INTO "EmployeeIssueReport" AS i ("workId",phase,reason)
      VALUES (${step.id},${phase},${reason})
      ON CONFLICT ("workId") DO UPDATE SET phase=EXCLUDED.phase, reason=EXCLUDED.reason,
        "messageId"=CASE WHEN i.phase='recovered' THEN NULL ELSE i."messageId" END,
        generation=CASE WHEN (i.phase,i.reason) IS DISTINCT FROM (EXCLUDED.phase,EXCLUDED.reason)
          THEN i.generation+1 ELSE i.generation END,
        attempts=CASE WHEN (i.phase,i.reason) IS DISTINCT FROM (EXCLUDED.phase,EXCLUDED.reason)
          THEN 0 ELSE i.attempts END, "dueAt"=EXCLUDED."dueAt"
      WHERE (i.phase,i.reason) IS DISTINCT FROM (EXCLUDED.phase, EXCLUDED.reason)
        OR (i."dueAt" IS NULL AND i."reportedGeneration"<i.generation)`;
  }
  await notifyAgentOwner(
    tx,
    e,
    run,
    delayed
      ? "agent.delayed"
      : run.lane === "chat"
        ? "agent.reply_failed"
        : "agent.blocked",
    delayed ? { workId: step.id } : { workId: step.id, fence: step.fence },
  );
}

export async function refreshRun(tx: Tx, e: ProjectEmployee, r: EmployeeRun) {
  if (stoppedRuns.includes(r.status)) return;
  const steps = await tx.employeeWork.findMany({
    where: { runId: r.id },
    orderBy: [{ createdAt: "asc" }, { key: "asc" }],
    select: {
      id: true,
      result: true,
      fence: true,
      imageReviewId: true,
      key: true,
      kind: true,
      state: true,
      decision: true,
      artifactId: true,
      dependencies: true,
    },
  });
  const active = steps.some((s) => s.state === "leased");
  const done = new Set(
    steps.filter((s) => s.state === "done").map((s) => s.key),
  );
  const completed = steps.length > 0 && steps.length === done.size;
  const status = completed
    ? "completed"
    : active
      ? "running"
      : steps.some(
            (s) =>
              s.state === "queued" &&
              s.dependencies.every((key) => done.has(key)),
          )
        ? "queued"
        : steps.some((s) => s.state === "review")
          ? "waiting"
          : "blocked";
  await tx.employeeRun.update({ where: { id: r.id }, data: { status } });
  // A failed branch needs attention even while its siblings are running.
  const failed = steps.filter(
    (step) =>
      step.state === "blocked" ||
      (step.state === "denied" && step.decision !== "deny"),
  );
  if (failed.length) {
    for (const step of failed) await reportFailure(tx, e, r, step);
  } else if (
    status === "blocked" &&
    !steps.some((s) => s.decision === "deny")
  ) {
    await notifyAgentOwner(tx, e, r, "agent.blocked");
  }
  if (r.lane === "work") {
    // Parallel work can still be running when another step needs a decision.
    const notified = new Set<string>();
    for (const step of steps) {
      if (step.state === "review") {
        await queueAgentReview(tx, e, r, "work", step.id, step.fence);
        if (step.imageReviewId) {
          if (notified.has(step.imageReviewId)) continue;
          notified.add(step.imageReviewId);
        }
        await notifyAgentOwner(
          tx,
          e,
          r,
          step.kind === "question" ? "agent.question" : "agent.review",
          { workId: step.id, fence: step.fence },
        );
      }
    }
    if (completed) {
      await reconcileDocument(tx, e, r, steps);
      const message = await tx.employeeMessage.findUniqueOrThrow({
        where: { id: r.messageId },
        select: { role: true },
      });
      await notifyAgentOwner(
        tx,
        e,
        r,
        message.role === "schedule" ? "agent.report" : "agent.completed",
      );
    }
  }
}

// The read-only receipt path and a retried write resolve the same original
// acceptance, even if the assignment has subsequently moved to another goal.
export async function previousAcceptance(
  tx: Tx,
  requestKey: string,
  expectedHash?: string,
) {
  const previous = await tx.employeeMessage.findUnique({
    where: { requestKey },
    select: {
      id: true,
      topicId: true,
      inputHash: true,
      role: true,
      run: {
        select: {
          id: true,
          revision: true,
          work: { where: { key: "_route" }, select: { target: true } },
        },
      },
    },
  });
  if (!previous) return;
  if (
    expectedHash === undefined &&
    (previous.role !== "owner" || !previous.run)
  )
    return;
  if (
    (expectedHash !== undefined && previous.inputHash !== expectedHash) ||
    !previous.run
  )
    throw new ConflictException("Message key has different input");
  const intake = previous.run.work[0]?.target as {
    acceptedTopicId?: string;
  } | null;
  return {
    messageId: previous.id,
    topicId: intake?.acceptedTopicId ?? previous.topicId,
    runId: previous.run.id,
    revision: intake?.acceptedTopicId ? 1 : previous.run.revision,
  };
}

export async function admit(
  tx: Tx,
  e: ProjectEmployee,
  dto: EmployeeMessageDto,
  options:
    | {
        catalog: ModelCatalogService;
        files: PreparedFile[];
        telegram?: boolean;
      }
    | {
        occurrenceKey: string;
        schedule: DeliveryScope;
        checked?: { filter: TaskFilter; report: TaskReport };
      },
) {
  const scheduled = "occurrenceKey" in options;
  const origin = scheduled ? "schedule" : "owner";
  const catalog = scheduled ? undefined : options.catalog;
  const files = scheduled ? [] : options.files;
  const occurrenceKey = scheduled ? options.occurrenceKey : undefined;
  const checked = scheduled ? options.checked : undefined;
  const supplied = dto.text?.trim();
  if (
    (dto.followUpSessionId || dto.expectedFollowUpMode) &&
    (!dto.followUpSessionId ||
      !dto.expectedFollowUpMode ||
      scheduled ||
      !supplied ||
      files.length ||
      dto.replyToId ||
      !dto.reviseRunId ||
      !dto.expectedRevision ||
      dto.impactKeys?.length !== 1)
  )
    throw new BadRequestException("Select one Session and include a message");
  if (!supplied && !files.length)
    throw new BadRequestException("Include a message or file");
  const text =
    supplied ||
    {
      en: "Inspect the attached files and briefly explain what they contain.",
      uz: "Biriktirilgan fayllarni ko‘rib chiqing va mazmunini qisqacha tushuntiring.",
      ru: "Просмотрите вложения и кратко опишите их содержимое.",
    }[dto.language ?? "en"];
  dto = {
    ...dto,
    text,
    ...(!supplied && !dto.mode && !dto.replyToId && !dto.reviseRunId
      ? { mode: "chat" as const }
      : {}),
    replyToId: dto.replyToId?.toLowerCase(),
    reviseRunId: dto.reviseRunId?.toLowerCase(),
    followUpSessionId: dto.followUpSessionId?.toLowerCase(),
  };
  const timezone = dto.timezone ?? "UTC";
  validTimezone(timezone);
  const { mode, language } = messageMode(dto, origin);
  if (files.length && mode === "status")
    throw new BadRequestException("Status does not take attachments");
  const requestKey =
    e.id +
    ":" +
    (!scheduled && options.telegram ? "telegram:" : "") +
    (occurrenceKey ?? dto.requestId.toLowerCase());
  const inputHash = fingerprint([
    text,
    timezone,
    dto.replyToId ?? null,
    dto.reviseRunId ?? null,
    dto.expectedRevision ?? null,
    dto.impactKeys?.slice().sort() ?? null,
    ...(dto.followUpSessionId
      ? [{ session: dto.followUpSessionId, mode: dto.expectedFollowUpMode }]
      : []),
    ...(files.length
      ? [
          files.map((f) => [
            f.name,
            f.sha256,
            ...(f.libraryRevisionId ? [f.libraryRevisionId] : []),
          ]),
        ]
      : []),
    ...(dto.mode || dto.focusRunId || dto.language
      ? [
          dto.mode ?? null,
          dto.focusRunId?.toLowerCase() ?? null,
          dto.language ?? null,
        ]
      : []),
  ]);
  const previous = await previousAcceptance(tx, requestKey, inputHash);
  if (previous) return previous;
  if (e.paused) throw new ConflictException("Project agent is paused");
  const focus = mode === "work" ? null : await focusForChat(tx, e, dto);
  const prior = dto.reviseRunId
    ? await tx.employeeRun.findFirst({
        where: {
          id: dto.reviseRunId,
          lane: "work",
          topic: { employeeId: e.id },
        },
        include: { work: true },
      })
    : null;
  if (dto.reviseRunId && !prior) throw unavailable();
  if (
    prior &&
    (dto.expectedRevision !== prior.revision ||
      ["cancelled", "superseded", "stopping", "needs_verification"].includes(
        prior.status,
      ) ||
      (await tx.employeeRun.count({
        where: {
          initiativeId: prior.initiativeId,
          revision: { gt: prior.revision },
        },
      })))
  )
    throw new ConflictException("Brief revision changed");
  if (
    !prior &&
    (dto.expectedRevision !== undefined || dto.impactKeys !== undefined)
  )
    throw new BadRequestException("A revision target is required");
  let topicId = prior?.topicId ?? focus?.topicId;
  let quotedRefs: ReturnType<typeof sourceRefs> = [];
  let unavailableQuote = false;
  const parents: DeliveryScope[] = [];
  if (prior) parents.push(prior);
  if (focus) parents.push(focus);
  if (scheduled) parents.push(options.schedule);
  if (dto.replyToId) {
    const anchor = await tx.employeeMessage.findFirst({
      where: { id: dto.replyToId, topic: { employeeId: e.id } },
      select: {
        topicId: true,
        replyToId: true,
        run: { select: { deliveryBindingId: true, inboxOnly: true } },
        resultWork: { include: { run: true } },
        attachments: {
          select: { id: true, sha256: true },
          orderBy: { position: "asc" },
        },
      },
    });
    if (!anchor) throw unavailable();
    // A reply cannot widen the audience of the exact message it quotes.
    // Acknowledgements and system notices can link only via replyToId.
    const parent =
      anchor.run ??
      anchor.resultWork?.run ??
      (anchor.replyToId
        ? await tx.employeeRun.findFirst({
            where: { messageId: anchor.replyToId, topicId: anchor.topicId },
            select: { deliveryBindingId: true, inboxOnly: true },
          })
        : null);
    parents.push(parent ?? { deliveryBindingId: null, inboxOnly: true });
    // A generated file is usually both an attachment and a work source.
    // Count it once, but never collapse mismatched versions.
    mergeEvidence(quotedRefs, anchor.attachments.map(fileRef));
    mergeEvidence(quotedRefs, sourceRefs(anchor.resultWork?.sourceRefs));
    if (!prior && quotedRefs.length) {
      const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
      unavailableQuote =
        (await searchSources(tx, e, grants, { q: "" }, quotedRefs)).length !==
        quotedRefs.length;
      if (unavailableQuote) quotedRefs = [];
    }
    if (topicId && topicId !== anchor.topicId)
      throw new ConflictException(
        "Reply and revision belong to different topics",
      );
    topicId = anchor.topicId;
  }
  if (!topicId)
    topicId = (
      await tx.employeeTopic.create({
        data: { employeeId: e.id, title: text.slice(0, 140) },
      })
    ).id;
  const message = await tx.employeeMessage.create({
    data: {
      topicId,
      text,
      language,
      timezone,
      role: origin,
      authorName: origin === "owner" ? "Owner" : e.name,
      replyToId: dto.replyToId ?? prior?.messageId ?? focus?.messageId,
      requestKey,
      inputHash,
    },
  });
  // Pin the binding for the whole assignment, including review messages.
  // A later opt-in or relink can apply only to a new owner request.
  const audience = await deliveryScope(tx, e, text, parents);
  const run = await tx.employeeRun.create({
    data: {
      messageId: message.id,
      ...audience,
      deliveryChannel:
        audience.deliveryBindingId && !scheduled && options.telegram
          ? "telegram"
          : "app",
      modelLed: true,
      lane: mode === "work" ? "work" : "chat",
      topicId,
      initiativeId: prior?.initiativeId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
      policyRevision: e.revision,
      limit: 0,
    },
  });
  if (files.length)
    quotedRefs.unshift(...(await attach(tx, e, message.id, files)));
  quotedRefs = [
    ...new Map(
      quotedRefs.map((ref) => [ref.type + ":" + ref.id, ref]),
    ).values(),
  ];
  if (prior) {
    await queueBrief(tx, e, run, text, prior, dto.impactKeys, quotedRefs, {
      catalog,
      followUpSessionId: dto.followUpSessionId,
      expectedFollowUpMode: dto.expectedFollowUpMode,
    });
  } else {
    if (checked) {
      const checkId = randomUUID();
      await tx.employeeWork.create({
        data: {
          id: checkId,
          runId: run.id,
          key: "_tasks",
          kind: "task_check",
          state: "done",
          title: checked.report.heading,
          instruction: checked.report.heading,
          target: { filter: checked.filter },
          result: checked.report.text,
          digest: checked.report.digest,
          sourceRefs: refsJson(reportEvidence(checkId, checked.report)),
        },
      });
    }
    const intake = run.lane === "chat";
    const checkOutputs =
      origin === "owner" &&
      !unavailableQuote &&
      !dto.focusRunId &&
      mode !== "status" &&
      mode !== "chat";
    const requiredFiles = checkOutputs ? requestedFiles(text) : [];
    const minimum = checkOutputs
      ? [
          ...fileOutcomes(requiredFiles),
          ...requestedDrafts(text),
          ...requestedTasks(text),
        ]
      : [];
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: intake ? "_route" : "_plan",
        kind: intake ? "route" : "plan",
        title: intakeTitle,
        instruction: "Respond to the current event using verified evidence.",
        dependencies: checked ? ["_tasks"] : [],
        sourceRefs: refsJson(quotedRefs),
        target: {
          acceptedTopicId: topicId,
          ...(mode === "status" ? { statusRequest: true } : {}),
          ...(requiredFiles.length ? { requiredFiles } : {}),
          ...(minimum.length ? { requiredOutcomes: minimum } : {}),
          unavailableQuote,
          allowReaction:
            origin === "owner" &&
            mode !== "status" &&
            !dto.focusRunId &&
            !unavailableQuote &&
            !!supplied,
          readOnly:
            unavailableQuote ||
            !!checked ||
            mode === "chat" ||
            mode === "status" ||
            !!dto.focusRunId,
          ...(focus ? { focusRunId: focus.id } : {}),
        },
      },
    });
  }
  return {
    messageId: message.id,
    topicId,
    runId: run.id,
    revision: run.revision,
  };
}

export type PriorRun = EmployeeRun & { work: EmployeeWork[] };

// The attempted revision rolls back. Carry only the server-selected ID so
// the inbox can recheck access before showing the original Session issue.
export class BlockedSessionFollowUp extends ConflictException {
  constructor(readonly sessionId: string) {
    super("SESSION_FOLLOW_UP_UNAVAILABLE");
  }
}

export async function queueBrief(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  text: string,
  prior: PriorRun | null,
  impactKeys: string[] | undefined,
  quotedRefs: SourceRef[],
  options: {
    catalog?: ModelCatalogService;
    sessionChange?: SessionChange;
    deliverables?: Output[];
    requiredOutcomes?: Outcome[];
    requiredFiles?: FileRequirement[];
    automatic?: boolean;
    followUpSessionId?: string;
    expectedFollowUpMode?: EmployeeMessageDto["expectedFollowUpMode"];
  },
) {
  const {
    catalog,
    sessionChange,
    deliverables = [],
    automatic = false,
    followUpSessionId,
  } = options;
  // Resolve the exact current assignment while its original run is still
  // active. An old Session link must never redirect to a newer assignment.
  const sessionKey = impactKeys?.length === 1 ? impactKeys[0] : undefined;
  const selectedSession = sessionKey
    ? prior?.work.find((w) => w.kind === "session" && w.key === sessionKey)
    : undefined;
  const plan = selectedSession?.artifactId
    ? await resolveSessionFollowUp(
        tx,
        e,
        selectedSession,
        selectedSession.artifactId,
      )
    : null;
  const followUp = plan?.mode;
  if (automatic && selectedSession?.artifactId && !followUp)
    throw new BlockedSessionFollowUp(selectedSession.artifactId);
  if (
    followUpSessionId &&
    (followUpSessionId !== selectedSession?.artifactId ||
      !followUp ||
      options.expectedFollowUpMode !== followUp)
  )
    throw new ConflictException("SESSION_FOLLOW_UP_UNAVAILABLE");
  const freshSession = followUp === "restart" || followUp === "continue";
  const revision =
    prior && catalog
      ? sessionRevision(
          catalog,
          text,
          sessionChange,
          prior.work,
          impactKeys,
          freshSession,
        )
      : undefined;
  if (revision && !impactKeys) impactKeys = [revision.key];
  // Re-plan the whole assignment when its scope changes before any effect.
  // Existing artifacts must stay attached for reconciliation, never reissued.
  const replan =
    prior &&
    (!impactKeys ||
      (impactKeys.length === 1 &&
        prior.work.some(
          (w) => w.kind === "plugin" && w.key === impactKeys[0],
        ))) &&
    !prior.work.some(
      (w) => w.artifactId || (w.kind === "session" && w.decision),
    );
  const steps = replan
    ? []
    : (prior?.work.filter(
        (s) => !["plan", "route", "progress"].includes(s.kind),
      ) ?? []);
  const revisedDrafts = new Set<string>();
  const filesRequested = options.requiredFiles ?? requestedFiles(text);
  const required = mergeOutcomes(
    options.requiredOutcomes ?? [],
    fileOutcomes(filesRequested),
    requestedDrafts(text),
    requestedTasks(text),
  );
  const single = onlyDocument(steps);
  if (single && impactKeys?.includes(single.key)) {
    const format = documentTarget(single.target).name.endsWith(".pdf")
      ? "pdf"
      : "document";
    if (!required.includes(format)) required.push(format);
  }
  const commitment = {
    ...(required.length ? { requiredOutcomes: required } : {}),
    ...(filesRequested.length ? { requiredFiles: filesRequested } : {}),
  };
  if (prior) {
    // A revision may arrive before the first plan, or after the initial
    // upload has fallen outside the transcript. Keep its live inputs.
    // An upload selected in a previous turn may live on a separate chat
    // message. Carry only selected, owner-authored versions of those files.
    const selected = prior.work
      .filter(
        (w) =>
          w.key === "_plan" ||
          (w.kind === "question" && w.decision === "answer"),
      )
      .flatMap((w) => sourceRefs(w.sourceRefs))
      .filter((r) => r.type === "attachment")
      .map((r) => ({ id: r.id, sha256: r.version }));
    const files = await tx.employeeAttachment.findMany({
      where: {
        message: {
          role: "owner",
          topic: { employeeId: e.id },
        },
        OR: [
          {
            message: {
              run: {
                initiativeId: prior.initiativeId,
                revision: { lte: prior.revision },
              },
            },
          },
          ...selected,
        ],
      },
      orderBy: [{ message: { sequence: "desc" } }, { position: "asc" }],
      take: 12,
      select: { id: true, sha256: true },
    });
    const present = new Set(
      quotedRefs.filter((r) => r.type === "attachment").map((r) => r.id),
    );
    quotedRefs = [
      ...quotedRefs,
      ...files.filter((f) => !present.has(f.id)).map(fileRef),
    ];
    await tx.employeeRun.update({
      where: { id: prior.id },
      data: { status: "superseded" },
    });
    const impacted = new Set(impactKeys ?? steps.map((s) => s.key));
    if (
      impactKeys &&
      (!impacted.size ||
        [...impacted].some((k) => !steps.some((s) => s.key === k)))
    )
      throw new BadRequestException("Unknown affected workstream");
    // Guidance to a single Session must not replay a dependent effect.
    if (!followUp)
      for (let pass = 0; pass < steps.length; pass++)
        for (const s of steps)
          if (s.dependencies.some((k) => impacted.has(k))) impacted.add(s.key);
    for (const s of steps) {
      const change = revision?.key === s.key ? revision : undefined;
      if (freshSession && selectedSession?.id === s.id) {
        const refs = sourceRefs(s.sourceRefs);
        mergeEvidence(refs, quotedRefs);
        // Keep the previous Session immutable. A new work ID owns its own
        // launch, approval, lease, export name and receipt.
        const instruction =
          followUp === "continue"
            ? "The prior Session on this task finished. Inspect the current project state and perform only the follow-up.\nPrevious assignment:\n" +
              s.instruction
            : s.instruction;
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: "session",
            title: s.title,
            instruction:
              instruction +
              (change?.settingsOnly ? "" : "\n\nOwner follow-up:\n" + text),
            dependencies: s.dependencies,
            target: { ...sessionTarget(s.target), ...change?.selection },
            sourceRefs: refsJson(refs),
            contextMessageIds: s.contextMessageIds,
            replacesWorkId: s.replacesWorkId,
          },
        });
        continue;
      }
      if (
        impacted.has(s.key) &&
        s.kind === "document" &&
        (!s.artifactId || s.state === "done")
      ) {
        if (!e.capabilities.includes("analysis"))
          throw new ConflictException("CAPABILITY_NOT_DELEGATED");
        const evidence = sourceRefs(s.sourceRefs);
        mergeEvidence(evidence, quotedRefs);
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction:
              "Return a complete new file incorporating the owner's correction. Preserve other details. Original request:\n" +
              s.instruction +
              "\n\nOwner correction:\n" +
              text,
            dependencies: s.dependencies,
            target: s.target ?? Prisma.DbNull,
            replacesWorkId: s.id,
            sourceRefs: refsJson(evidence),
          },
        });
        continue;
      }
      // Revisions always have a new work key for the effect. Only a previous
      // verified private draft or this employee's own delivered media can be
      // updated in place. Shared Tasks and uncertain writes stay reconciled.
      if (
        impacted.has(s.key) &&
        s.state === "done" &&
        s.artifactId &&
        (s.kind === "draft" ||
          (s.kind === "session" && sessionTarget(s.target).plugin))
      ) {
        if (!e.capabilities.includes(s.kind))
          throw new ConflictException("CAPABILITY_NOT_DELEGATED");
        if (s.kind === "draft") revisedDrafts.add(s.artifactId);
        const file = s.kind === "session" ? await mediaVersion(tx, e, s) : null;
        const refs = [...sourceRefs(s.sourceRefs), ...quotedRefs];
        const instruction = file
          ? "Revise the pinned previous output. Preserve unrelated details. Original brief:\n" +
            s.instruction +
            (change?.settingsOnly ? "" : "\nOwner correction:\n" + text)
          : "Revise the previous private draft in place. Preserve the other requirements and return the full revised text.";
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction,
            dependencies: s.dependencies,
            state: "queued",
            replacesWorkId: s.id,
            ...(file
              ? { target: { ...file.target, ...change?.selection } }
              : {}),
            sourceRefs: refsJson([
              ...new Map(
                refs.map((ref) => [
                  ref.type + ":" + ref.id + ":" + ref.version,
                  ref,
                ]),
              ).values(),
            ]),
          },
        });
        continue;
      }
      // Keep the exact turn authorized before superseding the old run.
      // Never rediscover a different live turn or broadcast a correction.
      const live =
        plan?.mode === "steer" && selectedSession?.id === s.id ? plan : null;
      if (
        s.kind === "session" &&
        s.artifactId &&
        impactKeys?.includes(s.key) &&
        !live
      )
        throw new ConflictException("SESSION_FOLLOW_UP_UNAVAILABLE");
      if (!impacted.has(s.key) || live) {
        if (live) {
          const open = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM "EmployeeWork" WHERE id=${s.id} AND NOT "steeringClosed" FOR UPDATE`;
          if (!open.length)
            throw new ConflictException("SESSION_GUIDANCE_CLOSED");
        }
        // Keep the live identity, receipt and lease for unaffected work. The old revision keeps a snapshot.
        await tx.employeeWork.update({
          where: { id: s.id },
          data: {
            runId: run.id,
            // A waiting group belongs to the exact brief that was reviewed.
            imageReviewId: null,
            ...(live
              ? {
                  state: "queued",
                  fence: { increment: 1 },
                  leaseUntil: null,
                  dueAt: new Date(),
                }
              : {}),
          },
        });
        await tx.employeeWork.create({
          data: {
            runId: prior.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction: s.instruction,
            dependencies: s.dependencies,
            state: "historical",
            artifactId: s.artifactId,
            result: s.result,
            sourceRefs: s.sourceRefs ?? Prisma.DbNull,
            target: s.target ?? Prisma.DbNull,
            digest: s.digest,
          },
        });
        if (live) {
          await tx.employeeInteraction.updateMany({
            where: {
              workId: s.id,
              kind: { not: "steer" },
              state: { in: ["pending", "authorized"] },
            },
            data: { state: "superseded", version: { increment: 1 } },
          });
          await tx.employeeInteraction.create({
            data: {
              id: randomUUID(),
              workId: s.id,
              sessionId: s.artifactId!,
              turnId: live.turnId,
              nativeTurnId: live.nativeTurnId,
              revision: run.revision,
              kind: "steer",
              questions: [],
              summary: text,
              fingerprint: fingerprint([
                run.id,
                run.revision,
                live.turnId,
                live.nativeTurnId,
                text,
              ]),
              expiresAt: new Date(Date.now() + 600000),
              state: "authorized",
              disposition: "steer",
              actorId: e.ownerId,
            },
          });
        }
      } else {
        // A plugin's exact arguments came from discovery in the previous
        // brief. Never dispatch them as a revised instruction. A fresh plan
        // can discover again when no effect has been applied.
        const applied = !!s.artifactId;
        const stalePlugin = s.kind === "plugin" && !applied;
        const refs = sourceRefs(s.sourceRefs);
        if (change) mergeEvidence(refs, quotedRefs);
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction:
              s.kind === "session" &&
              !applied &&
              impactKeys?.includes(s.key) &&
              !change?.settingsOnly
                ? s.instruction + "\n\nOwner correction:\n" + text
                : s.instruction,
            dependencies: s.dependencies,
            target: change
              ? { ...sessionTarget(s.target, true), ...change.selection }
              : (s.target ?? Prisma.DbNull),
            ...(change
              ? {
                  replacesWorkId: s.replacesWorkId,
                  contextMessageIds: s.contextMessageIds,
                }
              : {}),
            state: applied || stalePlugin ? "blocked" : "queued",
            ...(s.kind === "wait" ? { dueAt: s.dueAt } : {}),
            sourceRefs: applied
              ? (s.sourceRefs ?? Prisma.DbNull)
              : refsJson(change ? refs : quotedRefs),
            result: applied
              ? "PRIOR_EFFECT_REQUIRES_RECONCILIATION"
              : stalePlugin
                ? "PLUGIN_CHANGED"
                : null,
            artifactId: applied ? s.artifactId : null,
          },
        });
      }
    }
    await tx.employeeWork.updateMany({
      where: { runId: prior.id, state: { in: openWork } },
      data: { state: "superseded", leaseUntil: null, fence: { increment: 1 } },
    });
  }
  // Date expressions may narrow a lookup but never replace an assignment.
  if (!steps.length)
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_plan",
        kind: "plan",
        title: "Plan the brief",
        target: { deliverables, ...commitment },
        instruction: prior
          ? "Update the existing assignment. Retain prior requirements unless the latest correction changes them."
          : "Prepare the next actions.",
        sourceRefs: refsJson(quotedRefs),
      },
    });
  if (run.modelLed && steps.length)
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_verify",
        kind: "plan",
        title: "Verify revised work",
        target: commitment,
        instruction: "Check the revised result against the latest request.",
        // Verify the requested delivery independently. Unrelated blocked
        // branches still contribute to the overall status in refreshRun.
        dependencies:
          followUp && selectedSession
            ? [selectedSession.key]
            : steps.map((s) => s.key),
        // An in-place edit consumes the old article pin on the write itself.
        // Only its dependent verifier reads the replacement's new receipt.
        // The same applies to a steered transcript. Keep every other pin.
        sourceRefs: refsJson(
          quotedRefs.filter((r) => {
            if (!followUp && r.type === "draft" && revisedDrafts.has(r.id))
              return false;
            return (
              followUp !== "steer" ||
              r.type !== "session_history" ||
              r.id !== selectedSession?.artifactId
            );
          }),
        ),
      },
    });
  await refreshRun(tx, e, run);
}
export async function topicContext(
  tx: Tx,
  r: EmployeeRun & { message?: EmployeeMessage },
  context?: {
    employee: ProjectEmployee;
    grants: Set<string>;
    refs: SourceRef[];
    includeOwnerFeedback?: boolean;
    messageReads?: MessageReads;
  },
) {
  const incoming =
    r.message ??
    (await tx.employeeMessage.findUniqueOrThrow({
      where: { id: r.messageId },
    }));
  // Pin the quote and owner decisions independently of the recent window.
  const scope = { topicId: r.topicId, sequence: { lt: incoming.sequence } };
  const [size] = await tx.$queryRaw<
    { characters: bigint; count: bigint }[]
  >`SELECT COALESCE(sum(length(text)),0)::bigint AS characters,count(*) AS count FROM "EmployeeMessage" WHERE "topicId"=${r.topicId} AND sequence<${incoming.sequence}`;
  if (size?.count === 0n)
    return [
      {
        id: incoming.id,
        role: incoming.role,
        text: incoming.text,
        sequence: incoming.sequence,
      },
    ];
  const full =
    size &&
    size.characters + BigInt(incoming.text.length) <= 22000n &&
    size.count <= 512n;
  const [anchor, decisions, recent] = await Promise.all([
    incoming.replyToId
      ? tx.employeeMessage.findFirst({
          where: { ...scope, id: incoming.replyToId },
        })
      : null,
    tx.employeeMessage.findMany({
      where: { ...scope, role: "decision" },
      orderBy: { sequence: "desc" },
      take: 8,
    }),
    tx.employeeMessage.findMany({
      where: {
        ...scope,
        NOT: [
          { requestKey: { endsWith: ":ack" } },
          // Preserve the employee's side of a status exchange for follow-ups.
          // Historical progress must never become an execution instruction.
          ...(r.lane === "chat"
            ? []
            : [
                { requestKey: { endsWith: ":status" } },
                { requestKey: { endsWith: ":routing-delay" } },
                { requestKey: { contains: ":attention:" } },
              ]),
        ],
      },
      orderBy: { sequence: "desc" },
      take: full ? 512 : 32,
    }),
  ]);
  const selected = new Map<
    string,
    {
      id: string;
      role: string;
      text: string;
      sequence: number;
    } & ReactionContext
  >();
  let left = 22000;
  const original =
    r.revision > 1
      ? await tx.employeeMessage.findFirst({
          where: {
            ...scope,
            run: { initiativeId: r.initiativeId, revision: 1 },
          },
        })
      : null;
  const clarification =
    r.revision > 1 && context
      ? await tx.employeeMessage.findFirst({
          where: {
            topic: { employeeId: context.employee.id },
            role: "owner",
            sequence: { lt: incoming.sequence },
            run: {
              lane: "chat",
              work: {
                some: {
                  kind: "route",
                  state: "done",
                  target: { path: ["resolvedBy"], equals: r.id },
                },
              },
            },
          },
        })
      : null;
  // A direct reply identifying an explicitly selected upload is useful
  // evidence even if the intervening discussion was read-only chat.
  const identification =
    r.lane === "work" &&
    anchor?.role === "owner" &&
    context?.refs.some((ref) => ref.type === "attachment")
      ? recent.find(
          (m) =>
            m.role === "employee" &&
            m.replyToId === anchor.id &&
            !!m.resultWorkId,
        )
      : undefined;
  const messages = [
    incoming,
    anchor,
    identification,
    clarification,
    original,
    ...decisions,
    ...recent,
  ];
  const hydrated = new Map<string, string>();
  const conversationOnly = new Set<string>();
  if (context) {
    const { employee, grants, refs } = context;
    const chat = await tx.employeeRun.findMany({
      where: {
        lane: "chat",
        topicId: r.topicId,
        messageId: {
          in: messages.flatMap((m) =>
            m ? [m.id, ...(m.replyToId ? [m.replyToId] : [])] : [],
          ),
        },
      },
      select: { messageId: true },
    });
    const questions = new Set(chat.map((x) => x.messageId));
    // A read-only exchange in the work topic is not a new execution instruction.
    for (const m of messages)
      if (
        m &&
        m.id !== incoming.id &&
        (questions.has(m.id) ||
          (m.role === "employee" && m.replyToId && questions.has(m.replyToId)))
      )
        conversationOnly.add(m.id);
    const resultIds = messages
      .flatMap((m) =>
        m?.resultWorkId &&
        (r.lane === "chat" ||
          m.id === anchor?.id ||
          m.id === identification?.id ||
          !conversationOnly.has(m.id))
          ? [m.resultWorkId]
          : [],
      )
      .slice(0, 8);
    if (resultIds.length) {
      const recentResults = await tx.employeeWork.findMany({
        where: {
          id: { in: resultIds },
          run: { topicId: r.topicId },
          // Even an empty task report is a search result. It has no individual
          // source IDs to invalidate when the owner removes the delegation.
          ...(!employee.capabilities.includes("search")
            ? { kind: { not: "task_check" } }
            : {}),
        },
        select: {
          id: true,
          kind: true,
          instruction: true,
          target: true,
          result: true,
          sourceRefs: true,
        },
      });
      const key = (v: SourceRef) => JSON.stringify([v.type, v.id, v.version]);
      const present = new Set(refs.map(key));
      const required = new Map<string, SourceRef>();
      for (const w of recentResults)
        for (const ref of sourceRefs(w.sourceRefs)) {
          if (!present.has(key(ref)) && required.size < 32)
            required.set(key(ref), ref);
        }
      const live = required.size
        ? await searchSources(tx, employee, grants, { q: "" }, [
            ...required.values(),
          ])
        : [];
      const readable = new Set([...present, ...live.map(key)]);
      for (const w of recentResults) {
        const evidence = sourceRefs(w.sourceRefs);
        if (!w.result || evidence.some((v) => !readable.has(key(v)))) continue;
        if (
          r.modelLed &&
          !employee.capabilities.includes("search") &&
          evidence.some(
            (ref) =>
              !["memory", "attachment"].includes(ref.type) ||
              (ref.type === "attachment" && !present.has(key(ref))),
          )
        )
          continue;
        if (
          w.id === identification?.resultWorkId &&
          (!evidence.some((v) => v.type === "attachment") ||
            evidence.some(
              (v) => v.type === "attachment" && !present.has(key(v)),
            ))
        )
          continue;
        const text = w.kind === "question" ? displayQuestion(w) : w.result;
        hydrated.set(
          w.id,
          text.slice(
            0,
            r.modelLed && w.id === anchor?.resultWorkId ? 14000 : 6000,
          ),
        );
      }
      for (const m of messages) {
        if (!m?.resultWorkId || !hydrated.has(m.resultWorkId)) continue;
        const w = recentResults.find((result) => result.id === m.resultWorkId);
        for (const ref of sourceRefs(w?.sourceRefs))
          if (!present.has(key(ref))) {
            if (
              r.modelLed &&
              ref.type === "attachment" &&
              m.id !== anchor?.id
            ) {
              if (employee.capabilities.includes("search"))
                refs.push({ ...ref, type: "upload_handle" });
            } else refs.push(ref);
            present.add(key(ref));
          }
      }
    }
  }
  for (const m of messages) {
    if (!m || selected.has(m.id) || left <= 0) continue;
    if (
      r.lane !== "chat" &&
      conversationOnly.has(m.id) &&
      m.id !== anchor?.id &&
      m.id !== identification?.id
    )
      continue;
    const content =
      context && m.resultWorkId
        ? (hydrated.get(m.resultWorkId) ?? "Source unavailable")
        : m.text;
    const text = content.slice(0, left);
    left -= text.length;
    if (
      m.id !== incoming.id &&
      (!m.resultWorkId || hydrated.has(m.resultWorkId))
    )
      context?.messageReads?.record(m);
    selected.set(m.id, {
      id: m.id,
      role: m.role,
      text,
      sequence: m.sequence,
      ...reactionContext(
        m,
        !!context?.includeOwnerFeedback &&
          (!m.resultWorkId || hydrated.has(m.resultWorkId)),
      ),
    });
  }
  return [...selected.values()].sort((a, b) => a.sequence - b.sequence);
}
