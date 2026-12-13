import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
  ProjectEmployee,
} from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  employeeAccess,
  employeeSettings,
  ownedEmployee,
  Scope,
  Tx,
  unavailable,
} from "./employee-access";
import {
  EmployeeDecisionDto,
  EmployeeMessageDto,
  EmployeeRunControlDto,
  EmployeeScheduleDto,
  EmployeeSearchDto,
  EmployeeSettingsDto,
} from "./employee.dto";
import {
  admit,
  notice,
  openWork,
  refreshRun,
  stoppedRuns,
} from "./employee-runs";
import { fingerprint, validTimezone } from "./employee-contract";
import {
  searchSources,
  sourceRefs,
  type SearchHit,
  type SourceRef,
} from "./employee-search";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import {
  employeeExecutor,
  imageExecutor,
  employeeSessionAuthority,
  sessionEvidence,
} from "./employee-session-policy";
import { questionsOf, validateAnswers } from "./employee-interactions";
import { EmployeeInteractionDto } from "./employee.dto";
import { reviewTask } from "./employee-effects";
import { approveAssignment } from "./employee-delegation";
import { employeeTools } from "./employee-tools";
import { checkedMedia } from "./employee-output";
import { sessionTarget } from "./employee-session-policy";
import { designTarget } from "./employee-design-review";

const messageView = (m: EmployeeMessage) => ({
  id: m.id,
  topicId: m.topicId,
  sequence: m.sequence,
  role: m.role,
  authorName: m.authorName,
  text: m.text,
  replyToId: m.replyToId,
  createdAt: m.createdAt,
});
@Injectable()
export class EmployeesService {
  constructor(private readonly db: PrismaService) {}
  // Share evidence only inside one authorized, repeatable-read snapshot.
  // Two revisions of the same source must never validate one another.
  private async resolveSources(
    tx: Tx,
    e: ProjectEmployee,
    grants: Set<string>,
    work: Pick<EmployeeWork, "sourceRefs">[],
  ) {
    const refKey = (r: SourceRef) => JSON.stringify([r.type, r.id, r.version]);
    const all = [
      ...new Map(
        work
          .flatMap((w) => sourceRefs(w.sourceRefs))
          .map((ref) => [refKey(ref), ref]),
      ).values(),
    ];
    const live = new Map<string, SearchHit>();
    for (let i = 0; i < all.length; i += 40) {
      const hits = await searchSources(
        tx,
        e,
        grants,
        { q: "" },
        all.slice(i, i + 40),
      );
      for (const hit of hits) live.set(refKey(hit), hit);
    }
    return (refs: SourceRef[]) =>
      refs.flatMap((ref) => {
        const hit = live.get(refKey(ref));
        return hit ? [hit] : [];
      });
  }
  private async projectRuns(
    tx: Tx,
    e: ProjectEmployee,
    grants: Set<string>,
    runs: (EmployeeRun & { work: EmployeeWork[] })[],
    resolve: (refs: SourceRef[]) => SearchHit[],
  ) {
    return Promise.all(
      runs.map(async (r) => {
        const items = await Promise.all(
          r.work.map(async (w) => {
            const refs = sourceRefs(w.sourceRefs),
              sources = resolve(refs);
            const session =
              w.kind === "session" && w.artifactId
                ? await sessionEvidence(tx, e, w.artifactId)
                : null;
            const readable =
              refs.length === sources.length &&
              !(w.kind === "session" && w.artifactId && !session);
            const interactions = session
              ? await tx.employeeInteraction.findMany({
                  where: { workId: w.id },
                  orderBy: { expiresAt: "desc" },
                  take: 32,
                })
              : [];
            const state =
              w.state === "leased"
                ? w.leaseUntil && w.leaseUntil > new Date()
                  ? "working"
                  : "queued"
                : w.state;
            const project = "/projects/" + e.projectId;
            let href: string | null = null;
            if (w.artifactId && readable) {
              if (w.kind === "task")
                href = project + "/tasks?task=" + w.artifactId;
              if (w.kind === "draft")
                href = project + "/spaces?draft=" + w.artifactId;
              if (w.kind === "session" && grants.has("sessions.read"))
                href = project + "/sessions?sessionId=" + w.artifactId;
            }
            return {
              id: w.id,
              key: w.key,
              kind: w.kind,
              title: readable ? w.title : "Source unavailable",
              state: readable ? state : "stale",
              fence: w.fence,
              dependencies: w.dependencies,
              model: w.model,
              result: readable ? w.result : "SOURCE_CHANGED",
              attempts: w.attempts,
              retryAt:
                readable &&
                w.state === "queued" &&
                w.result &&
                w.dueAt > new Date()
                  ? w.dueAt
                  : null,
              target: readable && w.kind === "session" ? w.target : null,
              destination:
                readable &&
                w.kind === "task" &&
                w.target &&
                typeof w.target === "object" &&
                !Array.isArray(w.target) &&
                typeof w.target.column === "string"
                  ? w.target.column
                  : null,
              designUrl:
                readable && w.kind === "design_review" && w.digest
                  ? designTarget(w.target).url
                  : null,
              interactions: interactions.map((i) => ({
                id: i.id,
                kind: i.kind,
                state:
                  ["pending", "authorized", "dispatching", "sent"].includes(
                    i.state,
                  ) && i.expiresAt <= new Date()
                    ? ["sent", "dispatching"].includes(i.state)
                      ? "needs_verification"
                      : "expired"
                    : i.state,
                questions: questionsOf(i.questions),
                summary: i.summary,
                version: i.version,
                expiresAt: i.expiresAt,
                disposition: i.disposition,
              })),
              href,
              digest: readable ? w.digest : null,
              sources: readable ? sources : [],
              decision: w.decision,
              reviewedAt: w.reviewedAt,
            };
          }),
        );
        const status =
          r.status === "completed" && items.some((w) => w.state === "stale")
            ? "stale"
            : e.paused && !stoppedRuns.includes(r.status)
              ? "paused"
              : r.status === "running" &&
                  !items.some((w) => w.state === "working")
                ? "queued"
                : r.status;
        return {
          id: r.id,
          topicId: r.topicId,
          messageId: r.messageId,
          initiativeId: r.initiativeId,
          revision: r.revision,
          status,
          calls: r.calls,
          limit: r.limit,
          work: items,
        };
      }),
    );
  }
  snapshot(actor: Scope, p: string, anchor?: string) {
    return this.db.$transaction(
      async (tx) => {
        const grants = await employeeAccess(tx, actor, p);
        const e = await tx.projectEmployee.findUnique({
          where: { projectId_ownerId: { projectId: p, ownerId: actor.id } },
        });
        const catalog = await EmployeeModelCatalog.load(tx);
        const sessionTools =
          e?.capabilities.includes("session") && grants.has("sessions.manage")
            ? (await employeeTools(tx, e.projectId, e.ownerId)).map(
                ({ tool }) => tool,
              )
            : [];
        const runtime = {
          ...catalog.runtime(e),
          sessions: Boolean(employeeExecutor()),
          imageSessions:
            sessionTools.includes("image-editor") &&
            !!imageExecutor(catalog.resolve(e).worker),
          alwaysOn: true,
          sessionTools,
        };
        if (!e) {
          if (anchor) throw unavailable();
          return {
            employee: null,
            runtime,
            messages: [],
            runs: [],
            schedules: [],
          };
        }
        const found = anchor
          ? await tx.employeeMessage.findFirst({
              where: { id: anchor, topic: { employeeId: e.id } },
            })
          : null;
        if (anchor && !found) throw unavailable();
        const topic = { topic: { employeeId: e.id } };
        const recent = await tx.employeeMessage.findMany({
          where: topic,
          orderBy: { sequence: "desc" },
          take: 60,
        });
        if (found) {
          const [before, after] = await Promise.all([
            tx.employeeMessage.findMany({
              where: {
                topicId: found.topicId,
                sequence: { lte: found.sequence },
              },
              orderBy: { sequence: "desc" },
              take: 12,
            }),
            tx.employeeMessage.findMany({
              where: {
                topicId: found.topicId,
                sequence: { gt: found.sequence },
              },
              orderBy: { sequence: "asc" },
              take: 12,
            }),
          ]);
          const existing = new Set(recent.map((m) => m.id));
          recent.push(
            ...[...before, ...after].filter((m) => !existing.has(m.id)),
          );
        }
        const order = {
          work: {
            orderBy: [{ createdAt: "asc" as const }, { key: "asc" as const }],
          },
        };
        const [active, last, schedules] = await Promise.all([
          tx.employeeRun.findMany({
            where: { ...topic, status: { notIn: stoppedRuns } },
            include: order,
            orderBy: { createdAt: "desc" },
            take: 40,
          }),
          tx.employeeRun.findMany({
            where: { ...topic, status: { in: stoppedRuns } },
            include: order,
            orderBy: { createdAt: "desc" },
            take: 10,
          }),
          tx.employeeSchedule.findMany({
            where: { employeeId: e.id, enabled: true },
            orderBy: { nextAt: "asc" },
            select: {
              id: true,
              brief: true,
              nextAt: true,
              intervalMinutes: true,
              timezone: true,
            },
          }),
        ]);
        const runs = [...active, ...last];
        // A deep link must still surface the matching controls beyond the
        // recent window, even with arbitrarily many simultaneous initiatives.
        if (found && !runs.some((r) => r.messageId === found.id)) {
          const anchored = await tx.employeeRun.findFirst({
            where: {
              ...topic,
              messageId: {
                in: [found.id, ...(found.replyToId ? [found.replyToId] : [])],
              },
            },
            include: order,
            orderBy: { createdAt: "desc" },
          });
          if (anchored && !runs.some((r) => r.id === anchored.id))
            runs.push(anchored);
        }
        const results = new Map<
          string,
          Pick<EmployeeWork, "result" | "sourceRefs">
        >(runs.flatMap((r) => r.work.map((w) => [w.id, w] as const)));
        // A quoted message may point beyond the most recent closed runs.
        const missing = new Set(
          recent.flatMap((m) =>
            m.resultWorkId && !results.has(m.resultWorkId)
              ? [m.resultWorkId]
              : [],
          ),
        );
        if (missing.size) {
          const older = await tx.employeeWork.findMany({
            where: { id: { in: [...missing] }, run: topic },
            select: { id: true, result: true, sourceRefs: true },
          });
          for (const w of older) results.set(w.id, w);
        }
        const resolve = await this.resolveSources(tx, e, grants, [
          ...results.values(),
        ]);
        return {
          employee: employeeSettings(e),
          runtime,
          messages: recent
            .sort((a, b) => a.sequence - b.sequence)
            .map((m) => {
              if (!m.resultWorkId) return { ...messageView(m), sources: [] };
              const work = results.get(m.resultWorkId);
              if (!work)
                return {
                  ...messageView(m),
                  text: "Source unavailable",
                  sources: [],
                };
              const refs = sourceRefs(work.sourceRefs);
              const sources = resolve(refs).sort(
                (a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id),
              );
              return {
                ...messageView(m),
                text:
                  refs.length === sources.length
                    ? (work.result ?? m.text)
                    : "Source unavailable",
                sources: refs.length === sources.length ? sources : [],
              };
            }),
          runs: await this.projectRuns(tx, e, grants, runs, resolve),
          schedules,
        };
      },
      { isolationLevel: "RepeatableRead", timeout: 14000 },
    );
  }
  settings(actor: Scope, p: string, dto: EmployeeSettingsDto) {
    return this.db.$transaction(async (tx) => {
      const grants = await employeeAccess(tx, actor, p, true);
      const key = { projectId: p, ownerId: actor.id },
        old = await tx.projectEmployee.findUnique({
          where: { projectId_ownerId: key },
        });
      if (dto.expectedRevision !== (old?.revision ?? 0))
        throw new ConflictException("Employee settings changed");
      const catalog = await EmployeeModelCatalog.load(tx);
      const defaults = catalog.defaults();
      const plannerModel =
        dto.plannerModel ?? old?.plannerModel ?? defaults.plannerModel;
      const workerModel =
        dto.workerModel !== undefined
          ? dto.workerModel
          : old?.plannerModel
            ? old.workerModel
            : dto.plannerModel
              ? null
              : defaults.workerModel;
      const selected = catalog.resolve({ plannerModel, workerModel });
      // Still allow pausing or removing a broken selection after catalog retirement.
      if (
        (plannerModel &&
          plannerModel !== old?.plannerModel &&
          !selected.planner) ||
        (workerModel && workerModel !== old?.workerModel && !selected.worker) ||
        (workerModel && !plannerModel)
      )
        throw new ConflictException("Employee model is unavailable");
      const { expectedRevision: _expectedRevision, ...fields } = dto;
      const data = {
        ...fields,
        autonomous: dto.autonomous ?? old?.autonomous ?? false,
        maxCalls: 0,
        dailyCalls: 0,
        plannerModel,
        workerModel,
        name: fields.name.trim(),
        mandate: fields.mandate.trim(),
        capabilities: [...fields.capabilities].sort(),
      };
      const added = data.capabilities.filter(
        (k) => !old?.capabilities.includes(k),
      );
      if (
        (added.includes("draft") && !grants.has("articles.create")) ||
        (added.includes("task") && !grants.has("tasks.create")) ||
        (added.includes("session") &&
          ![
            "sessions.create",
            "sessions.read",
            "projects.files.read",
            "projects.files.write",
          ].every((x) => grants.has(x)))
      )
        throw new ForbiddenException("Capability exceeds current permissions");
      const e = await tx.projectEmployee.upsert({
        where: { projectId_ownerId: key },
        create: { ...key, ...data, workspaceId: actor.workspaceId },
        update: { ...data, revision: { increment: 1 } },
      });
      if (old) {
        const changed =
          old.mandate !== e.mandate ||
          old.capabilities.join() !== e.capabilities.join();
        const active = {
          topic: { employeeId: e.id },
          status: { notIn: stoppedRuns },
        };
        await tx.employeeWork.updateMany({
          where: { run: active, state: "leased" },
          data: { state: "queued", fence: { increment: 1 }, leaseUntil: null },
        });
        if (!e.paused) {
          await tx.employeeWork.updateMany({
            where: {
              run: active,
              state: "queued",
              result: {
                in: [
                  "MODEL_UNCONFIGURED",
                  "MODEL_AUTH_FAILED",
                  "MODEL_REQUEST_REJECTED",
                  ...(old.plannerModel !== e.plannerModel ||
                  old.workerModel !== e.workerModel
                    ? [
                        "MODEL_UNAVAILABLE",
                        "MODEL_RATE_LIMITED",
                        "MODEL_RESPONSE_INVALID",
                        "MODEL_JSON_INVALID",
                        "MODEL_PLAN_INVALID",
                        "MODEL_OUTPUT_TRUNCATED",
                        "MODEL_OUTPUT_TOO_LONG",
                      ]
                    : []),
                ],
              },
            },
            data: { dueAt: new Date() },
          });
        }
        if (!changed && old.autonomous !== e.autonomous) {
          if (e.autonomous) {
            // Only steps awaiting action can resume. Declined and ambiguous
            // effects are deliberately excluded from standing delegation.
            await tx.employeeWork.updateMany({
              where: {
                run: active,
                state: "review",
                kind: { in: ["session", "task"] },
                decision: null,
              },
              data: {
                state: "queued",
                dueAt: new Date(),
                fence: { increment: 1 },
              },
            });
            await tx.employeeRun.updateMany({
              where: {
                ...active,
                status: "waiting",
                work: {
                  some: { state: "queued", kind: { in: ["session", "task"] } },
                },
              },
              data: { status: "queued" },
            });
          } else {
            await tx.employeeWork.updateMany({
              where: { run: active, state: "queued", decision: "delegated" },
              data: {
                state: "queued",
                decision: null,
                reviewerId: null,
                reviewedAt: null,
                fence: { increment: 1 },
                dueAt: new Date(),
              },
            });
          }
        }
        if (changed) {
          await tx.employeeWork.updateMany({
            where: { run: active, state: { in: openWork } },
            data: {
              state: "blocked",
              result: "MANDATE_CHANGED",
              decision: null,
              reviewerId: null,
              fence: { increment: 1 },
              leaseUntil: null,
            },
          });
          // Future occurrences are new briefs. They resolve the mandate and
          // all current grants again at intake and before every effect.
        }
        await tx.employeeRun.updateMany({
          where: active,
          data: {
            policyRevision: e.revision,
            limit: 0,
            ...(changed ? { status: "blocked" } : {}),
          },
        });
      }
      return employeeSettings(e);
    });
  }
  message(actor: Scope, p: string, dto: EmployeeMessageDto) {
    return this.db.$transaction(async (tx) => {
      const { employee } = await ownedEmployee(tx, actor, p, true);
      return admit(tx, employee, dto);
    });
  }
  search(actor: Scope, p: string, dto: EmployeeSearchDto) {
    return this.db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(tx, actor, p);
        return { items: await searchSources(tx, employee, grants, dto) };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  decide(actor: Scope, p: string, id: string, dto: EmployeeDecisionDto) {
    return this.db.$transaction(async (tx) => {
      const { employee: e, grants } = await ownedEmployee(tx, actor, p, true);
      const s = await tx.employeeWork.findFirst({
        where: { id, run: { topic: { employeeId: e.id } } },
        include: { run: true },
      });
      if (!s) throw unavailable();
      if (
        e.paused ||
        s.run.policyRevision !== e.revision ||
        stoppedRuns.includes(s.run.status) ||
        s.state !== "review" ||
        s.fence !== dto.expectedFence ||
        s.run.revision !== dto.expectedRevision
      )
        throw new ConflictException("Review is no longer current");
      const refs = sourceRefs(s.sourceRefs);
      if (
        refs.length &&
        (await searchSources(tx, e, grants, { q: "" }, refs)).length !==
          refs.length
      )
        throw new ConflictException("SOURCE_CHANGED");
      if (
        (dto.decision === "answer" &&
          (s.kind !== "question" || !dto.answer?.trim())) ||
        (dto.decision === "approve" && s.kind === "question") ||
        (dto.decision !== "answer" && dto.answer !== undefined)
      )
        throw new BadRequestException(
          "Unsupported disposition for this review",
        );
      if (
        dto.decision === "approve" &&
        s.kind === "task" &&
        (!grants.has("tasks.create") ||
          !s.result ||
          s.digest !== (await reviewTask(tx, e, s.title, s.result)).digest)
      )
        throw new ConflictException("Task proposal or target changed");
      if (
        dto.decision === "approve" &&
        s.kind === "session" &&
        ![
          "sessions.create",
          "sessions.read",
          "projects.files.read",
          "projects.files.write",
        ].every((k) => grants.has(k))
      )
        throw new ForbiddenException();
      const assignment =
        dto.decision === "approve" && s.kind === "session" && !s.artifactId
          ? await approveAssignment(tx, e, s, grants)
          : {};
      let exportFile = false;
      let verified: { type: string; id: string; version: string } | undefined;
      if (dto.decision === "approve" && s.kind === "session" && s.artifactId) {
        const native = await sessionEvidence(tx, e, s.artifactId);
        if (
          native?.status !== "COMPLETED" ||
          !native.libraryBinding?.checkpoint ||
          s.digest !==
            fingerprint([s.artifactId, native.libraryBinding.checkpoint])
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const tool = sessionTarget(s.target).plugin;
        if (tool) {
          if (!grants.has("sessions.manage")) throw new ForbiddenException();
          checkedMedia(native.libraryBinding.checkpoint, s.id, tool);
          exportFile = true;
        }
        verified = { type: "session", id: s.artifactId, version: s.digest };
      }
      const state =
        dto.decision === "deny"
          ? "denied"
          : dto.decision === "answer" ||
              s.kind === "design_review" ||
              (s.kind === "session" && s.artifactId && !exportFile)
            ? "done"
            : "queued";
      await tx.employeeWork.update({
        where: { id },
        data: {
          state,
          decision: dto.decision,
          ...assignment,
          ...(exportFile ? { result: "SAVING_SESSION_OUTPUT" } : {}),
          reviewerId: actor.id,
          reviewedAt: new Date(),
          fence: { increment: 1 },
          ...(dto.answer ? { result: dto.answer.trim() } : {}),
          ...(verified
            ? {
                sourceRefs: [
                  ...refs.map(({ type, id, version }) => ({
                    type,
                    id,
                    version,
                  })),
                  verified,
                ],
              }
            : {}),
          dueAt: new Date(),
        },
      });
      if (dto.answer)
        await notice(
          tx,
          e,
          s.run,
          "decision:" + id,
          dto.answer.trim(),
          "decision",
        );
      await refreshRun(tx, e, s.run);
      return { id, state };
    });
  }
  answerChild(
    actor: Scope,
    p: string,
    id: string,
    dto: EmployeeInteractionDto,
  ) {
    return this.db.$transaction(async (tx) => {
      const { employee: e, grants } = await ownedEmployee(tx, actor, p, true);
      const i = await tx.employeeInteraction.findFirst({
        where: { id, work: { run: { topic: { employeeId: e.id } } } },
        include: { work: { include: { run: true } } },
      });
      if (
        !i ||
        !grants.has("sessions.manage") ||
        !(await sessionEvidence(tx, e, i.sessionId))
      )
        throw unavailable();
      await employeeSessionAuthority(tx, i.workId, i.sessionId);
      if (
        i.state !== "pending" ||
        i.kind !== "question" ||
        i.expiresAt <= new Date() ||
        i.version !== dto.expectedVersion ||
        i.work.run.revision !== dto.expectedRevision
      )
        throw new ConflictException("Worker question is no longer current");
      const answers = validateAnswers(questionsOf(i.questions), dto.answers);
      await tx.employeeInteraction.update({
        where: { id },
        data: {
          answers,
          disposition: "answer",
          state: "authorized",
          actorId: actor.id,
          version: { increment: 1 },
        },
      });
      return { id, state: "authorized" };
    });
  }
  control(actor: Scope, p: string, id: string, dto: EmployeeRunControlDto) {
    return this.db.$transaction(async (tx) => {
      const { employee: e } = await ownedEmployee(tx, actor, p, true);
      const run = await tx.employeeRun.findFirst({
        where: { id, topic: { employeeId: e.id } },
      });
      if (!run) throw unavailable();
      if (run.revision !== dto.expectedRevision)
        throw new ConflictException("Brief revision changed");
      if (dto.action === "cancel" && run.status === "cancelled")
        return { id, status: run.status };
      if (stoppedRuns.includes(run.status))
        throw new ConflictException("Initiative is closed");
      if (dto.action === "cancel") {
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
        await notice(
          tx,
          e,
          run,
          "cancel",
          "Cancelled pending work. Previously accepted effects remain in work details.",
        );
        return { id, status };
      }
      if (e.paused) throw new ConflictException("Employee is paused");
      const changed = await tx.employeeWork.updateMany({
        where: {
          runId: id,
          state: "blocked",
          artifactId: null,
          result: {
            in: [
              "MODEL_UNCONFIGURED",
              "MODEL_UNAVAILABLE",
              "MODEL_RESPONSE_INVALID",
              "MODEL_JSON_INVALID",
              "MODEL_PLAN_INVALID",
              "MODEL_OUTPUT_TRUNCATED",
              "MODEL_OUTPUT_TOO_LONG",
              "MODEL_AUTH_FAILED",
              "MODEL_RATE_LIMITED",
              "MODEL_REQUEST_REJECTED",
              "DEPENDENCY_UNAVAILABLE",
              "CALL_BUDGET_EXHAUSTED",
              "EMPLOYEE_EXECUTOR_UNAVAILABLE",
              "TASK_BOARD_UNAVAILABLE",
              "TASK_TARGET_CHANGED",
              "AUTHORITY_CHANGED",
            ],
          },
        },
        data: {
          state: "queued",
          fence: { increment: 1 },
          attempts: 0,
          decision: null,
          reviewerId: null,
          result: null,
          dueAt: new Date(),
        },
      });
      if (!changed.count)
        throw new ConflictException(
          "Revise the brief or reconcile the previous effect",
        );
      await refreshRun(tx, e, run);
      return { id, status: "queued" };
    });
  }
  schedule(actor: Scope, p: string, dto: EmployeeScheduleDto) {
    return this.db.$transaction(async (tx) => {
      const { employee: e } = await ownedEmployee(tx, actor, p, true);
      const id = dto.requestId.toLowerCase(),
        nextAt = new Date(dto.nextAt),
        brief = dto.brief.trim();
      validTimezone(dto.timezone);
      if (!/(Z|[+-]\d\d:\d\d)$/i.test(dto.nextAt))
        throw new BadRequestException("Schedule requires an absolute instant");
      const inputHash = fingerprint([
        brief,
        nextAt.toISOString(),
        dto.intervalMinutes ?? null,
        dto.timezone,
      ]);
      const previous = await tx.employeeSchedule.findUnique({ where: { id } });
      if (previous) {
        if (previous.employeeId !== e.id || previous.inputHash !== inputHash)
          throw new ConflictException("Schedule key has different input");
        return { id };
      }
      if (e.paused || nextAt.getTime() <= Date.now())
        throw new ConflictException("Schedule is unavailable");
      await tx.employeeSchedule.create({
        data: {
          id,
          employeeId: e.id,
          inputHash,
          brief,
          nextAt,
          timezone: dto.timezone,
          intervalMinutes: dto.intervalMinutes,
        },
      });
      return { id };
    });
  }
  unschedule(actor: Scope, p: string, id: string) {
    return this.db.$transaction(async (tx) => {
      const { employee } = await ownedEmployee(tx, actor, p, true);
      const r = await tx.employeeSchedule.updateMany({
        where: { id, employeeId: employee.id },
        data: { enabled: false },
      });
      if (!r.count) throw unavailable();
      return { id, enabled: false };
    });
  }
}
