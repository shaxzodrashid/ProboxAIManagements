import { ConflictException, HttpException } from "@nestjs/common";
import { type ProjectEmployee } from "@prisma/client";
import { isUUID } from "class-validator";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import type { MessageReads } from "./employee-message-reads";
import { agentDeliveryOptions } from "./employee-channels";
import {
  type InboxItem,
  type ReactionContext,
  excerpt,
  reactionContext,
} from "./employee-conversation";
import {
  currentSessions,
  mergeEvidence,
  readableWork,
  sessionSummary,
} from "./employee-context-summary";
import {
  readProjectText,
  searchSourcePage,
  searchSources,
  type SourceRef,
} from "./employee-search";
import { requiredOutcomes } from "./employee-outcomes";
import { requiredFiles } from "./employee-deliverable-request";
import { displayQuestion } from "./employee-questions";
import { keywordsOf } from "./employee-terms";
import { memoryVersion, memoryVisibility } from "./employee-sources";
import { memoryCategories } from "./employee.dto";
import { relatedMessages } from "./employee-recall";
import { TURN_SESSION_TOOLS, readTurnSessions } from "./employee-turn-sessions";
import { TURN_FILE_TOOLS, searchTurnFiles } from "./employee-turn-files";
import type { TurnRead } from "./employee-turn-contract";
import { liveStages } from "./employee-stage";
import {
  onlyDocument,
  recoverableReplyReasons,
  retryDocument,
} from "./employee-document-recovery";
import { stepFailure } from "./employee-failures";
import { fingerprint, plain, workTitle } from "./employee-contract";
import { attachmentFields, fileRef } from "./employee-attachments";
import {
  DELIVERY_TOOLS,
  postedFiles,
  readDeliveries,
  type DeliveryChoices,
} from "./employee-deliveries";

export { mergeEvidence };

export async function validateEvidence(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  refs: SourceRef[],
) {
  if (
    refs.length &&
    (await searchSources(tx, e, grants, { q: "" }, refs)).length !== refs.length
  )
    throw new ConflictException("SOURCE_CHANGED");
}

// Fit whole records in priority order, keeping handles for paginated reads.
// The current request and pinned quote have their own space outside this pool.
function fit<T>(items: T[], room: number) {
  const selected: T[] = [];
  for (const item of items) {
    const size = JSON.stringify(item).length;
    if (size <= room) {
      selected.push(item);
      room -= size;
    }
  }
  return selected;
}

export async function turnContext(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
  grants: Set<string>,
  messageReads?: MessageReads,
) {
  const { message } = s.run;
  const meta = s.target as {
    allowReaction?: boolean;
    statusRequest?: boolean;
    readOnly?: boolean;
    focusRunId?: string;
    unavailableQuote?: boolean;
    acceptance?: string;
  } | null;
  const child = s.kind === "subagent";
  const readOnly = child || !!meta?.readOnly;
  const allowChanges =
    message.role === "owner" &&
    !readOnly &&
    s.kind === "route" &&
    !s.dependencies.length;
  const search = e.capabilities.includes("search");
  const scope = {
    topic: { employeeId: e.id },
    lane: "work",
    message: { sequence: { lt: message.sequence } },
  };
  const select = {
    id: true,
    messageId: true,
    revision: true,
    status: true,
    updatedAt: true,
    policyRevision: true,
    deliveryChannel: true,
    topicId: true,
    message: { select: { text: true } },
    work: {
      where: { kind: { notIn: ["route", "plan", "summary", "progress"] } },
      select: {
        key: true,
        kind: true,
        state: true,
        fence: true,
        artifactId: true,
        target: true,
        sourceRefs: true,
      },
      orderBy: { createdAt: "desc" as const },
      take: 12,
    },
  };
  const [previous, active, finished, focus, related] = await Promise.all([
    child
      ? []
      : tx.employeeMessage.findMany({
          where: {
            topic: { employeeId: e.id },
            sequence: { lt: message.sequence },
            topicId: { not: s.run.topicId },
            NOT: [
              { requestKey: { contains: ":attention:" } },
              { requestKey: { endsWith: ":ack" } },
            ],
          },
          orderBy: { sequence: "desc" },
          take: 16,
          select: {
            id: true,
            role: true,
            reaction: true,
            reactionRevision: true,
            editRevision: true,
            resultWorkId: true,
            ownerReaction: true,
            text: true,
            replyToId: true,
            sequence: true,
            resultWork: {
              select: {
                kind: true,
                result: true,
                sourceRefs: true,
                instruction: true,
                target: true,
                artifactId: true,
              },
            },
          },
        }),
    child
      ? []
      : tx.employeeRun.findMany({
          where: {
            ...scope,
            status: {
              in: [
                "queued",
                "running",
                "waiting",
                "blocked",
                "needs_verification",
              ],
            },
          },
          select,
          orderBy: { updatedAt: "desc" },
          take: 32,
        }),
    child
      ? []
      : tx.employeeRun.findMany({
          where: { ...scope, status: "completed" },
          select,
          orderBy: { updatedAt: "desc" },
          take: 12,
        }),
    !child && (meta?.focusRunId || message.replyToId)
      ? tx.employeeRun.findFirst({
          where: {
            ...scope,
            ...(meta?.focusRunId
              ? { id: meta.focusRunId }
              : { topicId: s.run.topicId }),
            status: { not: "superseded" },
          },
          select,
          orderBy: { createdAt: "desc" },
        })
      : null,
    child ? { items: [] } : relatedMessages(tx, e.id, s, message.text, 0, true),
  ]);
  const terms = keywordsOf(message.text).slice(0, 12);
  const score = (r: (typeof active)[number]) =>
    (r.id === focus?.id ? 1000 : 0) +
    (r.status === "completed" ? 0 : 3) +
    terms.filter((t) => r.message.text.toLowerCase().includes(t)).length;
  const sorted = [
    ...new Map(
      [...(focus ? [focus] : []), ...active, ...finished].map((r) => [r.id, r]),
    ).values(),
  ].sort((a, b) => score(b) - score(a));
  // A rejected follow-up stays in the conversation lane. It is not a
  // failed assignment, so goal.inspect cannot explain it. Expose only a
  // known reason against a recent owner message or the exact quoted one.
  const recentOwnerIds = previous
    .filter((m) => m.role === "owner")
    .slice(0, 3)
    .map((m) => m.id);
  const refresh = allowChanges ? retryDocument(s.target) : undefined;
  let inferredFailure: string | undefined;
  if (refresh?.recoveryOf) recentOwnerIds.push(refresh.recoveryOf);
  if (message.replyToId && !child && !meta?.unavailableQuote) {
    recentOwnerIds.push(message.replyToId);
    // A quoted failure notice belongs to the owner's failed request. It is
    // in this topic, which is intentionally excluded from cross-topic recall.
    const quoted = await tx.employeeMessage.findFirst({
      where: {
        id: message.replyToId,
        role: "employee",
        topicId: s.run.topicId,
        topic: { employeeId: e.id },
        sequence: { lt: message.sequence },
      },
      select: {
        replyToId: true,
        resultWork: { select: { runId: true, key: true, kind: true } },
      },
    });
    if (quoted?.replyToId) recentOwnerIds.push(quoted.replyToId);
    // An owner may quote the brief or its delivered report when asking
    // about a failed correction. Never guess between two failures or
    // substitute a nearby topic, revision, status notice or other output.
    const doc = focus && onlyDocument(focus.work);
    if (
      allowChanges &&
      !refresh?.recoveryOf &&
      focus &&
      doc &&
      focus.id === meta?.focusRunId &&
      focus.topicId === s.run.topicId &&
      focus.policyRevision === e.revision &&
      focus.deliveryChannel === "app" &&
      s.run.deliveryChannel === "app" &&
      ["queued", "running", "waiting", "blocked", "completed"].includes(
        focus.status,
      ) &&
      (message.replyToId === focus.messageId ||
        (quoted?.replyToId === focus.messageId &&
          quoted.resultWork?.runId === focus.id &&
          quoted.resultWork.kind === "document" &&
          quoted.resultWork.key === doc.key))
    ) {
      const matches = await tx.employeeRun.findMany({
        where: {
          topicId: focus.topicId,
          topic: { employeeId: e.id },
          lane: "chat",
          status: "blocked",
          deliveryChannel: "app",
          policyRevision: e.revision,
          message: {
            role: "owner",
            replyToId: { not: null },
            sequence: { lt: message.sequence },
          },
          work: {
            every: { key: "_route" },
            some: {
              key: "_route",
              kind: { in: ["route", "chat"] },
              state: "blocked",
              artifactId: null,
              AND: [
                { target: { path: ["focusRunId"], equals: focus.id } },
                { target: { path: ["readOnly"], equals: false } },
              ],
              OR: [
                { result: { in: [...recoverableReplyReasons] } },
                {
                  target: {
                    path: ["blockReason"],
                    equals: "DELIVERY_UNVERIFIED",
                  },
                },
              ],
            },
          },
        },
        select: { messageId: true },
        take: 2,
      });
      recentOwnerIds.length = 0;
      if (matches.length === 1) {
        inferredFailure = matches[0]!.messageId;
        recentOwnerIds.push(inferredFailure);
      }
    }
  }
  const failedReplies =
    s.kind === "route" && message.role === "owner" && recentOwnerIds.length
      ? await tx.employeeWork.findMany({
          where: {
            kind: { in: ["route", "chat"] },
            state: "blocked",
            run: {
              lane: "chat",
              status: "blocked",
              topic: { employeeId: e.id },
              messageId: { in: recentOwnerIds },
              message: { role: "owner", sequence: { lt: message.sequence } },
            },
          },
          select: {
            kind: true,
            artifactId: true,
            sourceRefs: true,
            result: true,
            decision: true,
            target: true,
            fence: true,
            updatedAt: true,
            run: {
              select: {
                messageId: true,
                policyRevision: true,
                deliveryChannel: true,
                message: { select: { replyToId: true } },
              },
            },
          },
        })
      : [];
  const readable = await readableWork(tx, e, grants, [
    ...previous.flatMap((m) => (m.resultWork ? [m.resultWork] : [])),
    ...sorted.flatMap((goal) => goal.work),
    ...failedReplies,
  ]);
  const replyFailures = failedReplies.flatMap((w) => {
    const reason = stepFailure(w);
    if (!reason || !readable(w)) return [];
    const failedTarget = w.target as {
      focusRunId?: string;
      readOnly?: boolean;
    } | null;
    const source =
      allowChanges &&
      !failedTarget?.readOnly &&
      w.run.message.replyToId &&
      w.run.deliveryChannel === "app" &&
      s.run.deliveryChannel === "app" &&
      w.run.policyRevision === e.revision &&
      recoverableReplyReasons.has(reason)
        ? sorted.find(
            (goal) =>
              goal.id === failedTarget?.focusRunId &&
              goal.deliveryChannel === "app" &&
              goal.policyRevision === e.revision,
          )
        : undefined;
    const document = source && onlyDocument(source.work);
    if (
      w.run.messageId === inferredFailure &&
      (!document || !readable(document))
    )
      return [];
    return [
      {
        messageId: w.run.messageId,
        reason,
        at: w.updatedAt,
        ...(source && document && readable(document)
          ? {
              recovery: {
                fence: w.fence,
                runId: source.id,
                revision: source.revision,
                stepKey: document.key,
              },
            }
          : {}),
      },
    ];
  });
  const goals = fit(
    sorted.map(({ id, revision, status, updatedAt, message: brief, work }) => ({
      runId: id,
      revision,
      status,
      updatedAt,
      brief: excerpt(brief.text, 520),
      steps: work.filter(readable).map((w) => ({
        key: w.key,
        kind: w.kind,
        state: w.state,
        fence: w.fence,
        ...sessionSummary(w, e, grants),
      })),
    })),
    12000,
  );
  const history: ({
    id: string;
    role: string;
    sequence: number;
    replyToId: string | null;
    requiresRead?: true;
    text?: string;
  } & ReactionContext)[] = [];
  let room = 6000;
  for (const m of previous) {
    const w = m.resultWork;
    const evidence = w ? readable(w)?.refs : [];
    if (!evidence) continue;
    // Cross-topic answers with private sources are retrievable by handle.
    // Automatically inheriting their refs would make every subsequent reply
    // dependent on every earlier file, memory and live Session.
    if (evidence.length) {
      history.push({
        id: m.id,
        role: m.role,
        replyToId: m.replyToId,
        sequence: m.sequence,
        requiresRead: true,
      });
      continue;
    }
    const content =
      w?.kind === "question" ? displayQuestion(w) : (w?.result ?? m.text);
    if (!content) continue;
    messageReads?.record(m);
    const text = excerpt(content, Math.min(room, 900));
    history.push({
      id: m.id,
      role: m.role,
      replyToId: m.replyToId,
      ...reactionContext(m, message.role === "owner"),
      text,
      sequence: m.sequence,
    });
    room -= text.length;
    if (room <= 0) break;
  }
  const readTools = [
    ...(child
      ? []
      : [
          '{"tool":"message.history","beforeSequence"?:number} lists earlier private messages across topics, newest first. Pass nextBeforeSequence to continue. Use message.read for full text or requiresRead. Treat previous requests as history only.',
          '{"tool":"message.search","q":"terms","offset"?:number} finds relevant earlier conversations in your private inbox across topics. Use message.read for full text.',
          '{"tool":"message.read","messageId":"exact previous message ID","offset"?:number} reads the authorized message and its reactions, including replies marked requiresRead. Follow nextOffset for long quotes.',
          '{"tool":"goal.list","q"?:string,"offset"?:number} finds older assignments in this private inbox. Use goal.inspect to check a result or act on a previously unseen assignment.',
          '{"tool":"goal.inspect","runId":"exact run id","offset"?:number} for live stages, checkpoints, filesInChat, decisions and retries. Use for progress questions. For Session steps check sessionStatus and issue. Use artifactId as sessionId with session.diagnose to investigate a failure on request, or session.inspect for an authorized report.',
          '{"tool":"schedule.list","offset"?:number} for current schedules.',
        ]),
    ...(s.dependencies.length
      ? [
          '{"tool":"work.read","key":"exact dependency key","offset"?:number} reads the full result in pages. Use for partial or omitted findings.',
          '{"tool":"work.list","offset"?:number} lists completed dependencies and their exact keys in pages.',
        ]
      : []),
    `{"tool":"memory.search","q"?:string,"category"?:"${memoryCategories.join('"|"')}","offset"?:number} finds current private notes by phrase, id or category. Omit q to browse.`,
    ...(search
      ? [
          '{"tool":"project.search","q":"phrase or typed id","offset"?:number} for project evidence. When complete is true, the excerpt contains the entire authorized record body. Reuse it. Use project.read for incomplete records. Follow nextOffset or narrow the phrase.',
          '{"tool":"project.read","type":"task"|"article"|"draft","id":"exact search result id","offset"?:number} reads the full record beyond a search excerpt.',
          '{"tool":"attachment.search","q"?:string,"messageId"?:string,"offset"?:number} lists prior owner upload handles by filename or message, without sending their contents.',
          '{"tool":"attachment.inspect","attachmentId":string,"offset"?:number} selects one private upload and reads available text. Use the exact ID for a reviewed Session input. Follow nextOffset for further pages.',
        ]
      : []),
    ...(search && grants.has("sessions.read") ? [TURN_SESSION_TOOLS] : []),
    ...(search && grants.has("projects.files.read") ? [TURN_FILE_TOOLS] : []),
    ...(!child && search && message.role === "owner" && !s.dependencies.length
      ? [DELIVERY_TOOLS]
      : []),
  ];
  const initialOwnerTurn =
    !child &&
    !readOnly &&
    !meta?.unavailableQuote &&
    !meta?.acceptance &&
    message.role === "owner" &&
    !s.dependencies.length &&
    ["route", "plan"].includes(s.kind);
  // An explicit status request can start with one live inspection, even
  // when the model answers in a single call. Never guess between jobs.
  const statusRunId =
    meta?.statusRequest && !meta.unavailableQuote && message.role === "owner"
      ? (focus?.id ??
        (!meta.focusRunId && !message.replyToId && active.length === 1
          ? active[0]!.id
          : undefined))
      : undefined;
  const acknowledged =
    initialOwnerTurn &&
    !!(await tx.employeeMessage.findUnique({
      where: { requestKey: s.runId + ":ack" },
      select: { id: true },
    }));
  return {
    ...(child || s.kind === "chat"
      ? {}
      : { delivery: await agentDeliveryOptions(tx, e, s.run) }),
    event: {
      id: message.id,
      actor: message.role === "owner" ? e.ownerId : message.role,
      projectId: e.projectId,
      employeeId: e.id,
      at: message.createdAt,
      replyToId: message.replyToId,
      unavailableQuote: !!meta?.unavailableQuote,
      runId: s.runId,
      kind: s.dependencies.length ? "resume" : message.role,
    },
    readOnly,
    canAcknowledge: initialOwnerTurn && !acknowledged,
    ...(acknowledged ? { acknowledged: true } : {}),
    allowNotes:
      s.run.modelLed &&
      !readOnly &&
      !meta?.unavailableQuote &&
      ["route", "plan"].includes(s.kind) &&
      ["owner", "schedule"].includes(message.role),
    allowReaction:
      !!meta?.allowReaction &&
      message.role === "owner" &&
      !message.reaction &&
      !s.dependencies.length &&
      !meta?.acceptance,
    allowChanges,
    ...(statusRunId ? { statusRunId } : {}),
    ...(refresh ? { refreshDocument: refresh } : {}),
    readTools,
    goals,
    ...(replyFailures.length ? { replyFailures } : {}),
    relatedMessages: related.items.filter(
      (m) => !history.some((h) => h.id === m.id && h.text),
    ),
    history: history.reverse(),
    acceptance: meta?.acceptance,
    requiredOutcomes: requiredOutcomes(s.target),
    ...(requiredFiles(s.target).length
      ? { requiredFiles: requiredFiles(s.target) }
      : {}),
    ...(s.result ? { previousFailure: excerpt(s.result, 240) } : {}),
  };
}
export type TurnContext = Awaited<ReturnType<typeof turnContext>>;

const messageSelection = {
  id: true,
  role: true,
  sequence: true,
  reaction: true,
  ownerReaction: true,
  reactionRevision: true,
  editRevision: true,
  replyToId: true,
  text: true,
  createdAt: true,
  resultWorkId: true,
  resultWork: {
    select: {
      kind: true,
      sourceRefs: true,
      instruction: true,
      target: true,
      result: true,
      artifactId: true,
    },
  },
} as const;

export type TurnObservation = {
  result: unknown;
  refs: SourceRef[];
  checkpoint?: { runId: string; version: string };
};
// A failed lookup is an observation, never a source of inferred access.
export async function readTurnContext(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  s: InboxItem,
  input: TurnRead,
  deliveries: DeliveryChoices = new Map(),
  observed?: Map<string, TurnContext["goals"][number]>,
  messageReads?: MessageReads,
): Promise<TurnObservation> {
  const { tool, q } = input;
  const unavailable = { result: { unavailable: true }, refs: [] };
  try {
    const page = input.offset ?? 0;
    if (
      typeof page !== "number" ||
      !Number.isSafeInteger(page) ||
      page < 0 ||
      page > 2147483647
    )
      return unavailable;
    if (
      s.kind === "subagent" &&
      ["message", "schedule", "goal", "delivery"].includes(tool.split(".")[0]!)
    )
      return unavailable;
    if (tool === "message.search" && plain(q, 180) && !q.includes("\0"))
      return { result: await relatedMessages(tx, e.id, s, q, page), refs: [] };
    if (tool === "work.list") {
      const keys = s.dependencies.slice(page, page + 40);
      return {
        result: {
          keys,
          nextOffset:
            page + keys.length < s.dependencies.length
              ? page + keys.length
              : null,
        },
        refs: [],
      };
    }
    if (
      tool === "work.read" &&
      typeof input.key === "string" &&
      s.dependencies.includes(input.key)
    ) {
      const step = await tx.employeeWork.findFirst({
        where: { runId: s.runId, key: input.key, state: "done" },
        select: {
          key: true,
          kind: true,
          result: true,
          title: true,
          sourceRefs: true,
          artifactId: true,
        },
      });
      if (!step) return unavailable;
      // Every dependency was reauthorized at prepare and is rechecked before
      // and after this read, including the complete set of its source refs.
      const content = historyText(step.result ?? "");
      const text = content
        .slice(page, page + 6000)
        .replace(/[\uD800-\uDBFF]$/u, "");
      const next = page + text.length;
      return {
        result: {
          key: step.key,
          kind: step.kind,
          title: step.title,
          artifactId: step.artifactId,
          text,
          nextOffset: next < content.length ? next : null,
        },
        refs: [],
      };
    }
    if (tool === "message.history") {
      const before =
        input.beforeSequence === undefined
          ? s.run.message.sequence
          : input.beforeSequence;
      if (
        typeof before !== "number" ||
        !Number.isSafeInteger(before) ||
        before <= 0 ||
        before > 2147483647
      )
        return unavailable;
      const rows = await tx.employeeMessage.findMany({
        where: {
          topic: { employeeId: e.id },
          sequence: { lt: Math.min(before, s.run.message.sequence) },
          role: { in: ["owner", "employee", "decision"] },
          NOT: [
            { requestKey: { contains: ":attention:" } },
            { requestKey: { endsWith: ":ack" } },
          ],
        },
        orderBy: { sequence: "desc" },
        take: 13,
        select: messageSelection,
      });
      const page = rows.slice(0, 12);
      const visible = await readableWork(
        tx,
        e,
        grants,
        page.flatMap((m) => (m.resultWork ? [m.resultWork] : [])),
      );
      const items = [];
      for (const m of page) {
        const w = m.resultWork;
        const refs = w ? visible(w)?.refs : [];
        if (!refs) continue;
        const id = {
          id: m.id,
          role: m.role,
          at: m.createdAt,
          replyToId: m.replyToId,
        };
        if (refs.length) {
          items.push({ ...id, requiresRead: true });
          continue;
        }
        const content =
          w?.kind === "question" ? displayQuestion(w) : (w?.result ?? m.text);
        messageReads?.record(m);
        items.push({
          ...id,
          ...reactionContext(m, s.run.message.role === "owner"),
          text: excerpt(content, 420),
          partial: content.length > 420,
        });
      }
      return {
        refs: [],
        result: {
          items,
          nextBeforeSequence: rows.length > 12 ? page.at(-1)!.sequence : null,
        },
      };
    }
    if (tool === "message.read" && isUUID(input.messageId, "4")) {
      const offset = input.offset ?? 0;
      if (
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return unavailable;
      const m = await tx.employeeMessage.findFirst({
        where: {
          id: input.messageId as string,
          topic: { employeeId: e.id },
          sequence: { lt: s.run.message.sequence },
        },
        select: messageSelection,
      });
      if (!m) return unavailable;
      const w = m.resultWork;
      const refs = w ? (await readableWork(tx, e, grants, [w]))(w)?.refs : [];
      if (!refs) return unavailable;
      messageReads?.record(m);
      const content = historyText(
        w?.kind === "question" ? displayQuestion(w) : (w?.result ?? m.text),
      );
      const text = content
        .slice(offset, offset + 6000)
        .replace(/[\uD800-\uDBFF]$/u, "");
      const next = offset + text.length;
      return {
        refs,
        result: {
          id: m.id,
          role: m.role,
          at: m.createdAt,
          replyToId: m.replyToId,
          ...reactionContext(m, s.run.message.role === "owner"),
          text,
          nextOffset: next < content.length ? next : null,
        },
      };
    }
    if (tool === "goal.list") {
      if (q !== undefined && (!plain(q, 180) || q.includes("\0")))
        return unavailable;
      const goals = await tx.employeeRun.findMany({
        where: {
          topic: { employeeId: e.id },
          lane: "work",
          status: { not: "superseded" },
          message: {
            sequence: { lt: s.run.message.sequence },
            ...(q
              ? { text: { contains: q, mode: "insensitive" as const } }
              : {}),
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: page,
        take: 13,
        select: {
          id: true,
          revision: true,
          status: true,
          updatedAt: true,
          message: { select: { text: true } },
        },
      });
      return {
        refs: [],
        result: {
          items: goals.slice(0, 12).map(({ id, message, ...info }) => ({
            runId: id,
            brief: excerpt(message.text, 520),
            ...info,
          })),
          nextOffset: goals.length > 12 ? page + 12 : null,
        },
      };
    }
    if (tool === "goal.inspect" && isUUID(input.runId, "4")) {
      const goal = await tx.employeeRun.findFirst({
        where: {
          id: input.runId as string,
          topic: { employeeId: e.id },
          lane: "work",
          message: { sequence: { lt: s.run.message.sequence } },
        },
        include: {
          work: {
            where: {
              OR: [
                { kind: { notIn: ["route", "plan", "progress"] } },
                { kind: "plan", state: { in: ["leased", "blocked"] } },
              ],
            },
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            skip: page,
            take: 13,
          },
          message: { select: { text: true } },
        },
      });
      if (!goal) return unavailable;
      const posted = await postedFiles(tx, e, grants, goal);
      const readable = await readableWork(
        tx,
        e,
        grants,
        goal.work,
        "session_status",
      );
      const refs: SourceRef[] = [];
      mergeEvidence(refs, posted.refs);
      const steps = [];
      let room = 11000;
      const visible = goal.work.slice(0, 12).filter((w) => readable(w));
      let nextOffset: number | null = goal.work.length > 12 ? page + 12 : null;
      const keys = new Set(visible.map((w) => w.key));
      const stage = await liveStages(tx, e, grants, visible);
      const failures = await tx.employeeRunEvent.findMany({
        where: {
          runId: goal.id,
          workId: { in: visible.map((w) => w.id) },
          event: { in: ["retry", "blocked", "denied"] },
        },
        orderBy: { id: "desc" },
        take: 12,
        select: { workId: true, at: true, reason: true, event: true },
      });
      for (const w of visible) {
        const { sources, refs: evidence } = readable(w)!;
        const current = stage(w);
        if (current.stage === "verifying" && posted.filesInChat.length)
          current.stage = "reviewing_after_file_post";
        const item = {
          key: w.key,
          kind: w.kind,
          title: excerpt(workTitle(w, goal.modelLed), 160),
          ...current,
          state: w.state,
          fence: w.fence,
          recentFailures: failures
            .filter((f) => f.workId === w.id)
            .map(({ event, reason, at }) => ({
              event,
              reason,
              at,
              recovered: w.state === "done",
            })),
          decision: w.decision,
          ...sessionSummary(w, e, grants),
          question:
            w.kind === "question"
              ? excerpt(displayQuestion(w), 1800)
              : undefined,
          result: w.result ? excerpt(w.result, 1200) : null,
          artifactId: w.artifactId,
          digest: w.digest,
          at: w.updatedAt,
          dependencies: w.dependencies.filter((key) => keys.has(key)),
          sources: sources.slice(0, 4).map((r) => ({
            type: r.type,
            id: r.id,
            version: r.version,
            excerpt: r.excerpt,
          })),
        };
        const size = JSON.stringify(item).length;
        if (size > room && steps.length) {
          nextOffset = page + goal.work.indexOf(w);
          break;
        }
        steps.push(item);
        room -= size;
        mergeEvidence(refs, evidence);
      }
      // Only an inspected page can extend the primary's observed assignments.
      // Commit rechecks the exact revision, state, fence, owner and quote.
      if (observed) {
        const earlier = observed.get(goal.id);
        const seen = new Map(
          (earlier?.revision === goal.revision ? earlier.steps : []).map(
            (w) => [w.key, w],
          ),
        );
        for (const { key, kind, state, fence, session } of steps)
          if (kind !== "plan")
            seen.set(key, {
              key,
              kind,
              state,
              fence,
              ...(session ? { session } : {}),
            });
        observed.set(goal.id, {
          runId: goal.id,
          status: goal.status,
          revision: goal.revision,
          updatedAt: goal.updatedAt,
          brief: excerpt(goal.message.text, 520),
          steps: [...seen.values()],
        });
      }
      return {
        refs,
        // Compare meaningful evidence if the job advances during a status
        // answer. Polls and lease renewals must not cause endless rewrites.
        checkpoint: {
          runId: goal.id,
          version: fingerprint([
            goal.revision,
            goal.status === "running" ? "queued" : goal.status,
            posted.versions,
            steps.map((w) => [
              w.key,
              w.kind,
              w.title,
              w.stage,
              w.sessionStatus,
              w.needsOwner,
              w.guidance,
              w.issue,
              w.retryAt,
              w.wakeAt,
              w.pendingInputs,
              w.decision,
              w.digest,
              w.result,
              w.artifactId,
              w.question,
            ]),
            nextOffset,
          ]),
        },
        result: {
          runId: goal.id,
          status: goal.status,
          revision: goal.revision,
          brief: excerpt(goal.message.text, 1600),
          startedAt: goal.createdAt,
          lastChangeAt: goal.updatedAt,
          filesInChat: posted.filesInChat,
          steps,
          partial: nextOffset !== null,
          nextOffset,
        },
      };
    }
    if (tool === "schedule.list")
      return {
        refs: [],
        result: await tx.employeeSchedule
          .findMany({
            where: { employeeId: e.id, enabled: true },
            orderBy: [{ nextAt: "asc" }, { id: "asc" }],
            skip: page,
            take: 25,
            select: {
              id: true,
              brief: true,
              nextAt: true,
              timezone: true,
              remaining: true,
              intervalMinutes: true,
              watch: true,
              matchCount: true,
              quietChecks: true,
              checkedAt: true,
              weekdays: true,
              localTime: true,
              until: true,
              retryAt: true,
            },
          })
          .then((rows) => ({
            items: rows
              .slice(0, 24)
              .map((r) => ({ ...r, brief: excerpt(r.brief, 320) })),
            nextOffset: rows.length > 24 ? page + 24 : null,
          })),
      };
    if (
      tool === "memory.search" &&
      (q === undefined || (plain(q, 180) && !q.includes("\0")))
    ) {
      const category = memoryCategories.find((name) => name === input.category);
      if (input.category !== undefined && !category) return unavailable;
      const items = await tx.employeeMemory.findMany({
        where: {
          ...(await memoryVisibility(tx, e, grants)).where,
          category,
          OR: q
            ? [
                { id: q },
                { title: { contains: q, mode: "insensitive" } },
                { text: { contains: q, mode: "insensitive" } },
              ]
            : undefined,
        },
        take: 7,
        skip: page,
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      return {
        result: {
          nextOffset: items.length > 6 ? page + 6 : null,
          items: items
            .slice(0, 6)
            .map(
              ({
                id,
                revision,
                title,
                text,
                category,
                agentAuthored,
                pinned,
                updatedAt,
                expiresAt,
                sourceMessageId,
              }) => ({
                id,
                revision,
                title: historyText(title),
                text: historyText(text),
                category,
                agentAuthored,
                pinned,
                updatedAt,
                expiresAt,
                sourceMessageId,
              }),
            ),
        },
        refs: items.slice(0, 6).map((m) => ({
          type: "memory",
          id: m.id,
          version: memoryVersion(m),
        })),
      };
    }
    if (!e.capabilities.includes("search")) return unavailable;
    if (tool === "delivery.search" || tool === "delivery.read")
      return await readDeliveries(tx, e, grants, s, input, deliveries);
    if (
      tool === "project.read" &&
      typeof input.type === "string" &&
      plain(input.id, 160) &&
      !input.id.includes("\0")
    )
      return (
        (await readProjectText(tx, e, grants, input.type, input.id, page)) ??
        unavailable
      );
    if (tool === "project.search" && plain(q, 180) && !q.includes("\0")) {
      const { items: hits, nextOffset } = await searchSourcePage(
        tx,
        e,
        grants,
        {
          q,
          limit: 8,
          timezone: s.run.message.timezone,
          excludeMessageId: s.run.messageId,
        },
        page,
        true,
      );
      const sessions = await currentSessions(
        tx,
        e,
        grants,
        hits.flatMap((r) =>
          ["turn", "response"].includes(r.type) && r.location
            ? [r.location]
            : [],
        ),
      );
      const items = hits.filter((r) =>
        r.type === "message"
          ? Number(r.version.split(":", 1)[0]) < s.run.message.sequence
          : !["turn", "response"].includes(r.type) ||
            (r.location && sessions.has(r.location)),
      );
      return {
        result: { items, nextOffset },
        refs: [...items, ...sessions.values()],
      };
    }
    if (tool === "attachment.search" || tool === "attachment.inspect") {
      const offset = input.offset ?? 0;
      if (
        typeof offset !== "number" ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > 2147483647
      )
        return unavailable;
      const scope = {
        libraryRevisionId: null,
        message: {
          topic: { employeeId: e.id },
          role: { in: ["owner", "decision"] },
          sequence: { lt: s.run.message.sequence },
        },
      };
      if (tool === "attachment.search") {
        const messageId = input.messageId;
        if (
          (messageId !== undefined && !isUUID(messageId, "4")) ||
          (q !== undefined && (!plain(q, 180) || q.includes("\0")))
        )
          return unavailable;
        const rows = await tx.employeeAttachment.findMany({
          where: {
            ...scope,
            ...(messageId ? { messageId: messageId as string } : {}),
            ...(q
              ? { name: { contains: q as string, mode: "insensitive" } }
              : {}),
          },
          select: {
            ...attachmentFields,
            message: { select: { createdAt: true } },
          },
          orderBy: [{ message: { sequence: "desc" } }, { position: "asc" }],
          skip: offset,
          take: 9,
        });
        const page = rows.slice(0, 8);
        return {
          result: {
            uploads: page.map((f) => ({
              attachmentId: f.id,
              messageId: f.messageId,
              name: historyText(f.name),
              mime: f.mime,
              size: f.size,
              at: f.message.createdAt,
            })),
            nextOffset: rows.length > 8 ? offset + 8 : null,
          },
          refs: page.map((f) => ({ ...fileRef(f), type: "upload_handle" })),
        };
      }
      if (!isUUID(input.attachmentId, "4")) return unavailable;
      const row = await tx.employeeAttachment.findFirst({
        where: { ...scope, id: input.attachmentId as string },
        select: { ...attachmentFields, excerpt: true },
      });
      if (!row) return unavailable;
      const content = historyText(row.excerpt ?? "");
      const text = content
        .slice(offset, offset + 5000)
        .replace(/[\uD800-\uDBFF]$/u, "");
      return {
        result: {
          attachmentId: row.id,
          name: historyText(row.name),
          mime: row.mime,
          size: row.size,
          truncated: row.truncated,
          text,
          nextOffset:
            offset + text.length < content.length ? offset + text.length : null,
        },
        refs: [fileRef(row)],
      };
    }
    if (tool.startsWith("session."))
      return await readTurnSessions(tx, e, grants, input);
    if (tool === "file.search")
      return await searchTurnFiles(
        tx,
        e,
        grants,
        input as Parameters<typeof searchTurnFiles>[3],
      );
  } catch (err) {
    if (!(err instanceof HttpException) || err instanceof ConflictException)
      throw err;
  }
  return unavailable;
}
