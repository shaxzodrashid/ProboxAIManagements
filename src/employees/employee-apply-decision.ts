import { ConflictException } from "@nestjs/common";
import type { ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { historyText } from "../sessions/session-history";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import {
  activityText,
  cancellationText,
  recentCompletions,
  workProgress,
} from "./employee-chat";
import { fileRef } from "./employee-attachments";
import { sourceRefs, searchSources, refsJson } from "./employee-search";
import { checkedDecision, type Decision } from "./employee-routing";
import {
  clarifications,
  chatGreeting,
  excerpt,
  understood,
  routingTarget,
  type Conversation,
  type InboxItem,
} from "./employee-conversation";
import {
  cancelPending,
  deliverTaskCheck,
  notice,
  queueBrief,
  refreshRun,
  stoppedRuns,
} from "./employee-runs";
import { authorizedAssignment, sessionTarget } from "./employee-session-policy";
import { replyAnswer, displayQuestion } from "./employee-questions";
import { scheduleList } from "./employee-calendar";
import { checkTasks } from "./employee-task-check";

type Result = {
  value: Decision;
  inputTokens: number | null;
  outputTokens: number | null;
};
export async function applyDecision(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
  grants: Set<string>,
  context: Conversation,
  result: Result,
  catalog: ModelCatalogService,
) {
  const d = checkedDecision(context.input, result.value);
  const selected = routingTarget(context, d);
  const verified = selected
    ? await tx.employeeRun.findFirst({
        where: {
          id: selected.id,
          revision: selected.revision,
          initiativeId: selected.initiativeId,
          lane: "work",
          topic: { employeeId: e.id },
        },
        include: { work: true },
      })
    : null;
  const prior =
    verified &&
    (!stoppedRuns.includes(verified.status) ||
      verified.status === "completed" ||
      (verified.status === "needs_verification" &&
        ["chat", "lookup", "resend", "status", "recap"].includes(d.action))) &&
    !(await tx.employeeRun.count({
      where: {
        initiativeId: verified.initiativeId,
        revision: { gt: verified.revision },
      },
    }))
      ? verified
      : null;
  const { message } = s.run;
  const meta = s.target as { acceptedTopicId: string; language: string };
  const options = context.candidates
    .filter((c) => !stoppedRuns.includes(c.status))
    .slice(0, 4);
  const finalize = (action: Decision["action"]) =>
    tx.employeeWork.update({
      where: { id: s.id },
      data: {
        state: "done",
        leaseUntil: null,
        result: null,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        target: {
          acceptedTopicId: meta.acceptedTopicId,
          action,
          language: d.language,
          confidence: d.confidence,
          ...(prior && action !== "clarify"
            ? { targetId: prior.id, targetRevision: prior.revision }
            : {}),
          ...(d.stepKey && action !== "clarify" ? { stepKey: d.stepKey } : {}),
          ...(action === "clarify" && options.length > 1
            ? { options: options.map((c) => c.id) }
            : {}),
          ...(action === "revise" && d.resolvesChange && context.change
            ? { clarificationId: context.change.run.message.id }
            : {}),
          deliverables: d.deliverables,
        },
      },
    });
  async function clarify() {
    await finalize("clarify");
    const prompt = {
      en: "Which assignment do you mean? You can reply with its number.",
      ru: "Какое задание вы имеете в виду? Можно ответить номером.",
      uz: "Qaysi topshiriqni nazarda tutyapsiz? Raqamini yozishingiz mumkin.",
    }[d.language];
    const choices = options.map(
      (c, i) =>
        i +
        1 +
        ". " +
        excerpt(c.message.text, 100).replace(/([\\*_~\x60[\]<>])/gu, "\\$1"),
    );
    await notice(
      tx,
      e,
      s.run,
      "clarify",
      options.length > 1
        ? [prompt, ...choices].join("\n")
        : d.action === "clarify" && context.input.focus
          ? {
              en: "What would you like me to do next with this assignment? I’ve left it unchanged.",
              ru: "Что мне сделать дальше с этим заданием? Я ничего не изменил.",
              uz: "Bu topshiriq bo‘yicha keyin nima qilay? Hech narsani o‘zgartirmadim.",
            }[d.language]
          : options.length || context.anchor || context.missingAnchor
            ? clarifications[d.language]
            : {
                en: "What would you like me to do? If you mean an earlier request, reply to that message so I can pick it up.",
                uz: "Nima qilishimni xohlaysiz? Avvalgi so‘rovni nazarda tutgan bo‘lsangiz, o‘sha xabarga javob yozing.",
                ru: "Что мне нужно сделать? Если речь о прошлом поручении, ответьте на то сообщение.",
              }[d.language],
    );
    await refreshRun(tx, e, s.run);
  }
  const changes = ["revise", "answer", "cancel"].includes(d.action);
  if (
    d.action === "clarify" ||
    context.missingAnchor ||
    (changes && context.staleChoice) ||
    (selected && !prior) ||
    (changes &&
      (!prior ||
        !selected ||
        (prior.status !== "completed" && prior.policyRevision !== e.revision) ||
        (prior.status === "completed" && d.action !== "revise"))) ||
    (context.focusId &&
      !["chat", "lookup", "resend", "status", "recap"].includes(d.action))
  )
    return clarify();

  const step = d.stepKey
    ? prior?.work.find((w) => w.key === d.stepKey)
    : undefined;
  if (d.stepKey && !step) return clarify();
  let impactKeys = d.stepKey ? [d.stepKey] : undefined;
  if (d.action === "revise" && prior) {
    const specialists = prior.work.filter(
      (w) =>
        w.kind === "session" &&
        w.artifactId &&
        authorizedAssignment(w, e) &&
        ["leased", "queued"].includes(w.state),
    );
    // Select at most one existing effect. Never broadcast an edit across
    // several deliverables or silently create a replacement shared Task.
    const effects = prior.work.filter(
      (w) => w.artifactId && !["plan", "route"].includes(w.kind),
    );
    const relevant = effects.filter((w) => {
      if (!d.deliverables.length) return true;
      if (w.kind === "draft") return d.deliverables.includes("draft");
      if (w.kind === "task") return d.deliverables.includes("task");
      if (w.kind === "document") return d.deliverables.includes("document");
      if (w.kind !== "session") return false;
      const plugin = sessionTarget(w.target).plugin;
      return d.deliverables.includes(
        plugin === "image-editor"
          ? "image"
          : plugin === "video"
            ? "video"
            : "session",
      );
    });
    if (!step && effects.length) {
      if (relevant.length !== 1) return clarify();
      impactKeys = [relevant[0]!.key];
    }
    if (
      impactKeys &&
      effects.some(
        (w) =>
          impactKeys!.includes(w.key) &&
          (w.kind === "task" ||
            (w.kind === "session" &&
              w.state !== "done" &&
              !specialists.some((t) => t.id === w.id))),
      )
    )
      return clarify();
    if (
      prior.work.some(
        (w) =>
          w.artifactId &&
          (w.state === "blocked" || w.state === "denied") &&
          (!impactKeys || impactKeys.includes(w.key)),
      )
    )
      return clarify();
  }
  const questions =
    prior?.work.filter(
      (w) =>
        w.kind === "question" &&
        w.state === "review" &&
        (!step || w.id === step.id),
    ) ?? [];
  if (d.action === "answer") {
    const q = questions[0];
    if (
      !q ||
      questions.length !== 1 ||
      !context.readable.has(q.id) ||
      !selected?.work.some((w) => w.id === q.id && w.fence === q.fence) ||
      message.text.length > 2000
    )
      return clarify();
    const refs = sourceRefs(q.sourceRefs);
    if (
      refs.length &&
      (await searchSources(tx, e, grants, { q: "" }, refs)).length !==
        refs.length
    )
      return clarify();
  }
  let brief = message.text;
  if (d.action === "revise" && d.resolvesChange && context.change) {
    const original = context.change;
    const claimed = await tx.employeeWork.updateMany({
      where: {
        id: original.id,
        state: "done",
        target: { equals: original.target! },
      },
      data: {
        target: {
          ...(original.target as Record<string, string>),
          resolvedBy: s.runId,
        },
      },
    });
    if (claimed.count !== 1) return clarify();
    brief = original.run.message.text + "\n" + message.text;
  }
  // The intake receipt keeps stable IDs. Attach conversational replies to
  // their chosen topic only after validating its live initiative and version.
  const related =
    prior ??
    (context.input.focus &&
    context.candidates[0] &&
    ["status", "recap", "chat", "lookup"].includes(d.action)
      ? await tx.employeeRun.findFirst({
          where: {
            id: context.candidates[0].id,
            lane: "work",
            topic: { employeeId: e.id },
          },
        })
      : null);
  const inferred =
    d.useLastReply && !context.anchor ? context.lastReply : undefined;
  if (d.useLastReply && !context.anchor && !inferred) return clarify();
  const refs = sourceRefs(s.sourceRefs);
  const upload = d.upload
    ? context.uploads.find((u) => u.label === d.upload)
    : undefined;
  if (d.upload && !upload) return clarify();
  if (upload) {
    const file = await tx.employeeAttachment.findFirst({
      where: {
        id: upload.file.id,
        sha256: upload.file.sha256,
        messageId: upload.message.id,
        message: {
          role: "owner",
          topicId: upload.message.topicId,
          topic: { employeeId: e.id },
          sequence: { lt: message.sequence },
        },
      },
      select: { id: true, sha256: true },
    });
    if (
      !file ||
      (await searchSources(tx, e, grants, { q: "" }, [fileRef(file)]))
        .length !== 1
    )
      throw new ConflictException("SOURCE_CHANGED");
    refs.unshift(fileRef(file));
  }
  if (inferred) {
    const source = await tx.employeeMessage.findFirst({
      where: {
        id: inferred.id,
        topic: { employeeId: e.id },
        role: "employee",
        sequence: { lt: message.sequence },
      },
      select: { resultWork: { select: { kind: true, sourceRefs: true } } },
    });
    if (
      !source ||
      (source.resultWork?.kind === "task_check" &&
        !e.capabilities.includes("search"))
    )
      return clarify();
    const evidence = sourceRefs(source.resultWork?.sourceRefs);
    if (
      evidence.length &&
      (await searchSources(tx, e, grants, { q: "" }, evidence)).length !==
        evidence.length
    )
      return clarify();
    refs.push(...evidence);
  }
  const topicId =
    related?.topicId ??
    context.anchor?.topicId ??
    inferred?.topicId ??
    upload?.message.topicId ??
    (["chat", "lookup", "resend", "status", "recap"].includes(d.action)
      ? context.chatTopic
      : undefined) ??
    s.run.topicId;
  if (
    topicId !== s.run.topicId ||
    ((related || upload) && !message.replyToId) ||
    message.language !== d.language
  ) {
    await tx.employeeMessage.update({
      where: { id: message.id },
      data: {
        topicId,
        language: d.language,
        ...(inferred ? { replyToId: inferred.id } : {}),
        ...(upload && !message.replyToId && !related
          ? { replyToId: upload.message.id }
          : {}),
        ...(!message.replyToId && related
          ? { replyToId: related.messageId }
          : {}),
      },
    });
  }
  const revision = d.action === "revise" ? prior : null;
  const run = await tx.employeeRun.update({
    where: { id: s.runId },
    data: {
      topicId,
      lane: d.action === "assign" || revision ? "work" : "chat",
      ...(revision
        ? {
            initiativeId: revision.initiativeId,
            revision: revision.revision + 1,
            calls: { increment: revision.calls },
          }
        : {}),
    },
  });
  await finalize(d.action);
  // A focused explanation needs the owner's question and the actual failure.
  // Explicit /status and API status reads remain deterministic and model-free.
  async function queueReply(initiativeId?: string) {
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_chat",
        kind: "chat",
        title: "Chat",
        instruction:
          "Answer the question directly. This is a read-only conversation.",
        sourceRefs: refsJson(refs),
        target: {
          ...(initiativeId ? { initiativeId } : {}),
          lookup: d.action === "lookup",
          ...(d.action === "resend"
            ? { deliveryOnly: true, readOnly: true }
            : {}),
          ...(d.query ? { query: d.query } : {}),
        },
      },
    });
  }
  switch (d.action) {
    case "resend": {
      await queueReply(related?.initiativeId);
      break;
    }
    case "schedules": {
      await notice(tx, e, run, "status", await scheduleList(tx, e, d.language));
      break;
    }
    case "recap":
    case "status": {
      const progress = await workProgress(
        tx,
        e,
        related,
        context.anchor?.topicId,
        d.language,
      );
      if (
        progress.items.length === 1 &&
        progress.total === 1 &&
        (related || d.action === "status") &&
        (progress.items[0]!.failure ||
          progress.items[0]!.recentFailures?.length ||
          progress.items[0]!.status === "needs_verification")
      ) {
        const focus =
          related ??
          context.candidates.find((c) => c.id === progress.items[0]!.id);
        if (focus) {
          await queueReply(focus.initiativeId);
          break;
        }
      }
      const retrospective = d.action === "recap" && !related && !context.anchor;
      const recent =
        retrospective || (!related && !context.anchor && !progress.total)
          ? await recentCompletions(
              tx,
              e,
              grants,
              message,
              retrospective ? 3 : 1,
            )
          : [];
      await notice(
        tx,
        e,
        run,
        "status",
        activityText(
          progress,
          recent,
          d.language,
          message.timezone,
          retrospective,
        ),
      );
      break;
    }
    case "chat":
    case "lookup": {
      if (
        d.action === "lookup" &&
        d.taskCheck &&
        !context.input.attachmentCount
      ) {
        if (!e.capabilities.includes("search")) {
          await notice(
            tx,
            e,
            run,
            "reply",
            {
              en: "I can’t check the board until you enable project search in the agent settings.",
              ru: "Чтобы я мог проверить доску, включите поиск по проекту в настройках агента.",
              uz: "Doskani tekshirishim uchun agent sozlamalarida loyiha bo‘yicha qidiruvni yoqing.",
            }[d.language],
          );
          break;
        }
        const report = await checkTasks(
          tx,
          e,
          d.taskCheck,
          d.language,
          message.timezone,
          new Date(),
        );
        await deliverTaskCheck(tx, e, run, d.taskCheck, report);
        return;
      }
      // A shortcut is for standalone small talk. A status follow-up needs
      // the actual previous turn, and a greeting must not name the owner after us.
      const reply = d.reply && chatGreeting(historyText(d.reply), e.name);
      if (
        reply &&
        !context.input.attachmentCount &&
        !message.replyToId &&
        !related &&
        !d.deliverables.length &&
        !context.lastReply?.requestKey.endsWith(":status") &&
        !reply
          .normalize("NFKC")
          .toLowerCase()
          .includes(e.name.normalize("NFKC").toLowerCase())
      ) {
        await notice(tx, e, run, "reply", reply);
        break;
      }
      await queueReply(related?.initiativeId);
      break;
    }
    case "cancel": {
      const status = await cancelPending(tx, prior!.id);
      await notice(tx, e, run, "cancel", cancellationText(status, d.language));
      break;
    }
    case "answer": {
      const q = questions[0]!;
      await tx.employeeWork.update({
        where: { id: q.id },
        data: {
          state: "done",
          decision: "answer",
          result: replyAnswer(q, message.text),
          sourceRefs: refsJson([
            ...sourceRefs(q.sourceRefs),
            ...refs.filter((r) => r.type === "attachment"),
          ]),
          reviewerId: e.ownerId,
          reviewedAt: new Date(),
          fence: { increment: 1 },
        },
      });
      await tx.employeeMessage.update({
        where: { id: message.id },
        data: { role: "decision" },
      });
      await notice(
        tx,
        e,
        run,
        "ack",
        {
          en: "Got it. I’ll use that answer and continue.",
          ru: "Понял, продолжу с учётом ответа.",
          uz: "Tushundim. Javobingizni hisobga olib davom etaman.",
        }[d.language],
      );
      await refreshRun(tx, e, prior!);
      break;
    }
    case "assign":
    case "revise": {
      if (
        d.question &&
        d.action === "assign" &&
        historyText(d.question) === d.question
      ) {
        const target = d.options ? { options: d.options } : null;
        const prompt = displayQuestion({ instruction: d.question, target });
        const question = await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: "clarification",
            kind: "question",
            state: "review",
            title: "Clarification",
            instruction: d.question,
            result: prompt,
            ...(target ? { target } : {}),
            sourceRefs: refsJson(refs),
          },
        });
        await notice(
          tx,
          e,
          run,
          "question",
          refs.length ? "Decision requested." : prompt,
          "employee",
          question.id,
        );
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            kind: "plan",
            key: "_plan",
            title: "Plan the clarified brief",
            dependencies: ["clarification"],
            instruction:
              "Complete the original request using the owner's answer.",
            sourceRefs: refsJson(refs),
            target: { deliverables: d.deliverables },
          },
        });
        break;
      }
      await notice(
        tx,
        e,
        run,
        "ack",
        understood(brief, d.language, !!revision, d.understanding),
      );
      await queueBrief(tx, e, run, brief, revision, impactKeys, refs, {
        catalog,
        sessionChange: d.sessionChange,
        deliverables: d.deliverables,
        automatic: true,
      });
      return;
    }
  }
  await refreshRun(tx, e, run);
}
