import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
  Prisma,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { Tx, unavailable } from "./employee-access";
import {
  dependsOnRecent,
  fingerprint,
  topicWindowMs,
  validTimezone,
  recallsLastNight,
} from "./employee-contract";
import { EmployeeMessageDto } from "./employee.dto";
import { sourceRefs, refsJson } from "./employee-search";
export const stoppedRuns = [
  "completed",
  "cancelled",
  "superseded",
  "stopping",
  "needs_verification",
];
export const openWork = ["queued", "leased", "review", "blocked"];
const workOrder = [{ createdAt: "asc" as const }, { key: "asc" as const }];
export function ready(step: EmployeeWork, all: EmployeeWork[]) {
  return step.dependencies.every((key) =>
    all.some((s) => s.key === key && s.state === "done"),
  );
}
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
export async function refreshRun(tx: Tx, e: ProjectEmployee, r: EmployeeRun) {
  if (stoppedRuns.includes(r.status)) return;
  const steps = await tx.employeeWork.findMany({
    where: { runId: r.id },
    orderBy: workOrder,
  });
  const active = steps.some((s) => s.state === "leased");
  const completed = steps.length > 0 && steps.every((s) => s.state === "done");
  const status = completed
    ? "completed"
    : active
      ? "running"
      : steps.some((s) => s.state === "queued" && ready(s, steps))
        ? "queued"
        : steps.some((s) => s.state === "review")
          ? "waiting"
          : "blocked";
  await tx.employeeRun.update({ where: { id: r.id }, data: { status } });
  if (
    completed &&
    steps.some((s) => s.kind !== "plan") &&
    !steps.some((s) => s.kind === "summary" || s.kind === "analysis")
  ) {
    const delivered = steps.filter((s) => s.kind !== "plan");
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
  const requestKey =
    e.id + ":" + (occurrenceKey ?? dto.requestId.toLowerCase());
  const inputHash = fingerprint([
    text,
    timezone,
    dto.replyToId ?? null,
    dto.reviseRunId ?? null,
    dto.expectedRevision ?? null,
    dto.impactKeys?.slice().sort() ?? null,
  ]);
  const previous = await tx.employeeMessage.findUnique({
    where: { requestKey },
    include: { run: true },
  });
  if (previous) {
    if (previous.inputHash !== inputHash || !previous.run)
      throw new ConflictException("Message key has different input");
    return {
      messageId: previous.id,
      topicId: previous.topicId,
      runId: previous.run.id,
      revision: previous.run.revision,
    };
  }
  if (e.paused) throw new ConflictException("Employee is paused");
  const count = await tx.employeeRun.count({
    where: { topic: { employeeId: e.id }, status: { notIn: stoppedRuns } },
  });
  if (count >= 40 && !dto.reviseRunId)
    throw new ConflictException(
      "Resolve or cancel existing initiatives before starting more",
    );
  let prior = dto.reviseRunId
    ? await tx.employeeRun.findFirst({
        where: { id: dto.reviseRunId, topic: { employeeId: e.id } },
        include: { work: true },
      })
    : null;
  if (dto.reviseRunId && !prior) throw unavailable();
  if (
    prior &&
    (dto.expectedRevision !== prior.revision ||
      ["cancelled", "superseded"].includes(prior.status) ||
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
  let topicId = prior?.topicId;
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
  } else if (!topicId && origin === "owner" && dependsOnRecent(text)) {
    const last = await tx.employeeMessage.findFirst({
      where: {
        topic: { employeeId: e.id },
        role: "owner",
        createdAt: { gte: new Date(Date.now() - topicWindowMs()) },
      },
      orderBy: { sequence: "desc" },
    });
    topicId = last?.topicId;
  }
  if (
    topicId &&
    !prior &&
    origin === "owner" &&
    /^(?:by the way|correction\b|change the brief\b|tuzatish\b|поправка)/iu.test(
      text,
    )
  ) {
    const live = await tx.employeeRun.findMany({
      where: { topicId, status: { notIn: stoppedRuns } },
      include: { work: true },
      orderBy: { createdAt: "desc" },
      take: 2,
    });
    if (live.length === 1) prior = live[0]!;
    if (live.length > 1)
      throw new ConflictException("Choose the initiative to revise");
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
      timezone,
      role: origin,
      authorName: origin === "owner" ? "Owner" : e.name,
      replyToId: dto.replyToId ?? prior?.messageId,
      requestKey,
      inputHash,
    },
  });
  const run = await tx.employeeRun.create({
    data: {
      messageId: message.id,
      topicId,
      initiativeId: prior?.initiativeId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
      policyRevision: e.revision,
      calls: prior?.calls ?? 0,
      limit: e.maxCalls,
    },
  });
  const steps = prior?.work.filter((s) => s.kind !== "plan") ?? [];
  if (prior) {
    await tx.employeeRun.update({
      where: { id: prior.id },
      data: { status: "superseded" },
    });
    const impacted = new Set(dto.impactKeys ?? steps.map((s) => s.key));
    if (
      dto.impactKeys &&
      (!impacted.size ||
        [...impacted].some((k) => !steps.some((s) => s.key === k)))
    )
      throw new BadRequestException("Unknown affected workstream");
    for (let pass = 0; pass < steps.length; pass++)
      for (const s of steps)
        if (s.dependencies.some((k) => impacted.has(k))) impacted.add(s.key);
    for (const s of steps) {
      // Selecting this live specialist explicitly authorizes sending the revision to its existing audience.
      const live =
        s.kind === "session" &&
        s.artifactId &&
        s.decision === "approve" &&
        dto.impactKeys?.includes(s.key)
          ? await tx.proboxAiTurn.findFirst({
              where: {
                sessionId: s.artifactId,
                status: "RUNNING",
                codexTurnId: { not: null },
                session: {
                  employeeWorkId: s.id,
                  runLeaseExpiresAt: { gt: new Date() },
                  interruptRequestedAt: null,
                },
              },
              orderBy: { startedAt: "desc" },
            })
          : null;
      if (!impacted.has(s.key) || live?.codexTurnId) {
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
        if (live?.codexTurnId) {
          await tx.employeeInteraction.updateMany({
            where: { workId: s.id, state: { in: ["pending", "authorized"] } },
            data: { state: "superseded", version: { increment: 1 } },
          });
          await tx.employeeInteraction.create({
            data: {
              id: randomUUID(),
              workId: s.id,
              sessionId: live.sessionId,
              turnId: live.id,
              nativeTurnId: live.codexTurnId,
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
            instruction: s.instruction,
            dependencies: s.dependencies,
            target: s.target ?? Prisma.DbNull,
            state: applied ? "blocked" : "queued",
            sourceRefs: s.sourceRefs ?? Prisma.DbNull,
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
  if (
    !steps.length &&
    recallsLastNight(text) &&
    e.capabilities.includes("search")
  ) {
    await tx.employeeWork.createMany({
      data: [
        {
          runId: run.id,
          key: "recall",
          kind: "search",
          title: "Find the original decision",
          instruction: text.slice(0, 180),
        },
        {
          runId: run.id,
          key: "_delivery",
          kind: "summary",
          title: "Decision and sources",
          instruction:
            "Answer from the matching verified decisions, cite their original message IDs and acknowledge ambiguity or missing evidence.",
          dependencies: ["recall"],
        },
      ],
    });
  } else if (!steps.length)
    await tx.employeeWork.create({
      data: {
        runId: run.id,
        key: "_plan",
        kind: "plan",
        title: "Plan the brief",
        instruction: "Prepare the next actions.",
        sourceRefs: refsJson(quotedRefs),
      },
    });
  await refreshRun(tx, e, run);
  return {
    messageId: message.id,
    topicId,
    runId: run.id,
    revision: run.revision,
  };
}
export async function topicContext(tx: Tx, r: EmployeeRun) {
  const incoming = await tx.employeeMessage.findUniqueOrThrow({
    where: { id: r.messageId },
  });
  // Pin the quote and owner decisions independently of the recent window.
  const scope = { topicId: r.topicId, sequence: { lt: incoming.sequence } };
  const [size] = await tx.$queryRaw<
    { characters: bigint; count: bigint }[]
  >`SELECT COALESCE(sum(length(text)),0)::bigint AS characters,count(*) AS count FROM "EmployeeMessage" WHERE "topicId"=${r.topicId} AND sequence<${incoming.sequence}`;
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
      where: scope,
      orderBy: { sequence: "desc" },
      take: full ? 512 : 32,
    }),
  ]);
  const selected = new Map<
    string,
    { id: string; role: string; text: string; sequence: number }
  >();
  let left = 22000;
  for (const m of [incoming, anchor, ...decisions, ...recent]) {
    if (!m || selected.has(m.id) || left <= 0) continue;
    const text = m.text.slice(0, left);
    left -= text.length;
    selected.set(m.id, { id: m.id, role: m.role, text, sequence: m.sequence });
  }
  return [...selected.values()].sort((a, b) => a.sequence - b.sequence);
}
