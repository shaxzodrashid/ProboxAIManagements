import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  EmployeeRun,
  EmployeeWork,
  Prisma,
  ProjectEmployee,
} from "@prisma/client";
import { Tx, unavailable } from "./employee-access";
import { EmployeeMessageDto } from "./employee.dto";
import { historyText } from "../sessions/session-history";
import { fingerprint, resolvedRuns } from "./employee-contract";
import { mergeEvidence } from "./employee-context-summary";
import { postedFiles } from "./employee-deliveries";
import type { SourceRef } from "./employee-search";
import { sessionEvidence } from "./employee-session-policy";

import { failureCode, planningFacts, stepFailure } from "./employee-failures";

export type Language = "en" | "uz" | "ru";

// Only explicit API operations select a mode. Every conversational request
// goes to the primary model, including short messages and slash commands.
export function messageMode(dto: EmployeeMessageDto, origin: string) {
  const mode =
    origin !== "owner" || dto.reviseRunId ? "work" : (dto.mode ?? "route");
  if (
    (dto.focusRunId && mode === "work") ||
    (dto.reviseRunId && dto.mode && dto.mode !== "work")
  )
    throw new BadRequestException("Choose chat or a work revision");
  return { mode, language: dto.language ?? "en" } as const;
}

export async function focusForChat(
  tx: Tx,
  e: ProjectEmployee,
  dto: EmployeeMessageDto,
) {
  const anchor = dto.replyToId
    ? await tx.employeeMessage.findFirst({
        where: { id: dto.replyToId, topic: { employeeId: e.id } },
        select: { id: true, topicId: true, replyToId: true },
      })
    : null;
  if (dto.replyToId && !anchor) throw unavailable();
  if (!dto.focusRunId && !anchor) return null;
  // The owner's revision can itself quote a prior brief. Its own run
  // takes precedence over that parent, regardless of query plan/order.
  const candidates = await tx.employeeRun.findMany({
    where: {
      lane: "work",
      topic: { employeeId: e.id },
      ...(dto.focusRunId
        ? { id: dto.focusRunId.toLowerCase() }
        : {
            messageId: {
              in: [
                anchor!.id,
                ...(anchor?.replyToId ? [anchor.replyToId] : []),
              ],
            },
          }),
    },
  });
  const selected =
    candidates.find((run) => run.messageId === anchor?.id) ??
    candidates[0] ??
    null;
  if (dto.focusRunId && !selected) throw unavailable();
  if (anchor && selected && selected.topicId !== anchor.topicId)
    throw new ConflictException("Focus and reply have different topics");
  return selected;
}

export function activeState(
  w: Pick<EmployeeWork, "state" | "leaseUntil">,
  now = new Date(),
) {
  return w.state === "leased"
    ? w.leaseUntil && w.leaseUntil > now
      ? "working"
      : "queued"
    : w.state;
}

// A delayed Session poll or a checkpoint is not a failed attempt.
export function nextRetry(
  work: Pick<EmployeeWork, "result" | "dueAt"> | undefined,
  now: Date,
) {
  if (!work?.result || work.dueAt <= now) return null;
  return /^(?:MODEL_[A-Z_]+|EMPLOYEE_EXECUTOR_UNAVAILABLE|DEPENDENCY_UNAVAILABLE|DAILY_BUDGET_EXHAUSTED)$/.test(
    work.result,
  )
    ? work.dueAt
    : null;
}

export async function workProgress(
  tx: Tx,
  e: ProjectEmployee,
  focus?: Pick<EmployeeRun, "initiativeId"> | null,
  topicId?: string,
  context?: { grants: Set<string>; refs: SourceRef[]; askedAt: Date },
) {
  const where: Prisma.EmployeeRunWhereInput = {
    lane: "work",
    topic: { employeeId: e.id },
    ...(focus
      ? { initiativeId: focus.initiativeId }
      : {
          ...(topicId ? { topicId } : {}),
          OR: [
            { status: { notIn: resolvedRuns } },
            // A late completion must not disappear on regeneration.
            ...(context
              ? [{ status: "completed", updatedAt: { gte: context.askedAt } }]
              : []),
          ],
        }),
  };
  const [rows, total] = await Promise.all([
    tx.employeeRun.findMany({
      where,
      orderBy: focus
        ? { revision: "desc" }
        : [{ updatedAt: "desc" }, { id: "asc" }],
      take: focus ? 1 : 8,
      select: {
        id: true,
        messageId: true,
        topicId: true,
        status: true,
        revision: true,
        updatedAt: true,
        message: { select: { text: true } },
        // A successful retry replaces the transient result. For one selected
        // revision retain a bounded account of the preceding failures.
        ...(focus
          ? {
              events: {
                where: { event: { in: ["retry", "blocked", "denied"] } },
                orderBy: { id: "desc" as const },
                take: 8,
                select: { workId: true, reason: true, at: true },
              },
            }
          : {}),
        work: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            state: true,
            kind: true,
            decision: true,
            attempts: true,
            target: true,
            leaseUntil: true,
            dueAt: true,
            result: true,
            artifactId: true,
            dependencies: true,
            key: true,
            interactions: {
              where: {
                kind: { in: ["question", "command", "file", "mcp"] },
                state: "pending",
                expiresAt: { gt: new Date() },
              },
              take: 1,
              select: { id: true, kind: true },
            },
          },
        },
      },
    }),
    focus ? 1 : tx.employeeRun.count({ where }),
  ]);
  const activeSessions = new Set<string>();
  const files = new Map<
    string,
    Awaited<ReturnType<typeof postedFiles>>["filesInChat"]
  >();
  for (const r of rows) {
    if (
      context &&
      r.work.some(
        (w) =>
          w.state === "done" &&
          ["document", "session", "plan"].includes(w.kind),
      )
    ) {
      const posted = await postedFiles(tx, e, context.grants, r);
      mergeEvidence(context.refs, posted.refs);
      files.set(r.id, posted.filesInChat);
    }
    for (const step of r.work) {
      if (
        step.kind !== "session" ||
        step.state !== "queued" ||
        !step.artifactId
      )
        continue;
      const session = await sessionEvidence(tx, e, step.artifactId);
      if (
        session?.status === "RUNNING" &&
        session.runLeaseExpiresAt &&
        session.runLeaseExpiresAt > new Date()
      ) {
        activeSessions.add(session.id);
        break;
      }
    }
  }
  return {
    total,
    paused: e.paused || undefined,
    items: rows.map((r) => {
      // Use the same timeline as Work and evidence, including completed plans.
      const steps = r.work.filter(
        (s) =>
          s.kind !== "progress" && (s.kind !== "route" || s.state !== "done"),
      );
      const done = new Set(
        r.work.filter((w) => w.state === "done").map((w) => w.key),
      );
      const review = steps.filter(
        (w) => w.state === "review" || w.interactions.length,
      );
      const working = steps.find((s) => activeState(s) === "working");
      const specialist = steps.find(
        (s) =>
          s.kind === "session" &&
          s.artifactId &&
          s.state === "queued" &&
          activeSessions.has(s.artifactId),
      );
      const blocked = steps.find(
        (s) => s.state === "blocked" || s.state === "denied",
      );
      const queued = steps
        .filter(
          (s) =>
            activeState(s) === "queued" &&
            s.dependencies.every((d) => done.has(d)),
        )
        .sort((a, b) => +a.dueAt - +b.dueAt)[0];
      const closed =
        resolvedRuns.includes(r.status) ||
        r.status === "stopping" ||
        r.status === "needs_verification";
      const status = closed
        ? r.status
        : e.paused
          ? "paused"
          : working
            ? "running"
            : review.length
              ? "waiting"
              : specialist
                ? "specialist"
                : queued
                  ? "queued"
                  : (blocked?.state ?? r.status);
      const current = working ?? review[0] ?? specialist ?? queued ?? blocked;
      const question = review.some(
        (s) =>
          s.kind === "question" ||
          s.interactions.some((i) => i.kind === "question"),
      );
      const title = Array.from(
        historyText(r.message.text).replace(/\s+/gu, " ").trim(),
      );
      const issueCode = blocked ? stepFailure(blocked) : null;
      const seen = new Set<string>();
      const recentFailures = (r.events ?? []).flatMap((event) => {
        const step = r.work.find((s) => s.id === event.workId);
        const reason = failureCode(event.reason);
        const key = event.workId + ":" + reason;
        if (step?.state !== "done" || !reason || seen.has(key)) return [];
        seen.add(key);
        return [
          {
            at: event.at,
            stage: step.kind,
            reason,
            recovered: true,
          },
        ];
      });
      const failure =
        r.status === "needs_verification"
          ? {
              stage: "session",
              reason: "SESSION_STOP_UNCONFIRMED",
            }
          : !closed && blocked
            ? {
                stage: blocked.kind,
                attempts: blocked.attempts,
                reason: issueCode,
                ...(blocked.kind === "plan"
                  ? { facts: planningFacts(steps) }
                  : {}),
              }
            : undefined;
      return {
        id: r.id,
        revision: r.revision,
        updatedAt: r.updatedAt,
        status,
        ...(context ? { filesInChat: files.get(r.id) ?? [] } : {}),
        brief:
          title.length > 240
            ? title.slice(0, 239).join("") + "…"
            : title.join(""),
        completed: steps.filter((w) => w.state === "done").length,
        steps: steps.length,
        review: review.length,
        question,
        step: closed ? null : current?.kind,
        ...(!closed && current?.kind === "wait" && current.state === "queued"
          ? { wakeAt: current.dueAt }
          : {}),
        retryAt: status === "queued" ? nextRetry(queued, new Date()) : null,
        ...(failure ? { failure } : {}),
        ...(recentFailures.length ? { recentFailures } : {}),
        reason:
          !closed && current?.state === "queued"
            ? current.result === "SAVING_SESSION_OUTPUT"
              ? current.result
              : failureCode(current.result)
            : (failure?.reason ?? null),
      };
    }),
  };
}

export function progressVersion(
  progress: Awaited<ReturnType<typeof workProgress>>,
) {
  // Lease heartbeats can change updatedAt and ordering without changing any
  // of the facts used in a read-only answer.
  return fingerprint([
    progress.total,
    progress.paused,
    progress.items
      .map((item) => ({ ...item, updatedAt: undefined }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ]);
}
