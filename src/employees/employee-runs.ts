import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
  Prisma,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { Tx, unavailable } from "./employee-access";
import { fingerprint, validTimezone } from "./employee-contract";
import { EmployeeMessageDto } from "./employee.dto";
import {
  searchSources,
  sourceRefs,
  refsJson,
  type SourceRef,
} from "./employee-search";
import { authorizedAssignment, sessionTarget } from "./employee-session-policy";
import { mediaVersion } from "./employee-revisions";
import { noteCommand, saveMemory, memoryVersion } from "./employee-memory";
import {
  focusForChat,
  messageMode,
  progressText,
  workProgress,
} from "./employee-chat";
import { understood } from "./employee-conversation";
import type { Output } from "./employee-routing";

export const stoppedRuns = [
  "completed",
  "cancelled",
  "superseded",
  "stopping",
  "needs_verification",
];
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
export async function refreshRun(
  tx: Tx,
  e: ProjectEmployee,
  r: EmployeeRun,
  deliveredFile = false,
) {
  if (stoppedRuns.includes(r.status)) return;
  const steps = await tx.employeeWork.findMany({
    where: { runId: r.id },
    select: { key: true, kind: true, state: true, dependencies: true },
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
  if (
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
    await notice(
      tx,
      e,
      r,
      "delivery",
      "Completed " +
        delivered.length +
        " work item" +
        (delivered.length === 1 ? "" : "s") +
        ". Open the work details for the results and receipts.",
    );
  }
}
export async function admit(
  tx: Tx,
  e: ProjectEmployee,
  dto: EmployeeMessageDto,
  origin = "owner",
  occurrenceKey?: string,
) {
  const text = dto.text.trim();
  dto = {
    ...dto,
    replyToId: dto.replyToId?.toLowerCase(),
    reviseRunId: dto.reviseRunId?.toLowerCase(),
  };
  const timezone = dto.timezone ?? "UTC";
  validTimezone(timezone);
  const { mode, language } = messageMode(dto, origin);
  const requestKey =
    e.id + ":" + (occurrenceKey ?? dto.requestId.toLowerCase());
  const inputHash = fingerprint([
    text,
    timezone,
    dto.replyToId ?? null,
    dto.reviseRunId ?? null,
    dto.expectedRevision ?? null,
    dto.impactKeys?.slice().sort() ?? null,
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
  if (e.paused && mode !== "status")
    throw new ConflictException("Employee is paused");
  const note =
    origin === "owner" &&
    (mode === "work" || mode === "route") &&
    !dto.replyToId &&
    !dto.reviseRunId &&
    !dto.focusRunId
      ? noteCommand(text)
      : null;
  // Retain the receipt and the input digest, never a second searchable copy of
  // the note. Corrections and forgetting can invalidate the original citation.
  const commandText = note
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
  let quotedRefs: ReturnType<typeof sourceRefs> = [];
  if (dto.replyToId) {
    const anchor = await tx.employeeMessage.findFirst({
      where: { id: dto.replyToId, topic: { employeeId: e.id } },
      select: { topicId: true, resultWork: { select: { sourceRefs: true } } },
    });
    if (!anchor) throw unavailable();
    quotedRefs = sourceRefs(anchor.resultWork?.sourceRefs);
    if (topicId && topicId !== anchor.topicId)
      throw new ConflictException(
        "Reply and revision belong to different topics",
      );
    topicId = anchor.topicId;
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
      text: commandText,
      timezone,
      role: origin,
      authorName: origin === "owner" ? "Owner" : e.name,
      replyToId: dto.replyToId ?? prior?.messageId ?? focus?.messageId,
      requestKey,
      inputHash,
    },
  });
  const run = await tx.employeeRun.create({
    data: {
      messageId: message.id,
      lane: mode === "work" && !note ? "work" : "chat",
      ...(mode === "status" || note ? { status: "completed" } : {}),
      topicId,
      initiativeId: prior?.initiativeId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
      policyRevision: e.revision,
      calls: prior?.calls ?? 0,
      limit: 0,
    },
  });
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
          ...(dto.focusRunId
            ? { focusRunId: dto.focusRunId.toLowerCase() }
            : {}),
        },
      },
    });
    return { messageId: message.id, topicId, runId: run.id, revision: 1 };
  }
  if (note) {
    const saved = await saveMemory(tx, e, randomUUID(), {
      ...note,
      sourceMessageId: message.id,
    });
    const result = {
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
        sourceRefs: refsJson([
          { type: "memory", id: saved.id, version: memoryVersion(saved) },
        ]),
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
    const current = await workProgress(tx, e, focus, subjectTopic);
    await notice(
      tx,
      e,
      run,
      "status",
      progressText(current, language, timezone),
    );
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
  await notice(tx, e, run, "ack", understood(text, language, !!prior));
  await queueBrief(tx, e, run, text, prior, dto.impactKeys, quotedRefs);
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
  deliverables: Output[] = [],
  automatic = false,
) {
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
            "\nOwner correction:\n" +
            text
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
            ...(file ? { target: file.target } : {}),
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
                  ...(sessionTarget(s.target).plugin === "image-editor"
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
        await tx.employeeWork.create({
          data: {
            runId: run.id,
            key: s.key,
            kind: s.kind,
            title: s.title,
            instruction:
              s.kind === "session" && !applied && impactKeys?.includes(s.key)
                ? s.instruction + "\n\nOwner correction:\n" + text
                : s.instruction,
            dependencies: s.dependencies,
            target: s.target ?? Prisma.DbNull,
            state: applied ? "blocked" : "queued",
            sourceRefs: applied
              ? (s.sourceRefs ?? Prisma.DbNull)
              : refsJson(quotedRefs),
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
          { requestKey: { endsWith: ":routing-delay" } },
          { requestKey: { contains: ":attention:" } },
          // Preserve the employee's side of a status exchange for follow-ups.
          // Historical progress must never become an execution instruction.
          ...(r.lane === "chat"
            ? []
            : [{ requestKey: { endsWith: ":status" } }]),
        ],
      },
      orderBy: { sequence: "desc" },
      take: full ? 512 : 32,
    }),
  ]);
  const selected = new Map<
    string,
    { id: string; role: string; text: string; sequence: number }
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
  const messages = [
    incoming,
    anchor,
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
          !conversationOnly.has(m.id))
          ? [m.resultWorkId]
          : [],
      )
      .slice(0, 8);
    if (resultIds.length) {
      const recentResults = await tx.employeeWork.findMany({
        where: { id: { in: resultIds }, run: { topicId: r.topicId } },
        select: { id: true, result: true, sourceRefs: true },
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
        hydrated.set(w.id, w.result.slice(0, 6000));
      }
      for (const m of messages) {
        if (!m?.resultWorkId || !hydrated.has(m.resultWorkId)) continue;
        const w = recentResults.find((result) => result.id === m.resultWorkId);
        for (const ref of sourceRefs(w?.sourceRefs))
          if (!present.has(key(ref))) {
            refs.push(ref);
            present.add(key(ref));
          }
      }
    }
  }
  for (const m of messages) {
    if (!m || selected.has(m.id) || left <= 0) continue;
    if (r.lane !== "chat" && conversationOnly.has(m.id) && m.id !== anchor?.id)
      continue;
    const content =
      context && m.resultWorkId
        ? (hydrated.get(m.resultWorkId) ?? "Source unavailable")
        : m.text;
    const text = content.slice(0, left);
    left -= text.length;
    selected.set(m.id, { id: m.id, role: m.role, text, sequence: m.sequence });
  }
  return [...selected.values()].sort((a, b) => a.sequence - b.sequence);
}
