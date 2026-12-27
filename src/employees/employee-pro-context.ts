import { ConflictException, HttpException } from "@nestjs/common";
import { type ProjectEmployee } from "@prisma/client";
import { isUUID } from "class-validator";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import { type InboxItem, excerpt } from "./employee-conversation";
import {
  sourceRefs,
  resolveSources,
  searchSources,
  type SourceRef,
} from "./employee-search";
import { displayQuestion } from "./employee-questions";
import { keywordsOf } from "./employee-terms";
import { memoryVersion } from "./employee-memory";
import { PRO_SESSION_TOOLS, proSessions } from "./employee-pro-sessions";
import { PRO_FILE_TOOLS, searchProFiles } from "./employee-pro-files";
import type { ProRead } from "./employee-pro-contract";
import { plain } from "./employee-contract";
import {
  allowedSources,
  type SourceRow,
  validatedRows,
} from "./employee-sources";
import { attachmentFields, fileRef } from "./employee-attachments";
import {
  DELIVERY_TOOLS,
  readDeliveries,
  type DeliveryChoices,
} from "./employee-deliveries";

export function mergeEvidence(refs: SourceRef[], additions: SourceRef[]) {
  for (const next of additions) {
    const old = refs.find((r) => r.type === next.type && r.id === next.id);
    if (old && old.version !== next.version)
      throw new ConflictException("SOURCE_CHANGED");
    if (!old) refs.push(next);
  }
}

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

async function currentSessions(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  ids: string[],
) {
  const current = new Map<string, SourceRef>();
  if (
    !ids.length ||
    !e.capabilities.includes("search") ||
    !grants.has("sessions.read")
  )
    return current;
  const scope = await allowedSources(
    tx,
    e,
    grants,
    new Set(["session_history"]),
  );
  const rows = await tx.$queryRaw<
    SourceRow[]
  >`SELECT * FROM (${scope}) s WHERE s.id=ANY(${[...new Set(ids)]}::text[])`;
  for (const { id, version, type } of await validatedRows(tx, e, rows))
    current.set(id, { id, version, type });
  return current;
}

type ReferencedWork = {
  kind: string;
  sourceRefs: unknown;
  artifactId: string | null;
};

// Recheck each work record as a unit. Even an unfinished Session with no
// completion receipt must still be visible under the live manager and file ACL.
async function readableWork(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  work: ReferencedWork[],
) {
  const search = e.capabilities.includes("search");
  const candidates = work.filter(
    (w) =>
      search ||
      (!["search", "session", "task_check"].includes(w.kind) &&
        sourceRefs(w.sourceRefs).every((r) =>
          ["message", "memory"].includes(r.type),
        )),
  );
  const resolve = await resolveSources(tx, e, grants, candidates);
  const eligible = new Set(candidates);
  const sessions = await currentSessions(
    tx,
    e,
    grants,
    candidates.flatMap((w) => [
      ...(w.kind === "session" && w.artifactId ? [w.artifactId] : []),
      ...sourceRefs(w.sourceRefs).flatMap((r) =>
        r.type === "session" ? [r.id] : [],
      ),
    ]),
  );
  return (w: ReferencedWork) => {
    if (!eligible.has(w)) return;
    const evidence = sourceRefs(w.sourceRefs);
    const sources = resolve(evidence);
    if (sources.length !== evidence.length) return;
    const refs = evidence.map((r) =>
      r.type === "attachment" ? { ...r, type: "upload_handle" } : r,
    );
    for (const id of [
      ...(w.kind === "session" && w.artifactId ? [w.artifactId] : []),
      ...evidence.flatMap((r) => (r.type === "session" ? [r.id] : [])),
    ]) {
      const receipt = sessions.get(id);
      if (!receipt) return;
      mergeEvidence(refs, [receipt]);
    }
    return { sources, refs };
  };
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

export async function proContext(
  tx: Tx,
  e: ProjectEmployee,
  s: InboxItem,
  grants: Set<string>,
) {
  const { message } = s.run;
  const meta = s.target as {
    allowReaction?: boolean;
    readOnly?: boolean;
    focusRunId?: string;
    unavailableQuote?: boolean;
    acceptance?: string;
  } | null;
  const readOnly = !!meta?.readOnly;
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
    revision: true,
    status: true,
    updatedAt: true,
    topicId: true,
    message: { select: { text: true } },
    work: {
      where: { kind: { notIn: ["route", "plan", "summary"] } },
      select: {
        key: true,
        kind: true,
        state: true,
        fence: true,
        artifactId: true,
        sourceRefs: true,
      },
      orderBy: { createdAt: "desc" as const },
      take: 12,
    },
  };
  const [previous, active, finished, focus] = await Promise.all([
    tx.employeeMessage.findMany({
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
    tx.employeeRun.findMany({
      where: {
        ...scope,
        status: {
          in: ["queued", "running", "waiting", "blocked", "needs_verification"],
        },
      },
      select,
      orderBy: { updatedAt: "desc" },
      take: 32,
    }),
    tx.employeeRun.findMany({
      where: { ...scope, status: "completed" },
      select,
      orderBy: { updatedAt: "desc" },
      take: 12,
    }),
    meta?.focusRunId || message.replyToId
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
  const readable = await readableWork(tx, e, grants, [
    ...previous.flatMap((m) => (m.resultWork ? [m.resultWork] : [])),
    ...sorted.flatMap((goal) => goal.work),
  ]);
  const goals = fit(
    sorted.map(({ id, revision, status, updatedAt, message: brief, work }) => ({
      runId: id,
      revision,
      status,
      updatedAt,
      brief: excerpt(brief.text, 520),
      steps: work
        .filter(readable)
        .map(({ key, kind, state, fence }) => ({ key, kind, state, fence })),
    })),
    12000,
  );
  const history = [];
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
    const text = excerpt(content, Math.min(room, 900));
    history.push({
      id: m.id,
      role: m.role,
      replyToId: m.replyToId,
      ...(m.reaction ? { employeeReaction: m.reaction } : {}),
      text,
      sequence: m.sequence,
    });
    room -= text.length;
    if (room <= 0) break;
  }
  const readTools = [
    '{"tool":"message.read","messageId":"exact previous message ID","offset"?:number} reads the original authorized message, including replies marked requiresRead. Follow nextOffset for long quotes.',
    '{"tool":"goal.inspect","runId":"exact run id"} for current checkpoints and receipts. Verify findings before citing.',
    '{"tool":"schedule.list"} for current schedules.',
    '{"tool":"memory.search","q":"phrase or id"} for current private notes.',
    ...(search
      ? [
          '{"tool":"project.search","q":"phrase or typed id"} for project evidence.',
          '{"tool":"attachment.search","q"?:string,"messageId"?:string,"offset"?:number} lists prior owner upload handles by filename or message, without sending their contents.',
          '{"tool":"attachment.inspect","attachmentId":string,"offset"?:number} selects one private upload and reads available text. Use the exact ID for a reviewed Session input. Follow nextOffset for further pages.',
        ]
      : []),
    ...(search && grants.has("sessions.read") ? [PRO_SESSION_TOOLS] : []),
    ...(search && grants.has("projects.files.read") ? [PRO_FILE_TOOLS] : []),
    ...(search && message.role === "owner" && !s.dependencies.length
      ? [DELIVERY_TOOLS]
      : []),
  ];
  return {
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
    allowReaction:
      !!meta?.allowReaction &&
      message.role === "owner" &&
      !message.reaction &&
      !s.dependencies.length &&
      !meta?.acceptance,
    allowChanges,
    readTools,
    goals,
    history: history.reverse(),
    acceptance: meta?.acceptance,
    callsLimit: s.run.limit,
    remainingCalls: s.run.limit - s.run.calls - 1,
    ...(s.result ? { previousFailure: excerpt(s.result, 240) } : {}),
  };
}
export type ProContext = Awaited<ReturnType<typeof proContext>>;

// A failed lookup is an observation, never a source of inferred access.
export async function readProContext(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  s: InboxItem,
  input: ProRead,
  deliveries: DeliveryChoices = new Map(),
): Promise<{ result: unknown; refs: SourceRef[] }> {
  const { tool, q } = input;
  const unavailable = { result: { unavailable: true }, refs: [] };
  try {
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
        select: {
          id: true,
          role: true,
          reaction: true,
          replyToId: true,
          text: true,
          createdAt: true,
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
        },
      });
      if (!m) return unavailable;
      const w = m.resultWork;
      const refs = w ? (await readableWork(tx, e, grants, [w]))(w)?.refs : [];
      if (!refs) return unavailable;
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
          ...(m.reaction ? { employeeReaction: m.reaction } : {}),
          text,
          nextOffset: next < content.length ? next : null,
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
          work: { orderBy: { createdAt: "asc" }, take: 64 },
          message: { select: { text: true } },
        },
      });
      if (!goal) return unavailable;
      const readable = await readableWork(tx, e, grants, goal.work);
      const refs: SourceRef[] = [];
      const steps = [];
      let room = 11000;
      const visible = goal.work.filter(
        (w) => !["route", "plan"].includes(w.kind) && readable(w),
      );
      const keys = new Set(visible.map((w) => w.key));
      for (const w of visible.reverse()) {
        const { sources, refs: evidence } = readable(w)!;
        const item = {
          key: w.key,
          kind: w.kind,
          title: excerpt(w.title, 160),
          state: w.state,
          decision: w.decision,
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
        if (size > room) continue;
        steps.push(item);
        room -= size;
        mergeEvidence(refs, evidence);
      }
      return {
        refs,
        result: {
          runId: goal.id,
          status: goal.status,
          revision: goal.revision,
          brief: excerpt(goal.message.text, 1600),
          steps,
          partial: steps.length !== visible.length || goal.work.length === 64,
        },
      };
    }
    if (tool === "schedule.list")
      return {
        refs: [],
        result: await tx.employeeSchedule
          .findMany({
            where: { employeeId: e.id, enabled: true },
            orderBy: { nextAt: "asc" },
            take: 24,
            select: {
              id: true,
              brief: true,
              nextAt: true,
              timezone: true,
              remaining: true,
              intervalMinutes: true,
              weekdays: true,
              localTime: true,
              until: true,
              retryAt: true,
            },
          })
          .then((rows) =>
            rows.map((r) => ({ ...r, brief: excerpt(r.brief, 320) })),
          ),
      };
    if (tool === "memory.search" && plain(q, 180) && !q.includes("\0")) {
      const items = await tx.employeeMemory.findMany({
        where: {
          employeeId: e.id,
          AND: [
            { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          ],
          OR: [
            { id: q },
            { title: { contains: q, mode: "insensitive" } },
            { text: { contains: q, mode: "insensitive" } },
          ],
        },
        take: 6,
        orderBy: { updatedAt: "desc" },
      });
      return {
        result: items.map(
          ({
            id,
            revision,
            title,
            text,
            category,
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
            pinned,
            updatedAt,
            expiresAt,
            sourceMessageId,
          }),
        ),
        refs: items.map((m) => ({
          type: "memory",
          id: m.id,
          version: memoryVersion(m),
        })),
      };
    }
    if (!e.capabilities.includes("search")) return unavailable;
    if (tool === "delivery.search" || tool === "delivery.read")
      return await readDeliveries(tx, e, grants, s, input, deliveries);
    if (tool === "project.search" && plain(q, 180) && !q.includes("\0")) {
      const hits = await searchSources(tx, e, grants, {
        q,
        limit: 8,
        timezone: s.run.message.timezone,
        excludeMessageId: s.run.messageId,
      });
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
          ? Number(r.version) < s.run.message.sequence
          : !["turn", "response"].includes(r.type) ||
            (r.location && sessions.has(r.location)),
      );
      return { result: items, refs: [...items, ...sessions.values()] };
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
      return await proSessions(tx, e, grants, input);
    if (tool === "file.search")
      return await searchProFiles(
        tx,
        e,
        grants,
        input as Parameters<typeof searchProFiles>[3],
      );
  } catch (err) {
    if (!(err instanceof HttpException) || err instanceof ConflictException)
      throw err;
  }
  return unavailable;
}
