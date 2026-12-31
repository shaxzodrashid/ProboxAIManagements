import { ConflictException } from "@nestjs/common";
import type {
  ProjectEmployee,
  EmployeeWork,
  EmployeeRun,
  Prisma,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { ModelCatalogService } from "../sessions/model-catalog.service";
import type { Tx } from "./employee-access";
import type { PreparedFile } from "./employee-attachments";
import type { InboxItem } from "./employee-conversation";
import { fingerprint } from "./employee-contract";
import { selectedChannel } from "./employee-channel-contract";
import { waitTarget } from "./employee-calendar";
import {
  saveMemory,
  forgetMemory,
  memoryVersion,
  savePersonalNotes,
} from "./employee-memory";
import { editReply } from "./employee-message-edit";
import { requiredOutcomes, verifyOutcomes } from "./employee-outcomes";
import { EmployeeModelError } from "./employee-model";
import { memoryVisibility } from "./employee-sources";
import { planningRows } from "./employee-planning";
import { replyAnswer } from "./employee-questions";
import {
  cancelPending,
  notice,
  reactToMessage,
  queueBrief,
  refreshRun,
  stoppedRuns,
} from "./employee-runs";
import { refsJson, sourceRefs, type SourceRef } from "./employee-search";
import { validateSelection } from "./employee-session-options";
import { sessionTarget } from "./employee-session-policy";
import { deliveredImages } from "./employee-revisions";
import { attachTurnFiles } from "./employee-turn-files";
import { confirmResend, type DeliveryChoices } from "./employee-deliveries";
import {
  mergeEvidence,
  validateEvidence,
  type TurnContext,
} from "./employee-turn-context";
import type { TurnReply, TurnResponse } from "./employee-turn-contract";
import {
  bindPlugin,
  pluginTarget,
  type PluginDiscoveries,
} from "./employee-plugins";

function invalid(): never {
  throw new EmployeeModelError("MODEL_PLAN_INVALID", true);
}

async function changeMemory(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  s: InboxItem,
  refs: SourceRef[],
  m: NonNullable<TurnReply["memory"]>,
) {
  const old = m.id
    ? await tx.employeeMemory.findFirst({
        where: { id: m.id, employeeId: e.id, revision: m.revision },
      })
    : null;
  if (
    m.id &&
    (!old ||
      !refs.some(
        (r) =>
          r.type === "memory" &&
          r.id === old.id &&
          r.version === memoryVersion(old),
      ))
  )
    invalid();
  if (old)
    refs.splice(
      refs.findIndex((r) => r.type === "memory" && r.id === old.id),
      1,
    );
  if (m.action === "forget") {
    await forgetMemory(tx, e, old!.id, old!.revision);
  } else {
    const text = m.text!.trim();
    const expiresAt = m.expiresAt
      ? new Date(m.expiresAt)
      : (old?.expiresAt ?? null);
    if (
      !text ||
      !s.run.message.text.includes(text) ||
      (expiresAt && expiresAt <= new Date())
    )
      invalid();
    const duplicate = old
      ? null
      : await tx.employeeMemory.findFirst({
          where: {
            ...(await memoryVisibility(tx, e, grants)).where,
            category: m.category!,
            text,
            expiresAt,
          },
          orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
        });
    const target = old ?? duplicate;
    // An explicit request to keep an existing agent note makes it the
    // owner's. Preserve one note and protect it from automatic corrections.
    if (duplicate?.agentAuthored) {
      const i = refs.findIndex(
        (r) => r.type === "memory" && r.id === duplicate.id,
      );
      if (i >= 0) refs.splice(i, 1);
    }
    const saved =
      duplicate && !duplicate.agentAuthored
        ? duplicate
        : await saveMemory(
            tx,
            e,
            grants,
            target?.id ?? randomUUID(),
            {
              title: Array.from(text.split("\n")[0]!).slice(0, 90).join(""),
              text,
              category: m.category!,
              pinned: target?.pinned ?? false,
              expectedRevision: target?.revision ?? 0,
              sourceMessageId: s.run.messageId,
            },
            expiresAt,
          );
    mergeEvidence(refs, [
      { type: "memory", id: saved.id, version: memoryVersion(saved) },
    ]);
  }
  // Do not leave a second, independently searchable copy in chat or the
  // generated topic title after correction, expiry or forgetting.
  const label = "Memory · " + m.action;
  await tx.employeeMessage.update({
    where: { id: s.run.messageId },
    data: { text: label },
  });
  await tx.employeeTopic.updateMany({
    where: { id: s.run.topicId, title: s.run.message.text.slice(0, 140) },
    data: { title: label },
  });
}

async function changeGoal(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  s: InboxItem,
  context: TurnContext,
  refs: SourceRef[],
  g: NonNullable<TurnReply["goal"]>,
  catalog: ModelCatalogService,
) {
  const observed = context.goals.find(
    (goal) => goal.runId === g.runId && goal.revision === g.revision,
  );
  if (!observed) invalid();
  const prior = await tx.employeeRun.findFirst({
    where: {
      id: g.runId,
      revision: g.revision,
      lane: "work",
      topic: { employeeId: e.id },
      message: { sequence: { lt: s.run.message.sequence } },
    },
    include: { work: true },
  });
  if (
    !prior ||
    prior.status !== observed.status ||
    (stoppedRuns.includes(prior.status) &&
      !(prior.status === "completed" && g.action === "revise")) ||
    (prior.status !== "completed" && prior.policyRevision !== e.revision) ||
    (s.run.message.replyToId && s.run.topicId !== prior.topicId) ||
    (await tx.employeeRun.count({
      where: {
        initiativeId: prior.initiativeId,
        revision: { gt: prior.revision },
      },
    }))
  )
    throw new ConflictException("GOAL_CHANGED");
  const step = prior.work.find((w) => w.key === g.stepKey);
  if (g.action === "answer" && s.run.message.replyToId) {
    const quoted = await tx.employeeMessage.findFirst({
      where: { id: s.run.message.replyToId, topicId: prior.topicId },
      select: { resultWork: { select: { kind: true, id: true } } },
    });
    if (
      quoted?.resultWork?.kind === "question" &&
      quoted.resultWork.id !== step?.id
    )
      invalid();
  }
  if (
    g.stepKey &&
    (!step ||
      !observed.steps.some(
        (w) =>
          w.key === step.key &&
          (!g.sessionChange || w.session) &&
          w.fence === step.fence &&
          w.state === step.state,
      ))
  )
    invalid();
  if (g.action === "cancel") {
    await cancelPending(tx, prior.id);
    return;
  }
  if (g.action === "answer") {
    if (
      !step ||
      step.kind !== "question" ||
      step.state !== "review" ||
      s.run.message.text.length > 2000
    )
      invalid();
    const evidence = sourceRefs(step.sourceRefs);
    await validateEvidence(tx, e, grants, evidence);
    mergeEvidence(
      evidence,
      refs.filter((r) => r.type === "attachment"),
    );
    const applied = await tx.employeeWork.updateMany({
      where: {
        id: step.id,
        fence: step.fence,
        state: "review",
        runId: prior.id,
      },
      data: {
        state: "done",
        decision: "answer",
        result: replyAnswer(step, s.run.message.text),
        sourceRefs: refsJson(evidence),
        reviewerId: e.ownerId,
        reviewedAt: new Date(),
        fence: { increment: 1 },
      },
    });
    if (!applied.count) throw new ConflictException("GOAL_CHANGED");
    await tx.employeeMessage.update({
      where: { id: s.run.messageId },
      data: { role: "decision" },
    });
    await refreshRun(tx, e, prior);
    return;
  }
  if (
    (!g.stepKey &&
      prior.work.some(
        (w) => w.artifactId || (w.kind === "session" && w.decision),
      )) ||
    (step?.artifactId &&
      (step.kind === "task" ||
        step.state === "denied" ||
        (step.state === "blocked" && step.kind !== "session")))
  )
    invalid();
  await tx.employeeMessage.update({
    where: { id: s.run.messageId },
    data: {
      topicId: prior.topicId,
      replyToId: s.run.message.replyToId ?? prior.messageId,
    },
  });
  const next = await tx.employeeRun.update({
    where: { id: s.runId },
    data: {
      topicId: prior.topicId,
      lane: "work",
      initiativeId: prior.initiativeId,
      revision: prior.revision + 1,
    },
  });
  await queueBrief(
    tx,
    e,
    next,
    s.run.message.text,
    prior,
    g.stepKey ? [g.stepKey] : undefined,
    refs,
    { catalog, sessionChange: g.sessionChange, automatic: true },
  );
  return next;
}

function verifyDelivery(
  deps: EmployeeWork[],
  answer: TurnReply,
  attached: Map<string, string>,
) {
  if (answer.blocked) return;
  const keys = new Set(answer.verifiedKeys ?? []);
  if (keys.size !== deps.length) invalid();
  for (const d of deps) {
    if (d.state !== "done" || !keys.has(d.key)) invalid();
    const refs = sourceRefs(d.sourceRefs);
    if (["task", "draft", "session", "document"].includes(d.kind)) {
      const type = d.kind === "document" ? "attachment" : d.kind;
      if (
        !d.artifactId ||
        !refs.some((r) => r.type === type && r.id === d.artifactId)
      )
        invalid();
      if (d.kind === "session" && sessionTarget(d.target).plugin) {
        const output = refs.find(
          (r) =>
            r.type === "revision" &&
            !sessionTarget(d.target).inputRevisionIds.includes(r.id) &&
            r.id === d.result,
        );
        if (
          !output ||
          (attached.get(d.id) !== output.id &&
            !answer.revisionIds?.includes(output.id))
        )
          invalid();
      }
    }
    if (d.kind === "schedule" && (!d.artifactId || d.decision !== "approve"))
      invalid();
    if (d.kind === "question" && d.decision !== "answer") invalid();
    if (
      d.kind === "plugin" &&
      (d.artifactId !== d.id ||
        !d.digest ||
        !d.result ||
        !["approve", "delegated"].includes(d.decision ?? ""))
    )
      invalid();
  }
}

export async function commitTurn(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
  grants: Set<string>,
  catalog: ModelCatalogService,
  context: TurnContext,
  refs: SourceRef[],
  prepared: Map<string, PreparedFile>,
  response: Exclude<TurnResponse, { tool: string } | { acknowledge: string }>,
  trace: string[],
  deliveries: DeliveryChoices = new Map(),
  discoveries: PluginDiscoveries = new Map(),
) {
  await validateEvidence(tx, e, grants, refs);
  const previous = await tx.employeeWork.findMany({
    where: { runId: s.runId, id: { not: s.id }, kind: { not: "progress" } },
  });
  const deps = previous.filter((w) => s.dependencies.includes(w.key));
  const required = [
    ...new Set([
      ...requiredOutcomes(s.target),
      ...("steps" in response ? (response.outcomes ?? []) : []),
    ]),
  ];
  if (
    deps.length !== s.dependencies.length ||
    deps.some((w) => w.state !== "done")
  )
    throw new ConflictException("DEPENDENCY_CHANGED");
  const target = {
    ...((s.target as Prisma.JsonObject | null) ?? {}),
    reads: trace,
  };
  let run: EmployeeRun = s.run;
  const channel = selectedChannel(
    "channel" in response ? response.channel : undefined,
    context.delivery,
  );
  if (context.allowNotes && response.notes?.length && !("memory" in response)) {
    await savePersonalNotes(
      tx,
      e,
      grants,
      s.run.message,
      refs,
      response.notes,
      "answer" in response && !response.goal && !response.blocked,
    );
  }
  if ("reaction" in response && response.reaction) {
    // The model chooses the emoji, never the recipient or message. Commit
    // it under the current lease in the same transaction as any new work.
    if (
      !context.allowReaction ||
      previous.length ||
      (!("steps" in response) && (s.kind !== "route" || run.lane !== "chat"))
    )
      invalid();
    await reactToMessage(
      tx,
      e,
      channel ? { ...run, deliveryChannel: channel } : run,
      response.reaction,
    );
  }
  if ("steps" in response) {
    const calls = new Set(
      previous
        .filter((w) => w.kind === "plugin")
        .map((w) => {
          const {
            selector,
            dependency,
            tool,
            arguments: args,
          } = w.target as Prisma.JsonObject;
          return JSON.stringify(
            pluginTarget({ selector, dependency, tool, arguments: args }),
          );
        }),
    );
    for (const step of response.steps) {
      if (
        context.readOnly &&
        !["search", "task_check", "read_file", "browser"].includes(step.kind)
      )
        invalid();
      if (
        step.kind === "schedule" &&
        (s.run.message.role !== "owner" ||
          refs.some((r) => r.type === "attachment"))
      )
        invalid();
      if (
        step.kind === "wait" &&
        (s.run.message.role !== "owner" ||
          Date.parse(waitTarget(step.target).until) <= Date.now())
      )
        invalid();
      if (step.kind === "plugin") {
        const id = JSON.stringify(pluginTarget(step.target));
        if (!e.capabilities.includes("plugin") || calls.has(id)) invalid();
        calls.add(id);
      }
      if (step.kind === "session") {
        const t = sessionTarget(step.target, true);
        try {
          validateSelection(catalog, t);
        } catch {
          invalid();
        }
        if (t.sandbox === "danger-full-access") invalid();
        if (t.plugin && !e.capabilities.includes("search")) invalid();
        const ids = t.inputRevisionIds;
        const attachments = ids.length
          ? await tx.employeeAttachment.findMany({
              where: {
                id: {
                  in: refs
                    .filter((r) => r.type === "attachment")
                    .map((r) => r.id),
                },
                message: { topic: { employeeId: e.id } },
                libraryRevisionId: { in: ids },
              },
              select: { libraryRevisionId: true },
            })
          : [];
        if (
          ids.some(
            (id) =>
              !prepared.has(id) &&
              !attachments.some((f) => f.libraryRevisionId === id),
          )
        )
          invalid();
      }
      if (
        ["session", "task", "draft", "document", "schedule"].includes(
          step.kind,
        ) &&
        previous.some(
          (w) =>
            w.kind === step.kind &&
            (w.key === step.key || w.instruction === step.instruction),
        )
      )
        invalid();
    }
    // Reissuing a completed investigation under a new key is not progress.
    // Independent agents in a single batch may corroborate one another.
    if (
      response.steps.every(
        (step) =>
          ["analysis", "subagent"].includes(step.kind) &&
          deps.some(
            (w) =>
              w.kind === step.kind &&
              w.instruction.trim() === step.instruction.trim(),
          ),
      )
    )
      throw new ConflictException("MODEL_NO_PROGRESS");
    const acceptance = context.acceptance ?? response.acceptance;
    const rows = planningRows(s, e, response, refs, previous, {
      acceptance,
      readOnly: context.readOnly,
      ...(required.length ? { requiredOutcomes: required } : {}),
    });
    if (!rows) invalid();
    for (const row of rows) {
      if (row.kind === "plugin")
        row.target = bindPlugin(row.target, discoveries) ?? invalid();
    }
    run = await tx.employeeRun.update({
      where: { id: s.runId },
      data: { lane: "work", ...(channel ? { deliveryChannel: channel } : {}) },
    });
    await tx.employeeWork.createMany({ data: rows });
    await tx.employeeWork.update({
      where: { id: s.id },
      data: {
        state: "done",
        leaseUntil: null,
        result: null,
        sourceRefs: refsJson(refs),
        target: {
          ...target,
          acceptance,
          ...(required.length ? { requiredOutcomes: required } : {}),
        },
      },
    });
  } else if ("reaction" in response) {
    if (required.length) throw new ConflictException("DELIVERABLE_NOT_PLANNED");
    await tx.employeeWork.update({
      where: { id: s.id },
      data: {
        kind: "chat",
        state: "done",
        leaseUntil: null,
        result: null,
        sourceRefs: refsJson(refs),
        digest: fingerprint([run.messageId, response.reaction]),
        target: { ...target, delivery: run.messageId },
      },
    });
  } else {
    if (
      (response.memory || response.goal) &&
      (!context.allowChanges || s.run.message.role !== "owner")
    )
      invalid();
    if (
      response.edit &&
      (!context.allowChanges || !trace.includes("message.read"))
    )
      invalid();
    const editReceipt = response.edit
      ? await editReply(tx, s, e.id, response.edit, refs)
      : undefined;
    const attached = await deliveredImages(tx, e, deps);
    verifyDelivery(deps, response, attached);
    const delivered = new Set(attached.values());
    const files = (response.revisionIds ?? [])
      .filter((id) => !delivered.has(id))
      .map((id) => prepared.get(id) ?? invalid());
    const resent = response.resend
      ? await confirmResend(tx, e, grants, s, response.resend, deliveries)
      : undefined;
    if (response.memory)
      await changeMemory(tx, e, grants, s, refs, response.memory);
    if (response.goal)
      run =
        (await changeGoal(
          tx,
          e,
          grants,
          s,
          context,
          refs,
          response.goal,
          catalog,
        )) ?? run;
    // Store source-dependent prose only on the work. Inbox reads rehydrate
    // it after checking every reference, including the delivered revision.
    const receipt = await notice(
      tx,
      e,
      run,
      "result:" + s.id,
      refs.length || files.length ? "" : response.answer,
      "employee",
      s.id,
      channel,
    );
    mergeEvidence(
      refs,
      await attachTurnFiles(tx, e, grants, receipt.id, files),
    );
    const blocked = !!response.blocked;
    if (!blocked)
      await verifyOutcomes(
        tx,
        required,
        deps,
        receipt.id,
        run.topicId,
        run.messageId,
      );
    await tx.employeeWork.update({
      where: { id: s.id },
      data: {
        kind: response.memory
          ? "memory"
          : s.kind === "route" && !response.goal?.action
            ? "chat"
            : s.kind,
        state: blocked ? "blocked" : "done",
        leaseUntil: null,
        result: response.answer,
        sourceRefs: refsJson(refs),
        digest: fingerprint([
          response.answer,
          refsJson(refs),
          ...(resent ? [resent] : []),
        ]),
        target: {
          ...target,
          verifiedKeys: response.verifiedKeys ?? [],
          delivery: receipt.id,
          ...(resent ? { resent } : {}),
          ...(editReceipt ? { editReceipt } : {}),
          ...(response.memory ? { memoryAction: response.memory.action } : {}),
          ...(response.goal ? { goal: response.goal } : {}),
        },
      },
    });
  }
  await refreshRun(tx, e, run);
}
