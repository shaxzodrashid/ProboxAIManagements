import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
  Prisma,
} from "@prisma/client";
import { proCallLimit, proEnabled } from "./employee-pro-policy";
import { randomUUID } from "node:crypto";
import { Tx, unavailable, employeeAccess, ownerOf } from "./employee-access";
import {
  displayQuestion,
  ownerAnswer,
  questionOptions,
} from "./employee-questions";
import { fingerprint, validTimezone, resolvedRuns } from "./employee-contract";
import { EmployeeMessageDto } from "./employee.dto";
import {
  searchSources,
  sourceRefs,
  refsJson,
  type SourceRef,
} from "./employee-search";
import { authorizedAssignment, sessionTarget } from "./employee-session-policy";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import { sessionRevision, type SessionChange } from "./employee-session-change";
import { mergeEvidence } from "./employee-context-summary";
import { mediaVersion } from "./employee-revisions";
import {
  memoryIntent,
  applyMemoryIntent,
  memoryVersion,
} from "./employee-memory";
import {
  type Language,
  focusForChat,
  messageMode,
  progressText,
  workProgress,
} from "./employee-chat";
import { understood } from "./employee-conversation";
import type { Output } from "./employee-routing";
import { scheduleList } from "./employee-calendar";
import type { TaskReport, TaskFilter } from "./employee-task-check";
import { attach, fileRef, type PreparedFile } from "./employee-attachments";
import { failureText, planningFacts, planningText } from "./employee-failures";
import { notifyAgentOwner } from "./employee-notifications";

export const stoppedRuns = [...resolvedRuns, "stopping", "needs_verification"];
export const openWork = ["queued", "leased", "review", "blocked"];
export async function notice(
  tx: Tx,
  e: ProjectEmployee,
  r: EmployeeRun,
  key: string,
  text: string,
  role = "employee",
  resultWorkId?: string,
) {
  return tx.employeeMessage.upsert({
    where: { requestKey: r.id + ":" + key },
    update: {},
    create: {
      topicId: r.topicId,
      requestKey: r.id + ":" + key,
      replyToId: r.messageId,
      text,
      role,
      resultWorkId,
      authorName: role === "decision" ? "Owner" : e.name,
    },
  });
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
  step: Pick<EmployeeWork, "id" | "kind" | "fence" | "target">,
  code: string | null,
  delayed = false,
  facts?: ReturnType<typeof planningFacts>,
) {
  if (run.pro) {
    await notifyAgentOwner(
      tx,
      e,
      run.id,
      delayed
        ? "agent.delayed"
        : run.lane === "chat"
          ? "agent.reply_failed"
          : "agent.blocked",
      delayed ? { workId: step.id } : { workId: step.id, fence: step.fence },
    );
    return;
  }
  const key = delayed
    ? "attention:delay:" + step.id
    : "attention:" + step.id + ":" + step.fence;
  const existing = await tx.employeeMessage.findUnique({
    where: { requestKey: run.id + ":" + key },
    select: { id: true },
  });
  if (existing) return;
  const message = await tx.employeeMessage.findUniqueOrThrow({
    where: { id: run.messageId },
    select: { language: true, timezone: true, replyToId: true },
  });
  const language = message.language as Language;
  const lines = [failureText(code, language)];
  if (code === "REPEATED_PLAN" && facts)
    lines.push(planningText(facts, language));
  if (delayed)
    lines.push(
      run.lane === "chat"
        ? {
            en: "I’ll retry this message automatically. You don’t need to resend it.",
            uz: "Bu xabarni avtomatik qayta ishlayman. Uni yana yuborishingiz shart emas.",
            ru: "Я автоматически повторю обработку этого сообщения. Отправлять его заново не нужно.",
          }[language]
        : {
            en: "I’ll retry this step automatically. You don’t need to resend your request.",
            uz: "Bu qadamni avtomatik qayta bajaraman. So‘rovni qayta yuborishingiz shart emas.",
            ru: "Я повторю этот шаг автоматически. Отправлять запрос заново не нужно.",
          }[language],
    );
  else if (step.kind === "route" || step.kind === "chat")
    lines.push(
      {
        en: "I couldn’t answer this message. I didn’t change any assignments.",
        uz: "Bu xabarga javob bera olmadim. Topshiriqlarni o‘zgartirmadim.",
        ru: "Не удалось ответить на это сообщение. Задания остались без изменений.",
      }[language],
    );
  if (run.lane === "chat" && code !== "AUTHORITY_CHANGED") {
    // When the owner explicitly identified an assignment, they can still get
    // its current state if either the classifier or the writer is offline.
    const target = step.target as {
      initiativeId?: string;
      focusRunId?: string;
    } | null;
    const focus = target?.initiativeId
      ? { initiativeId: target.initiativeId }
      : target?.focusRunId || message.replyToId
        ? await tx.employeeRun.findFirst({
            where: {
              lane: "work",
              topic: { employeeId: e.id },
              ...(target?.focusRunId
                ? { id: target.focusRunId }
                : { messageId: message.replyToId! }),
            },
            select: { initiativeId: true },
          })
        : null;
    if (focus) {
      const progress = await workProgress(tx, e, focus);
      if (progress.items.length)
        lines.push("\n\n" + progressText(progress, language, message.timezone));
    }
  }
  const receipt = await notice(tx, e, run, key, lines.join(" "));
  await notifyAgentOwner(
    tx,
    e,
    run.id,
    delayed
      ? "agent.delayed"
      : run.lane === "chat"
        ? "agent.reply_failed"
        : "agent.blocked",
    delayed ? { workId: step.id } : { workId: step.id, fence: step.fence },
    receipt.id,
  );
}

export async function refreshRun(
  tx: Tx,
  e: ProjectEmployee,
  r: EmployeeRun,
  deliveredFile = false,
) {
  if (stoppedRuns.includes(r.status)) return;
  const steps = await tx.employeeWork.findMany({
    where: { runId: r.id },
    orderBy: [{ createdAt: "asc" }, { key: "asc" }],
    select: {
      id: true,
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
    const details = await tx.employeeWork.findMany({
      where: { runId: r.id, id: { in: failed.map((s) => s.id) } },
      select: {
        id: true,
        kind: true,
        decision: true,
        fence: true,
        result: true,
        target: true,
      },
    });
    for (const step of details)
      await reportFailure(
        tx,
        e,
        r,
        step,
        step.decision === "auto_denied" ? "AUTO_DENIED" : step.result,
        false,
        step.kind === "plan" ? planningFacts(steps) : undefined,
      );
  } else if (
    status === "blocked" &&
    !steps.some((s) => s.decision === "deny")
  ) {
    await notifyAgentOwner(tx, e, r.id, "agent.blocked");
  }
  if (r.lane === "work") {
    // Parallel work can still be running when another step needs a decision.
    const notified = new Set<string>();
    for (const step of steps) {
      if (step.state === "review") {
        if (step.imageReviewId) {
          if (notified.has(step.imageReviewId)) continue;
          notified.add(step.imageReviewId);
        }
        await notifyAgentOwner(
          tx,
          e,
          r.id,
          step.kind === "question" ? "agent.question" : "agent.review",
          { workId: step.id, fence: step.fence },
        );
      }
    }
    if (completed) {
      const message = await tx.employeeMessage.findUniqueOrThrow({
        where: { id: r.messageId },
        select: { role: true },
      });
      await notifyAgentOwner(
        tx,
        e,
        r.id,
        message.role === "schedule" ? "agent.report" : "agent.completed",
      );
    }
  }
  if (
    !r.pro &&
    completed &&
    r.lane === "work" &&
    !deliveredFile &&
    steps.some((s) =>
      ["session", "draft", "task", "design_review"].includes(s.kind),
    ) &&
    !steps.some((s) => s.kind === "summary" || s.kind === "analysis")
  ) {
    const delivered = steps.filter(
      (s) => s.kind !== "plan" && s.kind !== "route",
    );
    const outputs = delivered.filter(
      (s) => s.kind === "draft" || s.kind === "task",
    );
    if (outputs.length === 1) {
      const output = await tx.employeeWork.findFirst({
        where: {
          runId: r.id,
          key: outputs[0]!.key,
          state: "done",
          artifactId: { not: null },
        },
        select: { id: true },
      });
      if (output) {
        await notice(
          tx,
          e,
          r,
          "delivery",
          "Result available.",
          "employee",
          output.id,
        );
        return;
      }
    }
    const { language } = await tx.employeeMessage.findUniqueOrThrow({
      where: { id: r.messageId },
      select: { language: true },
    });
    await notice(
      tx,
      e,
      r,
      "delivery",
      {
        en: "I’ve finished the planned steps. Open the work details to check the results and their sources.",
        ru: "Запланированные шаги выполнены. Результаты и источники можно проверить в деталях работы.",
        uz: "Rejadagi bosqichlarni tugatdim. Natijalar va manbalarni ish tafsilotlarida ko‘rishingiz mumkin.",
      }[language as Language],
    );
  }
}
// Both a routed lookup and an explicitly scheduled watch deliver the same
// source-bound, read-only receipt. Neither can dispatch model or tool work.
export async function deliverTaskCheck(
  tx: Tx,
  e: ProjectEmployee,
  run: EmployeeRun,
  filter: TaskFilter,
  report: TaskReport,
) {
  const work = await tx.employeeWork.create({
    data: {
      runId: run.id,
      key: "_tasks",
      kind: "task_check",
      title: report.heading,
      instruction: report.heading,
      target: { filter },
      state: "done",
      result: report.text,
      digest: report.digest,
      sourceRefs: refsJson(report.refs),
    },
  });
  await notice(
    tx,
    e,
    run,
    "result:" + work.id,
    "Task report available.",
    "employee",
    work.id,
  );
  await refreshRun(tx, e, run);
}

export async function admit(
  tx: Tx,
  e: ProjectEmployee,
  dto: EmployeeMessageDto,
  options:
    | { catalog: ModelCatalogService; files: PreparedFile[] }
    | {
        occurrenceKey: string;
        checked?: { filter: TaskFilter; report: TaskReport };
      },
) {
  const scheduled = "occurrenceKey" in options;
  const origin = scheduled ? "schedule" : "owner";
  const catalog = scheduled ? undefined : options.catalog;
  const files = scheduled ? [] : options.files;
  const occurrenceKey = scheduled ? options.occurrenceKey : undefined;
  const checked = scheduled ? options.checked : undefined;
  const pro = proEnabled(e.projectId);
  const supplied = dto.text?.trim();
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
  };
  const timezone = dto.timezone ?? "UTC";
  validTimezone(timezone);
  const { mode, language } = messageMode(dto, origin, pro);
  if (files.length && mode === "status")
    throw new BadRequestException("Status does not take attachments");
  const requestKey =
    e.id + ":" + (occurrenceKey ?? dto.requestId.toLowerCase());
  const inputHash = fingerprint([
    text,
    timezone,
    dto.replyToId ?? null,
    dto.reviseRunId ?? null,
    dto.expectedRevision ?? null,
    dto.impactKeys?.slice().sort() ?? null,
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
  const previous = await tx.employeeMessage.findUnique({
    where: { requestKey },
    include: {
      run: {
        include: {
          work: { where: { key: "_route" }, select: { target: true } },
        },
      },
    },
  });
  if (previous) {
    if (previous.inputHash !== inputHash || !previous.run)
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
  if (e.paused && (pro || mode !== "status"))
    throw new ConflictException("Employee is paused");
  const note =
    !pro &&
    origin === "owner" &&
    !files.length &&
    (mode === "work" || mode === "route") &&
    !dto.reviseRunId &&
    !dto.focusRunId
      ? await memoryIntent(tx, e, text, dto.replyToId)
      : null;
  // Retain the receipt and the input digest, never a second searchable copy of
  // the note. Corrections and forgetting can invalidate the original citation.
  const commandText =
    note?.action === "forget"
      ? {
          en: "Forget this memory",
          uz: "Bu eslatmani unutish",
          ru: "Забыть эту заметку",
        }[language]
      : note
        ? {
            en: "Save to project memory",
            uz: "Loyiha xotirasiga saqlash",
            ru: "Сохранить в памяти проекта",
          }[language]
        : text;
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
  let direct:
    { work: EmployeeWork & { run: EmployeeRun }; answer: string } | undefined;
  let quotedRefs: ReturnType<typeof sourceRefs> = [];
  let unavailableQuote = false;
  if (dto.replyToId) {
    const anchor = await tx.employeeMessage.findFirst({
      where: { id: dto.replyToId, topic: { employeeId: e.id } },
      select: {
        topicId: true,
        replyToId: true,
        resultWork: { include: { run: true } },
        attachments: {
          select: { id: true, sha256: true },
          orderBy: { position: "asc" },
        },
      },
    });
    if (!anchor) throw unavailable();
    quotedRefs = [
      ...anchor.attachments.map(fileRef),
      ...sourceRefs(anchor.resultWork?.sourceRefs),
    ];
    if (pro && !prior && quotedRefs.length) {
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
    const q = anchor.resultWork;
    if (!pro && mode === "route" && q?.kind === "question" && !dto.focusRunId) {
      const number = supplied && /^([0-9]{1,3})[.)]?$/.exec(supplied);
      const custom = supplied && /^\/answer\s+([\s\S]+)$/iu.exec(supplied);
      if ((number && questionOptions(q).length) || custom || !supplied) {
        if (
          q.state !== "review" ||
          q.run.policyRevision !== e.revision ||
          q.run.topicId !== topicId ||
          q.run.messageId !== anchor.replyToId ||
          stoppedRuns.includes(q.run.status)
        )
          throw new ConflictException("Question is no longer current");
        if (quotedRefs.length) {
          const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
          if (
            (await searchSources(tx, e, grants, { q: "" }, quotedRefs))
              .length !== quotedRefs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
        }
        const answer = custom
          ? ownerAnswer(q, custom[1])
          : number
            ? ownerAnswer(q, undefined, Number(number[1]))
            : {
                en: "I attached the requested files.",
                uz: "So‘ralgan fayllarni biriktirdim.",
                ru: "Прикрепляю запрошенные файлы.",
              }[language];
        if (answer.length > 3000)
          throw new BadRequestException("Answer is too long");
        direct = { work: q, answer };
      }
    }
  }
  const subjectTopic = dto.replyToId ? topicId : undefined;
  if (!topicId)
    topicId = (
      await tx.employeeTopic.create({
        data: { employeeId: e.id, title: commandText.slice(0, 140) },
      })
    ).id;
  const message = await tx.employeeMessage.create({
    data: {
      topicId,
      text: direct?.answer ?? commandText,
      language,
      timezone,
      role: direct ? "decision" : origin,
      authorName: origin === "owner" ? "Owner" : e.name,
      replyToId: dto.replyToId ?? prior?.messageId ?? focus?.messageId,
      requestKey,
      inputHash,
    },
  });
  const run = await tx.employeeRun.create({
    data: {
      messageId: message.id,
      pro,
      lane: mode === "work" && !note ? "work" : "chat",
      ...((!pro && mode === "status") || note || direct
        ? { status: "completed" }
        : {}),
      topicId,
      initiativeId: prior?.initiativeId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
      policyRevision: e.revision,
      calls: pro ? 0 : (prior?.calls ?? 0),
      limit: pro ? proCallLimit() : 0,
    },
  });
  if (!pro && origin === "schedule" && checked) {
    await deliverTaskCheck(tx, e, run, checked.filter, checked.report);
    return {
      messageId: message.id,
      topicId,
      runId: run.id,
      revision: run.revision,
    };
  }
  if (files.length)
    quotedRefs.unshift(...(await attach(tx, e, message.id, files)));
  quotedRefs = [
    ...new Map(
      quotedRefs.map((ref) => [ref.type + ":" + ref.id, ref]),
    ).values(),
  ];
  if (pro) {
    if (prior) {
      await queueBrief(tx, e, run, text, prior, dto.impactKeys, quotedRefs, {
        catalog,
      });
    } else {
      if (checked) {
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: "_tasks",
            kind: "task_check",
            state: "done",
            title: checked.report.heading,
            instruction: checked.report.heading,
            target: { filter: checked.filter },
            result: checked.report.text,
            digest: checked.report.digest,
            sourceRefs: refsJson(checked.report.refs),
          },
        });
      }
      const intake = run.lane === "chat";
      await tx.employeeWork.create({
        data: {
          runId: run.id,
          key: intake ? "_route" : "_plan",
          kind: intake ? "route" : "plan",
          title: "Pro",
          instruction: "Respond to the current event using verified evidence.",
          dependencies: checked ? ["_tasks"] : [],
          sourceRefs: refsJson(quotedRefs),
          target: {
            acceptedTopicId: topicId,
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
  if (direct) {
    const { work, answer } = direct;
    const updated = await tx.employeeWork.updateMany({
      where: {
        id: work.id,
        runId: work.runId,
        state: "review",
        fence: work.fence,
      },
      data: {
        state: "done",
        result: answer,
        decision: "answer",
        reviewerId: e.ownerId,
        reviewedAt: new Date(),
        fence: { increment: 1 },
        sourceRefs: refsJson(quotedRefs),
      },
    });
    if (!updated.count)
      throw new ConflictException("Question is no longer current");
    await refreshRun(tx, e, work.run);
    return {
      messageId: message.id,
      topicId,
      runId: run.id,
      revision: run.revision,
    };
  }
  if (mode === "route" && !note) {
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_route",
        kind: "route",
        title: "Understand the request",
        instruction: "Resolve intent and the exact conversation before acting.",
        sourceRefs: refsJson(quotedRefs),
        target: {
          acceptedTopicId: topicId,
          language,
          ...(focus ? { initiativeId: focus.initiativeId } : {}),
          ...(dto.focusRunId
            ? { focusRunId: dto.focusRunId.toLowerCase() }
            : {}),
        },
      },
    });
    return { messageId: message.id, topicId, runId: run.id, revision: 1 };
  }
  if (note) {
    const saved = await applyMemoryIntent(tx, e, note, message.id);
    const result = !saved
      ? {
          en: "I removed that private memory.",
          uz: "Shaxsiy eslatmani o‘chirdim.",
          ru: "Я удалил эту личную заметку.",
        }[language]
      : note.action === "correct"
        ? {
            en: "I updated that private memory.",
            uz: "Shaxsiy eslatmani yangiladim.",
            ru: "Я обновил эту личную заметку.",
          }[language]
        : {
            en: "I saved this in your private project memory.",
            uz: "Buni loyihadagi shaxsiy xotirangizga saqladim.",
            ru: "Я сохранил эту заметку в вашей личной памяти проекта.",
          }[language];
    const receipt = await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_memory",
        kind: "memory",
        title: commandText,
        instruction: commandText,
        state: "done",
        result,
        sourceRefs: refsJson(
          saved
            ? [{ type: "memory", id: saved.id, version: memoryVersion(saved) }]
            : [],
        ),
      },
    });
    await notice(tx, e, run, "memory", result, "employee", receipt.id);
    return {
      messageId: message.id,
      topicId,
      runId: run.id,
      revision: run.revision,
    };
  }
  if (mode === "status") {
    const response =
      text.toLowerCase() === "/schedules"
        ? await scheduleList(tx, e, language)
        : progressText(
            await workProgress(tx, e, focus, subjectTopic),
            language,
            timezone,
          );
    await notice(tx, e, run, "status", response);
    return {
      messageId: message.id,
      topicId,
      runId: run.id,
      revision: run.revision,
    };
  }
  if (mode === "chat") {
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_chat",
        kind: "chat",
        title: "Chat",
        instruction:
          "Answer the question in this conversation. Use current work records for progress. Do not take actions.",
        sourceRefs: refsJson(quotedRefs),
        ...(focus ? { target: { initiativeId: focus.initiativeId } } : {}),
      },
    });
    return {
      messageId: message.id,
      topicId,
      runId: run.id,
      revision: run.revision,
    };
  }
  await notice(
    tx,
    e,
    run,
    "ack",
    origin === "owner"
      ? understood(text, language, !!prior)
      : {
          en: "I’ll work through this scheduled request now.",
          uz: "Rejadagi topshiriqni bajarishga kirishaman.",
          ru: "Приступаю к заданию по расписанию.",
        }[language],
  );
  await queueBrief(tx, e, run, text, prior, dto.impactKeys, quotedRefs, {
    catalog,
  });
  return {
    messageId: message.id,
    topicId,
    runId: run.id,
    revision: run.revision,
  };
}

export type PriorRun = EmployeeRun & { work: EmployeeWork[] };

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
    automatic?: boolean;
  },
) {
  const {
    catalog,
    sessionChange,
    deliverables = [],
    automatic = false,
  } = options;
  const revision =
    prior && catalog
      ? sessionRevision(catalog, text, sessionChange, prior.work, impactKeys)
      : undefined;
  if (revision && !impactKeys) impactKeys = [revision.key];
  // Re-plan the whole assignment when its scope changes before any effect.
  // Existing artifacts must stay attached for reconciliation, never reissued.
  const replan =
    prior &&
    !impactKeys &&
    !prior.work.some(
      (w) => w.artifactId || (w.kind === "session" && w.decision),
    );
  const steps = replan
    ? []
    : (prior?.work.filter((s) => s.kind !== "plan" && s.kind !== "route") ??
      []);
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
    for (let pass = 0; pass < steps.length; pass++)
      for (const s of steps)
        if (s.dependencies.some((k) => impacted.has(k))) impacted.add(s.key);
    for (const s of steps) {
      const change = revision?.key === s.key ? revision : undefined;
      if (
        impacted.has(s.key) &&
        s.kind === "document" &&
        s.state === "done" &&
        s.artifactId
      ) {
        if (!e.capabilities.includes("analysis"))
          throw new ConflictException("CAPABILITY_NOT_DELEGATED");
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction:
              "Return a complete new file incorporating the owner's correction. Preserve other details. Original request: " +
              s.instruction,
            dependencies: s.dependencies,
            target: s.target ?? Prisma.DbNull,
            replacesWorkId: s.id,
            sourceRefs: refsJson([...sourceRefs(s.sourceRefs), ...quotedRefs]),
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
      // Never broadcast a correction. A targeted change stays on one active turn.
      const assignment =
        s.kind === "session" && s.artifactId ? sessionTarget(s.target) : null;
      const live =
        s.kind === "session" &&
        s.artifactId &&
        authorizedAssignment(s, e) &&
        impactKeys?.includes(s.key)
          ? await tx.proboxAiTurn.findFirst({
              where: {
                sessionId: s.artifactId,
                status: "RUNNING",
                OR: [
                  { codexTurnId: { not: null } },
                  ...(assignment?.plugin === "image-editor" && !assignment.model
                    ? [{ session: { providerId: "anthropic" } }]
                    : []),
                ],
                session: {
                  employeeWorkId: s.id,
                  runLeaseExpiresAt: { gt: new Date() },
                  interruptRequestedAt: null,
                },
              },
              orderBy: { startedAt: "desc" },
            })
          : null;
      if (
        automatic &&
        s.kind === "session" &&
        s.artifactId &&
        impactKeys?.includes(s.key) &&
        !live
      )
        throw new ConflictException(
          "The selected session is no longer accepting guidance",
        );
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
              sessionId: live.sessionId,
              turnId: live.id,
              nativeTurnId: live.codexTurnId ?? "image:" + live.id,
              revision: run.revision,
              kind: "steer",
              questions: [],
              summary: text,
              fingerprint: fingerprint([
                run.id,
                run.revision,
                live.id,
                live.codexTurnId,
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
        const applied = !!s.artifactId;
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
            state: applied ? "blocked" : "queued",
            sourceRefs: applied
              ? (s.sourceRefs ?? Prisma.DbNull)
              : refsJson(change ? refs : quotedRefs),
            result: applied ? "PRIOR_EFFECT_REQUIRES_RECONCILIATION" : null,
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
        target: { deliverables },
        instruction: prior
          ? "Update the existing assignment. Retain prior requirements unless the latest correction changes them."
          : "Prepare the next actions.",
        sourceRefs: refsJson(quotedRefs),
      },
    });
  if (run.pro && steps.length)
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_verify",
        kind: "plan",
        title: "Verify revised work",
        instruction: "Check the revised result against the latest request.",
        dependencies: steps.map((s) => s.key),
        sourceRefs: refsJson(quotedRefs),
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
      employeeReaction?: string;
    }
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
          r.pro &&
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
          text.slice(0, r.pro && w.id === anchor?.resultWorkId ? 14000 : 6000),
        );
      }
      for (const m of messages) {
        if (!m?.resultWorkId || !hydrated.has(m.resultWorkId)) continue;
        const w = recentResults.find((result) => result.id === m.resultWorkId);
        for (const ref of sourceRefs(w?.sourceRefs))
          if (!present.has(key(ref))) {
            if (r.pro && ref.type === "attachment" && m.id !== anchor?.id) {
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
    selected.set(m.id, {
      id: m.id,
      role: m.role,
      text,
      sequence: m.sequence,
      ...(r.pro && m.reaction ? { employeeReaction: m.reaction } : {}),
    });
  }
  return [...selected.values()].sort((a, b) => a.sequence - b.sequence);
}
