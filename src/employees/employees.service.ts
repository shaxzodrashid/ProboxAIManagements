import { priorityPair } from "./employee-priorities";
import { visibleRecoveries } from "./employee-document-recovery";
import {
  recordAgentInput,
  requireAgentLink,
  type AgentInput,
  type AgentLink,
} from "./employee-channels";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
} from "@nestjs/common";
import { EmployeeRun, EmployeeWork, ProjectEmployee } from "@prisma/client";
import { RedisCache } from "../cache/redis-cache";
import { ModelCatalogService } from "../sessions/model-catalog.service";
import { PrismaService } from "../prisma/prisma.service";
import { LibraryAssets } from "../library/library-assets.service";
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
  EmployeeReactionDto,
  EmployeeMemoryDto,
  EmployeeRunControlDto,
  EmployeeRunIndexDto,
  EmployeeScheduleDto,
  EmployeeSearchDto,
  EmployeeSettingsDto,
} from "./employee.dto";
import {
  admit,
  previousAcceptance,
  cancelPending,
  notice,
  openWork,
  refreshRun,
  reportFailure,
  stoppedRuns,
} from "./employee-runs";
import { fingerprint, resolvedRuns, workTitle } from "./employee-contract";
import { scheduleRule, scheduleHash, saveSchedule } from "./employee-calendar";
import {
  sourceReceipt,
  searchSources,
  searchProject,
  resolveSources,
  sourceRefs,
  type SearchHit,
  type SourceRef,
} from "./employee-search";
import { activityWindow, runIndex, type RunMessage } from "./employee-activity";
import {
  type InboxMessage,
  interactionWindow,
  linkedRuns,
  messageLink,
  messageWindow,
  runWindow,
} from "./employee-inbox-window";
import { conversationWindow } from "./employee-inbox-cache";
import { inboxEvidence } from "./employee-inbox-evidence";
import { inboxHead, type InboxView } from "./employee-inbox-cursor";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import {
  canDelegateSession,
  sessionReceipt,
  imageExecutor,
  employeeSessionAuthority,
  type InboxSessions,
  sessionEvidence,
} from "./employee-session-policy";
import { failedSessionIssue, sessionIssue } from "./employee-session-follow-up";
import {
  interactionSummary,
  questionsOf,
  validateAnswers,
} from "./employee-interactions";
import { EmployeeInteractionDto } from "./employee.dto";
import { reviewTask } from "./employee-effects";
import { pluginProposal } from "./employee-plugins";
import { ProjectPlugins } from "../plugins/project-plugins.service";
import { approveAssignment, isNewImage } from "./employee-delegation";
import { matchesImageReview } from "./employee-image-review";
import { employeeTools } from "./employee-tools";
import { checkedMedia } from "./employee-output";
import { sessionTarget } from "./employee-session-policy";
import { designTarget } from "./employee-design-review";
import { activeState, nextRetry } from "./employee-chat";
import { replyBlockReason } from "./employee-failures";
import { prepareAvatar } from "./employee-avatar";
import { browserConfig, browserTarget } from "./employee-browser";
import { listMemories, saveMemory, forgetMemory } from "./employee-memory";
import {
  questionOptions,
  ownerAnswer,
  displayQuestion,
} from "./employee-questions";
import type { IncomingAttachment } from "../sessions/session-attachments";
import {
  attachmentFields,
  type AttachmentMeta,
  fileRevisions,
  fileRef,
  attachmentLimits,
  attachmentPath,
  authorizedAttachment,
  downloadAttachment,
  prepareAttachments,
} from "./employee-attachments";

function pendingImageReview(w: EmployeeWork) {
  return (
    !!w.imageReviewId &&
    w.state === "review" &&
    !!w.digest &&
    !w.decision &&
    !w.reviewerId &&
    !w.reviewedAt &&
    !w.imageApprovalHash &&
    isNewImage(w)
  );
}

const messageView = (
  m: InboxMessage,
  runId: string | null,
  readable: boolean,
) => ({
  runId,
  workId: null,
  id: m.id,
  topicId: m.topicId,
  sequence: m.sequence,
  role: m.role,
  kind: m.kind,
  authorName: m.authorName,
  text: m.text,
  ...(readable && m.telegramStatus ? { telegramStatus: m.telegramStatus } : {}),
  ...(readable && m.role === "owner" && m.reaction
    ? { reaction: m.reaction }
    : {}),
  ...(readable && m.role === "employee"
    ? {
        reactionRevision: m.reactionRevision,
        ...(m.ownerReaction ? { ownerReaction: m.ownerReaction } : {}),
      }
    : {}),
  replyToId: m.replyToId,
  createdAt: new Date(m.createdAt),
});
@Injectable()
export class EmployeesService {
  constructor(
    private readonly db: PrismaService,
    private readonly sessionCatalog: ModelCatalogService,
    @Optional() private readonly assets?: LibraryAssets,
    @Optional() private readonly plugins?: ProjectPlugins,
    @Optional() private readonly cache?: RedisCache,
  ) {}
  private async projectRuns(
    tx: Tx,
    e: ProjectEmployee,
    grants: Set<string>,
    runs: (EmployeeRun & { work: EmployeeWork[]; message: RunMessage })[],
    resolve: (refs: SourceRef[]) => SearchHit[],
    sessions: InboxSessions,
  ) {
    const now = new Date();
    const activity = await activityWindow(
      tx,
      runs.map((r) => r.id),
      grants.has("sessions.manage"),
    );
    const reviews = await tx.employeeActionReview.findMany({
      where: { workId: { in: runs.flatMap((r) => r.work.map((w) => w.id)) } },
      orderBy: { createdAt: "asc" },
      select: {
        workId: true,
        id: true,
        phase: true,
        revision: true,
        outcome: true,
        risk: true,
        reason: true,
        model: true,
        createdAt: true,
      },
    });
    const sessionWork = grants.has("sessions.manage")
      ? runs.flatMap((r) =>
          r.work.flatMap((w) =>
            w.kind === "session" && w.artifactId && sessions.has(w.artifactId)
              ? [w.id]
              : [],
          ),
        )
      : [];
    const prompts = await interactionWindow(tx, sessionWork);
    const recoveries = await visibleRecoveries(tx, e, grants, runs);
    return Promise.all(
      runs.map(async (r) => {
        const deadlines: number[] = [];
        const items = await Promise.all(
          r.work
            .filter(
              (w) =>
                w.kind !== "progress" &&
                (w.kind !== "route" || w.state !== "done"),
            )
            .map(async (w) => {
              const refs = sourceRefs(w.sourceRefs),
                sources = resolve(refs);
              const session =
                w.kind === "session" && w.artifactId
                  ? sessions.get(w.artifactId)
                  : null;
              const readable =
                refs.length === sources.length &&
                (w.kind !== "task_check" ||
                  e.capabilities.includes("search")) &&
                !(w.kind === "session" && w.artifactId && !session);
              const interactions = prompts.get(w.id) ?? [];
              const state =
                w.state === "queued" &&
                session?.status === "RUNNING" &&
                session.runLeaseExpiresAt &&
                session.runLeaseExpiresAt > now
                  ? "working"
                  : activeState(w, now);
              const queuedMedia =
                readable &&
                state === "queued" &&
                session?.status === "QUEUED" &&
                session.employeeWorkId === w.id &&
                !!session.managedWorkspaceId;
              const retryAt =
                queuedMedia &&
                session.startupRetryAt &&
                session.startupRetryAt > now
                  ? session.startupRetryAt
                  : null;
              const held = state === "queued" && !!w.heldForReplyId;
              let result = held ? "OWNER_REPLY_PENDING" : w.result;
              let blockedSessionId: string | undefined;
              if (queuedMedia) {
                result =
                  (retryAt && sessionIssue(session.recoveryReason)) ||
                  "MEDIA_SESSION_QUEUED";
                if (retryAt) deadlines.push(+retryAt);
              } else if (readable && state === "blocked") {
                result = replyBlockReason(w.target) ?? result;
                if (
                  result === "SESSION_NEEDS_VERIFICATION" &&
                  session?.employeeWorkId === w.id
                )
                  result = (await failedSessionIssue(tx, session)) ?? result;
                if (
                  w.kind === "route" &&
                  result === "SESSION_FOLLOW_UP_UNAVAILABLE" &&
                  w.target &&
                  typeof w.target === "object" &&
                  !Array.isArray(w.target) &&
                  typeof w.target.blockedSessionId === "string"
                ) {
                  const original = await sessionEvidence(
                    tx,
                    e,
                    w.target.blockedSessionId,
                  );
                  if (original?.employeeWorkId) {
                    blockedSessionId = original.id;
                    result = (await failedSessionIssue(tx, original)) ?? result;
                  }
                }
              }
              if (readable) {
                if (w.state === "leased" && w.leaseUntil)
                  deadlines.push(+w.leaseUntil);
                if (
                  w.state === "queued" &&
                  session?.status === "RUNNING" &&
                  session.runLeaseExpiresAt
                )
                  deadlines.push(+session.runLeaseExpiresAt);
                if (state === "queued" && (w.result || w.kind === "wait"))
                  deadlines.push(+w.dueAt);
                for (const i of interactions)
                  if (
                    ["pending", "authorized", "dispatching", "sent"].includes(
                      i.state,
                    )
                  )
                    deadlines.push(+i.expiresAt);
              }
              const project = "/projects/" + e.projectId;
              let href: string | null = null;
              if (blockedSessionId && grants.has("sessions.read"))
                href = project + "/sessions?sessionId=" + blockedSessionId;
              if (w.artifactId && readable) {
                if (w.kind === "task")
                  href = project + "/tasks?task=" + w.artifactId;
                if (w.kind === "draft")
                  href = project + "/spaces?draft=" + w.artifactId;
                if (w.kind === "document")
                  href = attachmentPath(e.projectId, w.artifactId);
                if (w.kind === "session" && grants.has("sessions.read"))
                  href = project + "/sessions?sessionId=" + w.artifactId;
              }
              return {
                id: w.id,
                key: w.key,
                kind: w.kind,
                title: readable
                  ? workTitle(w, r.modelLed)
                  : "Source unavailable",
                state: readable ? state : "stale",
                fence: w.fence,
                ...(readable &&
                e.autoReview &&
                !e.paused &&
                r.policyRevision === e.revision &&
                !stoppedRuns.includes(r.status) &&
                canDelegateSession(grants, "new") &&
                grants.has("sessions.manage") &&
                grants.has("tasks.create") &&
                pendingImageReview(w)
                  ? { imageReviewId: w.imageReviewId }
                  : {}),
                dependencies: w.dependencies,
                createdAt: w.createdAt,
                updatedAt: w.updatedAt,
                inputTokens: readable ? w.inputTokens : null,
                outputTokens: readable ? w.outputTokens : null,
                model: readable ? w.model : null,
                result: readable ? result : "SOURCE_CHANGED",
                ...(readable && recoveries.has(w.id)
                  ? { recoveryMessageId: recoveries.get(w.id) }
                  : {}),
                question:
                  readable && w.kind === "question"
                    ? {
                        id: w.id,
                        question: w.instruction,
                        options: questionOptions(w),
                      }
                    : null,
                schedule:
                  readable && w.kind === "schedule" && w.digest
                    ? w.target
                    : null,
                attempts: w.attempts,
                ...(readable && w.kind === "wait" && state === "queued"
                  ? { wakeAt: w.dueAt }
                  : {}),
                retryAt:
                  readable && state === "queued" && !held
                    ? (retryAt ?? nextRetry(w, now))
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
                browserUrl:
                  readable && w.kind === "browser" && w.digest
                    ? browserTarget(w.target).url
                    : null,
                interactions: (readable ? interactions : []).map((i) => ({
                  id: i.id,
                  kind: i.kind,
                  state:
                    ["pending", "authorized", "dispatching", "sent"].includes(
                      i.state,
                    ) && i.expiresAt <= now
                      ? ["sent", "dispatching"].includes(i.state)
                        ? "needs_verification"
                        : "expired"
                      : i.state,
                  questions: questionsOf(i.questions),
                  summary: interactionSummary(i),
                  version: i.version,
                  expiresAt: i.expiresAt,
                  disposition: i.disposition,
                })),
                href,
                digest: readable ? w.digest : null,
                sources: readable ? sources : [],
                decision: readable ? w.decision : null,
                reviewedAt: readable ? w.reviewedAt : null,
                reviews: readable
                  ? reviews.filter((v) => v.workId === w.id)
                  : [],
              };
            }),
        );
        const status =
          r.status === "completed" && items.some((w) => w.state === "stale")
            ? "stale"
            : e.paused && !stoppedRuns.includes(r.status)
              ? "paused"
              : r.status === "queued" &&
                  items.some((w) => w.state === "working")
                ? "running"
                : r.status === "running" &&
                    !items.some((w) => w.state === "working")
                  ? "queued"
                  : r.status;
        return {
          id: r.id,
          ...activity(
            r,
            items,
            r.work.find((w) => w.kind === "route" && w.state === "done")?.id,
          ),
          lane: r.lane,
          updatedAt: r.updatedAt,
          refreshAt:
            deadlines.filter((d) => d > +now).sort((a, b) => a - b)[0] ?? null,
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
  snapshot(
    actor: Scope,
    p: string,
    anchor?: string,
    after?: string,
    view: InboxView = "all",
    refreshRuns?: string,
  ) {
    return this.db.$transaction(
      async (tx) => {
        const { grants, e, catalog, cursor, changes, pluginConnections } =
          await inboxHead(tx, actor, p, view);
        const delta = changes(after, refreshRuns);
        const readMessages = view !== "settings" && (!delta || delta.messages);
        const readRuns = view !== "settings" && (!delta || delta.runs);
        const readSchedules =
          view !== "conversation" && (!delta || delta.schedules);
        const sessionTools =
          (!delta || delta.settings) &&
          e?.capabilities.includes("session") &&
          grants.has("sessions.manage") &&
          grants.has("projects.files.read") &&
          grants.has("projects.files.write")
            ? (await employeeTools(tx, e.projectId, e.ownerId)).map(
                ({ tool }) => tool,
              )
            : [];
        const runtime = {
          ...catalog.runtime(e),
          sessions: canDelegateSession(grants),
          imageSessions:
            sessionTools.includes("image-editor") &&
            !!imageExecutor(catalog.resolve(e).worker),
          alwaysOn: true,
          subAgents: true,
          browser: !!browserConfig(),
          plugins: !!this.plugins?.worker.enabled,
          pluginConnections,
          separateChat: true,
          semanticRouting: true,
          taskWatches: true,
          runIndex: true,
          autoReview: true,
          avatars: true,
          memory: true,
          attachments: attachmentLimits,
          sessionTools,
        };
        if (!e) {
          if (anchor) throw unavailable();
          return {
            employee: null,
            cursor,
            runtime,
            messages: [],
            runs: [],
            schedules: [],
          };
        }
        const found = anchor
          ? await tx.employeeMessage.findFirst({
              where: { id: anchor, topic: { employeeId: e.id } },
              select: {
                id: true,
                topicId: true,
                sequence: true,
                replyToId: true,
              },
            })
          : null;
        if (anchor && !found) throw unavailable();
        const topic = { topic: { employeeId: e.id } };
        const conversation =
          this.cache &&
          view === "conversation" &&
          !anchor &&
          after === undefined &&
          refreshRuns === undefined
            ? await conversationWindow(this.cache, tx, e, cursor)
            : undefined;
        const [
          { messages, messageIds },
          { runs, runIds, openWorkCount },
          schedules,
        ] = await Promise.all([
          conversation
            ? { messages: conversation.messages, messageIds: [] }
            : readMessages
              ? messageWindow(tx, e.id, found, delta?.messageIds)
              : { messages: [], messageIds: [] },
          readRuns
            ? runWindow(tx, e.id, found, delta?.runIds, conversation)
            : { runs: [], runIds: [], openWorkCount: undefined },
          !readSchedules
            ? []
            : tx.employeeSchedule.findMany({
                where: { employeeId: e.id, enabled: true },
                orderBy: { nextAt: "asc" },
                select: {
                  id: true,
                  brief: true,
                  nextAt: true,
                  intervalMinutes: true,
                  localTime: true,
                  weekdays: true,
                  until: true,
                  remaining: true,
                  lastAt: true,
                  lastRunId: true,
                  watch: true,
                  checkedAt: true,
                  quietChecks: true,
                  failedAt: true,
                  retryAt: true,
                  failureCount: true,
                  matchCount: true,
                  timezone: true,
                },
              }),
        ]);
        const results = new Map<
          string,
          Pick<
            EmployeeWork,
            | "result"
            | "sourceRefs"
            | "instruction"
            | "kind"
            | "target"
            | "title"
          >
        >(runs.flatMap((r) => r.work.map((w) => [w.id, w] as const)));
        // A quoted message may point beyond the most recent closed runs.
        const missing = new Set(
          messages.flatMap((m) =>
            m.resultWorkId && !results.has(m.resultWorkId)
              ? [m.resultWorkId]
              : [],
          ),
        );
        if (missing.size) {
          const older = await tx.employeeWork.findMany({
            where: { id: { in: [...missing] }, run: topic },
            select: {
              id: true,
              result: true,
              sourceRefs: true,
              instruction: true,
              title: true,
              kind: true,
              target: true,
            },
          });
          for (const w of older) results.set(w.id, w);
        }
        const files = !messages.length
          ? []
          : await tx.employeeAttachment.findMany({
              where: {
                messageId: { in: messages.map((m) => m.id) },
                message: { topic: { employeeId: e.id } },
              },
              select: attachmentFields,
              orderBy: { position: "asc" },
            });
        const { sessions, resolve, readResult } = await inboxEvidence(
          tx,
          e,
          grants,
          messages,
          results,
          files,
          runs.flatMap((r) =>
            r.work.flatMap((w) =>
              w.kind === "session" && w.artifactId ? [w.artifactId] : [],
            ),
          ),
        );
        const links = conversation
          ? []
          : await linkedRuns(
              tx,
              e.id,
              messages,
              schedules.flatMap((s) => (s.lastRunId ? [s.lastRunId] : [])),
            );
        const reports = new Map(links.map((l) => [l.id, l]));
        const replies = new Map<string, string>(
          conversation?.replies ?? links.map((l) => [l.messageId, l.id]),
        );
        const projectedSchedules = schedules.map((s) => {
          const last = s.lastRunId ? reports.get(s.lastRunId) : undefined;
          return {
            ...s,
            lastMessageId: last?.messageId ?? null,
            lastStartedAt: last?.createdAt ?? null,
            previousOpen: !!last && !resolvedRuns.includes(last.status),
          };
        });
        const projectedRuns = runs.length
          ? await this.projectRuns(tx, e, grants, runs, resolve, sessions)
          : [];
        // Explicit answers are separate owner messages addressed to the brief.
        // Rebuild the full server receipt key from readable questions only.
        const answers = new Map<
          string,
          { topicId: string; messageId: string; workId: string }
        >();
        for (const run of projectedRuns)
          for (const work of run.work)
            if (
              work.kind === "question" &&
              work.state === "done" &&
              work.decision === "answer" &&
              work.reviewedAt
            )
              answers.set(fingerprint([run.id + ":decision:" + work.id]), {
                topicId: run.topicId,
                messageId: run.messageId,
                workId: work.id,
              });
        const attachmentView = (f: AttachmentMeta) => ({
          ...f,
          href: f.libraryRevisionId
            ? "/projects/" +
              p +
              "/library/revisions/" +
              f.libraryRevisionId +
              "/download"
            : attachmentPath(p, f.id),
        });
        const attentionIds = messages
          .filter((m) => m.kind === "attention")
          .map((m) => m.id);
        const explained = new Map(
          attentionIds.length
            ? (
                await tx.employeeIssueReport.findMany({
                  where: {
                    messageId: { in: attentionIds },
                    phase: { in: ["blocked", "delayed"] },
                    dueAt: null,
                    work: { run: { topic: { employeeId: e.id } } },
                  },
                  select: {
                    messageId: true,
                    workId: true,
                    generation: true,
                    reportedGeneration: true,
                    reason: true,
                    phase: true,
                    work: { select: { state: true, result: true } },
                  },
                })
              )
                .filter(
                  (row) =>
                    row.generation === row.reportedGeneration &&
                    row.work.result === row.reason &&
                    row.work.state ===
                      (row.phase === "delayed" ? "queued" : "blocked"),
                )
                .map((row) => [row.messageId, row.workId] as const)
            : [],
        );
        const projectedMessages = messages.map((m) => {
          const result = readResult(m);
          const message = messageView(
            m,
            (m.role === "employee" || m.role === "system") && m.replyToId
              ? (replies.get(m.replyToId) ?? null)
              : null,
            !m.resultWorkId || !!result,
          );
          const attachments = files
            .filter(
              (f) =>
                f.messageId === m.id &&
                (!f.libraryRevisionId || resolve([fileRef(f)]).length),
            )
            .map(attachmentView);
          if (!m.resultWorkId) {
            const answer =
              m.role === "decision" && m.answerKey && answers.get(m.answerKey);
            return {
              ...message,
              workId:
                explained.get(m.id) ??
                (answer &&
                answer.topicId === m.topicId &&
                answer.messageId === m.replyToId
                  ? answer.workId
                  : null),
              attachments,
              sources: [],
            };
          }
          if (!result)
            return {
              ...message,
              kind: "source_unavailable",
              text: "Source unavailable",
              attachments: [],
              sources: [],
            };
          const { work, sources, receipt, previous } = result;
          // Keep evidence in the run details after checking every original
          // reference. The file notice itself only needs the preview.
          if (receipt?.messageId === m.id)
            return {
              ...message,
              workId: m.resultWorkId,
              text: m.text || work.title,
              attachments: [attachmentView(receipt)],
              sources: [],
            };
          return {
            ...message,
            // Multiple questions can share a run and reply target. Only the
            // authorized result relation identifies the exact step.
            workId: m.resultWorkId,
            attachments: previous?.map(attachmentView) ?? attachments,
            text:
              work.kind === "question"
                ? displayQuestion(work)
                : (work.result ?? m.text),
            sources: sources.sort(
              (a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id),
            ),
          };
        });
        // Ordered IDs are authoritative for removals and window eviction.
        // An absent collection was untouched. An empty order clears it.
        if (delta)
          return {
            base: after!,
            cursor,
            ...(delta.settings
              ? { employee: employeeSettings(e), runtime }
              : {}),
            ...(delta.messages
              ? {
                  messages: projectedMessages,
                  messageIds,
                }
              : {}),
            ...(delta.runs
              ? { runs: projectedRuns, runIds, openWorkCount }
              : {}),
            ...(delta.schedules ? { schedules: projectedSchedules } : {}),
          };
        return {
          cursor,
          employee: employeeSettings(e),
          runtime,
          messages: projectedMessages,
          runs: projectedRuns,
          openWorkCount,
          schedules: projectedSchedules,
        };
      },
      { isolationLevel: "RepeatableRead", timeout: 14000 },
    );
  }
  avatar(actor: Scope, p: string, digest: string) {
    return this.db.$transaction(
      async (tx) => {
        const { employee } = await ownedEmployee(tx, actor, p);
        if (
          !/^[a-f0-9]{64}$/.test(digest) ||
          employee.avatar !== "photo:" + digest
        )
          throw unavailable();
        const image = await tx.employeePortrait.findUnique({
          where: { employeeId: employee.id },
          select: { bytes: true },
        });
        if (!image) throw unavailable();
        return Buffer.from(image.bytes);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  async settings(actor: Scope, p: string, dto: EmployeeSettingsDto) {
    if (dto.avatar?.startsWith("data:"))
      await employeeAccess(this.db, actor, p);
    const avatar = await prepareAvatar(dto.avatar);
    return this.db.$transaction(async (tx) => {
      const grants = await employeeAccess(tx, actor, p, true);
      const key = { projectId: p, ownerId: actor.id },
        old = await tx.projectEmployee.findUnique({
          where: { projectId_ownerId: key },
        });
      if (dto.expectedRevision !== (old?.revision ?? 0))
        throw new ConflictException("Project agent settings changed");
      const catalog = await EmployeeModelCatalog.load(tx);
      const defaults = catalog.defaults();
      const plannerModel =
        dto.plannerModel ?? old?.plannerModel ?? defaults.plannerModel;
      // Already accepted jobs and managed image Sessions retain their original
      // execution route. New agent settings only select the primary model.
      const workerModel = old?.workerModel ?? null;
      const selected = catalog.resolve({ plannerModel, workerModel });
      if (
        dto.decisionProvider &&
        dto.decisionProvider !== "off" &&
        dto.decisionProvider !== old?.decisionProvider &&
        !catalog.decisionProviders().includes(dto.decisionProvider)
      )
        throw new ConflictException(
          "Project agent decision provider is unavailable",
        );
      // Still allow pausing or removing a broken selection after catalog retirement.
      if (
        plannerModel &&
        plannerModel !== old?.plannerModel &&
        !selected.planner
      )
        throw new ConflictException("Project agent model is unavailable");
      const {
        expectedRevision: _expectedRevision,
        avatar: _avatar,
        ...fields
      } = dto;
      const data = {
        ...fields,
        ...(avatar ? { avatar: avatar.key } : {}),
        autonomous:
          dto.autonomous ??
          (dto.autoReview ? false : (old?.autonomous ?? false)),
        autoReview:
          dto.autoReview ??
          (dto.autonomous ? false : (old?.autoReview ?? false)),
        priorities: priorityPair(dto.priorities ?? old?.priorities),
        maxCalls: 0,
        dailyCalls: 0,
        plannerModel,
        workerModel,
        name: fields.name.trim(),
        mandate: fields.mandate.trim(),
        capabilities: [...fields.capabilities].sort(),
      };
      if (data.autoReview && data.autonomous)
        throw new BadRequestException("Select only one approval mode");
      const added = data.capabilities.filter(
        (k) => !old?.capabilities.includes(k),
      );
      if (
        (added.includes("draft") && !grants.has("articles.create")) ||
        (added.includes("task") && !grants.has("tasks.create")) ||
        (added.includes("session") && !canDelegateSession(grants))
      )
        throw new ForbiddenException("Capability exceeds current permissions");
      const e = await tx.projectEmployee.upsert({
        where: { projectId_ownerId: key },
        create: { ...key, ...data, workspaceId: actor.workspaceId },
        update: { ...data, revision: { increment: 1 } },
      });
      if (avatar?.bytes) {
        const bytes = new Uint8Array(avatar.bytes);
        await tx.employeePortrait.upsert({
          where: { employeeId: e.id },
          create: { employeeId: e.id, bytes },
          update: { bytes },
        });
      } else if (avatar && old?.avatar.startsWith("photo:")) {
        await tx.employeePortrait.deleteMany({ where: { employeeId: e.id } });
      }
      if (old) {
        if (
          old.capabilities.includes("search") &&
          !e.capabilities.includes("search")
        ) {
          await tx.employeeSchedule.updateMany({
            where: { employeeId: e.id, enabled: true, watch: { not: null } },
            data: { enabled: false },
          });
        }
        const changed =
          old.mandate !== e.mandate ||
          old.capabilities.join() !== e.capabilities.join();
        const active = {
          topic: { employeeId: e.id },
          status: { notIn: stoppedRuns },
        };
        // Renaming an employee or changing its portrait must not cancel a
        // running request, discard an approval or spend another model call.
        if (
          !changed &&
          old.plannerModel === e.plannerModel &&
          old.workerModel === e.workerModel &&
          old.priorities.join() === e.priorities.join() &&
          old.autonomous === e.autonomous &&
          old.autoReview === e.autoReview &&
          old.paused === e.paused
        ) {
          // Invalidate outstanding routing advice without interrupting unrelated
          // sessions, execution or reviews. Comparisons have no authority and
          // recheck their own provider and sharing settings before failover.
          if (
            old.decisionProvider !== e.decisionProvider ||
            old.decisionFallback !== e.decisionFallback
          )
            await tx.employeeWork.updateMany({
              where: { run: active, kind: "route", state: "leased" },
              data: {
                state: "queued",
                fence: { increment: 1 },
                leaseUntil: null,
              },
            });
          await tx.employeeRun.updateMany({
            where: active,
            data: { policyRevision: e.revision },
          });
          return employeeSettings(e);
        }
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
        if (
          !changed &&
          (old.autonomous !== e.autonomous || old.autoReview !== e.autoReview)
        ) {
          // Changing output review preferences must not revoke a running
          // Session's launch receipt at the next runner heartbeat. Discard
          // any combined PNG approval and apply the new mode at export.
          const launched = {
            run: { modelLed: true },
            kind: "session",
            artifactId: { not: null },
            result: null,
          };
          await tx.employeeWork.updateMany({
            where: {
              ...launched,
              run: { ...active, ...launched.run },
              state: "queued",
              decision: { in: ["delegated", "auto_review"] },
            },
            data: {
              decision: "delegated",
              imageApprovalHash: null,
              imageReviewId: null,
            },
          });
          await tx.employeeWork.updateMany({
            where: {
              run: active,
              state: "queued",
              decision: { in: ["delegated", "auto_review"] },
              NOT: launched,
            },
            data: {
              decision: null,
              reviewerId: null,
              reviewedAt: null,
              imageApprovalHash: null,
              imageReviewId: null,
              fence: { increment: 1 },
              dueAt: new Date(),
            },
          });
          if (e.autonomous || e.autoReview) {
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
                imageReviewId: null,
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
              imageApprovalHash: null,
              imageReviewId: null,
              fence: { increment: 1 },
              leaseUntil: null,
            },
          });
          // Group a settings change into one receipt per affected request,
          // even when it invalidated many pending steps at once.
          const affected = await tx.employeeRun.findMany({
            where: {
              ...active,
              work: { some: { state: "blocked", result: "MANDATE_CHANGED" } },
            },
            include: {
              work: {
                where: { state: "blocked", result: "MANDATE_CHANGED" },
                select: { id: true, kind: true, fence: true, target: true },
                orderBy: { id: "asc" },
                take: 1,
              },
            },
          });
          for (const run of affected)
            await reportFailure(tx, e, run, run.work[0]!);
          // Future occurrences are new briefs. They resolve the mandate and
          // all current grants again at intake and before every effect.
        }
        await tx.employeeRun.updateMany({
          where: active,
          data: {
            policyRevision: e.revision,
            ...(changed ? { status: "blocked" } : {}),
          },
        });
      }
      return employeeSettings(e);
    });
  }
  reaction(actor: Scope, p: string, id: string, dto: EmployeeReactionDto) {
    return this.db.$transaction(async (tx) => {
      const { employee, grants } = await ownedEmployee(tx, actor, p, true);
      const topic = { employeeId: employee.id };
      const target = { id, role: "employee", topic };
      const message = await tx.employeeMessage.findFirst({
        where: {
          ...target,
          OR: [{ resultWorkId: null }, { resultWork: { run: { topic } } }],
        },
        select: {
          id: true,
          requestKey: true,
          ownerReaction: true,
          reactionRevision: true,
          resultWorkId: true,
          resultWork: {
            select: { kind: true, target: true, sourceRefs: true },
          },
        },
      });
      if (!message) throw unavailable();
      if (message.resultWorkId) {
        if (!message.resultWork) throw unavailable();
        const link = messageLink(message);
        const { readResult } = await inboxEvidence(
          tx,
          employee,
          grants,
          [link],
          new Map([[message.resultWorkId, message.resultWork]]),
        );
        if (!readResult(link)) throw unavailable();
      }
      // Desired state makes a lost-response retry harmless. An old change
      // must never overwrite a newer choice, even after a removal.
      const { reaction, expectedRevision } = dto;
      if (message.ownerReaction === reaction)
        return {
          messageId: id,
          ownerReaction: reaction,
          reactionRevision: message.reactionRevision,
        };
      if (message.reactionRevision !== expectedRevision)
        throw new ConflictException("REACTION_CHANGED");
      const changed = await tx.employeeMessage.updateMany({
        where: {
          ...target,
          resultWorkId: message.resultWorkId,
          reactionRevision: expectedRevision,
        },
        data: { ownerReaction: reaction, reactionRevision: { increment: 1 } },
      });
      if (changed.count !== 1) throw new ConflictException("REACTION_CHANGED");
      return {
        messageId: id,
        ownerReaction: reaction,
        reactionRevision: expectedRevision + 1,
      };
    });
  }
  receipt(actor: Scope, p: string, requestId: string) {
    return this.db.$transaction(
      async (tx) => {
        const { employee } = await ownedEmployee(tx, actor, p);
        const receipt = await previousAcceptance(
          tx,
          employee.id + ":" + requestId.toLowerCase(),
        );
        if (!receipt) throw unavailable();
        return receipt;
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  async message(
    actor: Scope,
    p: string,
    dto: EmployeeMessageDto,
    files: IncomingAttachment[] = [],
    telegram?: AgentInput,
  ) {
    const ids = (dto.inputRevisionIds ?? []).map((id) => id.toLowerCase());
    if (!dto.text?.trim() && !files.length && !ids.length)
      throw new BadRequestException("Include a message or file");
    const revisions =
      files.length || ids.length
        ? await this.db.$transaction(async (tx) => {
            const { employee } = await ownedEmployee(tx, actor, p);
            return fileRevisions(tx, employee, ids);
          })
        : [];
    const storage = this.assets?.storage;
    const prepared = await prepareAttachments(
      files,
      revisions,
      storage?.verified.bind(storage),
    );
    return this.db.$transaction(
      async (tx) => {
        const { employee } = await ownedEmployee(tx, actor, p, true);
        if (ids.length) {
          const current = await fileRevisions(tx, employee, ids);
          if (
            current.some(
              (v, i) =>
                v.sha256 !== revisions[i]?.sha256 ||
                v.requestedName !== revisions[i]?.requestedName,
            )
          )
            throw new ConflictException("SOURCE_CHANGED");
        }
        const receipt = await admit(tx, employee, dto, {
          catalog: this.sessionCatalog,
          files: prepared,
          telegram: !!telegram,
        });
        if (telegram) await recordAgentInput(tx, employee, telegram, receipt);
        return receipt;
      },
      { timeout: 20000 },
    );
  }
  attachmentInfo(actor: Scope, p: string, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(tx, actor, p);
        const { name, size, sha256 } = await authorizedAttachment(
          tx,
          employee,
          grants,
          id,
        );
        return { name, size, sha256 };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  download(actor: Scope, p: string, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(tx, actor, p);
        return downloadAttachment(tx, employee, grants, id);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  removeFile(actor: Scope, p: string, id: string) {
    return this.db.$transaction(async (tx) => {
      const { employee } = await ownedEmployee(tx, actor, p, true);
      const result = await tx.employeeAttachment.deleteMany({
        where: { id, message: { topic: { employeeId: employee.id } } },
      });
      if (!result.count) throw unavailable();
      return { id, removed: true };
    });
  }
  runs(actor: Scope, p: string, query: EmployeeRunIndexDto) {
    return this.db.$transaction(
      async (tx) => {
        const { employee } = await ownedEmployee(tx, actor, p);
        return runIndex(tx, employee.id, query);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  memories(
    actor: Scope,
    p: string,
    q?: string,
    after?: string,
    category?: EmployeeMemoryDto["category"],
  ) {
    return this.db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(tx, actor, p);
        return listMemories(tx, employee, grants, q, after, category);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  remember(actor: Scope, p: string, id: string, dto: EmployeeMemoryDto) {
    return this.db.$transaction(async (tx) => {
      const { employee, grants } = await ownedEmployee(tx, actor, p, true);
      return saveMemory(tx, employee, grants, id, dto);
    });
  }
  forget(actor: Scope, p: string, id: string, revision: number) {
    return this.db.$transaction(async (tx) => {
      const { employee } = await ownedEmployee(tx, actor, p, true);
      return forgetMemory(tx, employee, id, revision);
    });
  }
  search(actor: Scope, p: string, dto: EmployeeSearchDto) {
    return searchProject(this.db, actor, p, dto);
  }
  // The caller holds the workspace lock and has checked the primary review.
  // Resolve only the IDs the owner selected, even if more siblings are waiting.
  private async approveImageBatch(
    tx: Tx,
    e: ProjectEmployee,
    grants: Set<string>,
    primary: EmployeeWork & { run: EmployeeRun },
    batch: NonNullable<EmployeeDecisionDto["imageBatch"]>,
  ) {
    const fences = new Map(
      batch.map(({ id, expectedFence }) => [id.toLowerCase(), expectedFence]),
    );
    if (
      fences.size > 8 ||
      fences.size !== batch.length ||
      fences.get(primary.id) !== primary.fence
    )
      throw new BadRequestException("Invalid image approval selection");
    if (!e.autoReview || e.autonomous || !pendingImageReview(primary))
      throw new ConflictException("Image review is no longer current");
    const members = await tx.employeeWork.findMany({
      where: {
        id: { in: [...fences.keys()] },
        runId: primary.runId,
        imageReviewId: primary.imageReviewId,
      },
    });
    if (
      members.length !== batch.length ||
      members.some(
        (w) =>
          w.fence !== fences.get(w.id) ||
          !pendingImageReview(w) ||
          !matchesImageReview(primary, w),
      )
    )
      throw new ConflictException("Image review is no longer current");
    const resolve = await resolveSources(tx, e, grants, members);
    for (const w of members) {
      const refs = sourceRefs(w.sourceRefs);
      if (resolve(refs).length !== refs.length)
        throw new ConflictException("SOURCE_CHANGED");
    }
    const now = new Date();
    for (const w of members) {
      const assignment = await approveAssignment(
        tx,
        e,
        w,
        grants,
        this.sessionCatalog,
        true,
      );
      await tx.employeeWork.update({
        where: { id: w.id },
        data: {
          ...assignment,
          imageReviewId: null,
          state: "queued",
          decision: "approve",
          reviewerId: e.ownerId,
          reviewedAt: now,
          fence: { increment: 1 },
          dueAt: now,
        },
      });
    }
    await refreshRun(tx, e, primary.run);
    return { id: primary.id, state: "queued" };
  }
  decide(
    actor: Scope,
    p: string,
    id: string,
    dto: EmployeeDecisionDto,
    telegram?: AgentLink,
  ) {
    const decide = async (tx: Tx) => {
      const { employee: e, grants } = await ownedEmployee(tx, actor, p, true);
      if (telegram) await requireAgentLink(tx, e, telegram);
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
      const deletions =
        s.kind === "session" && !s.artifactId && dto.decision === "approve"
          ? sessionTarget(s.target, true).deletePaths
          : undefined;
      // Legacy clients, Telegram buttons and generic approvals do not attest
      // to the protected paths the owner actually saw.
      if (deletions || dto.approvedDeletePaths !== undefined) {
        if (
          !deletions ||
          telegram ||
          dto.imageBatch ||
          JSON.stringify(dto.approvedDeletePaths) !== JSON.stringify(deletions)
        )
          throw new ConflictException(
            "Review the exact project files before approving deletion",
          );
      }
      if (dto.imageBatch !== undefined) {
        if (
          dto.decision !== "approve" ||
          dto.answer !== undefined ||
          dto.option !== undefined
        )
          throw new BadRequestException("An image batch requires approval");
        return this.approveImageBatch(tx, e, grants, s, dto.imageBatch);
      }
      const refs = sourceRefs(s.sourceRefs);
      if (
        refs.length &&
        (await searchSources(tx, e, grants, { q: "" }, refs)).length !==
          refs.length
      )
        throw new ConflictException("SOURCE_CHANGED");
      if (
        (dto.decision === "answer" && s.kind !== "question") ||
        (dto.decision === "approve" && s.kind === "question") ||
        (dto.decision !== "answer" &&
          (dto.answer !== undefined || dto.option !== undefined))
      )
        throw new BadRequestException(
          "Unsupported disposition for this review",
        );
      const answer =
        dto.decision === "answer"
          ? ownerAnswer(s, dto.answer, dto.option)
          : undefined;
      if (s.kind === "plugin" && dto.decision === "approve") {
        const proposal = await pluginProposal(tx, e, s);
        if (s.digest !== proposal.digest || s.result !== proposal.disclosure)
          throw new ConflictException("PLUGIN_CHANGED");
      }
      if (s.kind === "schedule" && dto.decision === "approve") {
        const { rule, first } = s.target as { rule: unknown; first: string };
        const normalized = scheduleRule(rule);
        if (
          !first ||
          s.digest !==
            fingerprint([s.run.revision, scheduleHash(normalized), first])
        )
          throw new ConflictException("Schedule proposal changed");
        await saveSchedule(tx, e, s.id, normalized, first, s.run);
      }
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
        !canDelegateSession(
          grants,
          sessionTarget(s.target, !s.artifactId).jobId,
        )
      )
        throw new ForbiddenException();
      const assignment =
        dto.decision === "approve" && s.kind === "session" && !s.artifactId
          ? await approveAssignment(tx, e, s, grants, this.sessionCatalog)
          : {};
      let exportFile = false;
      let verified: { type: string; id: string; version: string } | undefined;
      if (dto.decision === "approve" && s.kind === "session" && s.artifactId) {
        const native = await sessionEvidence(tx, e, s.artifactId);
        if (
          native?.employeeWorkId !== s.id ||
          !s.digest ||
          s.digest !== sessionReceipt(native)
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const tool = sessionTarget(s.target).plugin;
        if (tool) {
          if (!grants.has("sessions.manage")) throw new ForbiddenException();
          checkedMedia(native.libraryBinding!.checkpoint, s.id, tool);
          exportFile = true;
        }
        verified = { type: "session", id: s.artifactId, version: s.digest };
      }
      const state =
        dto.decision === "deny"
          ? "denied"
          : dto.decision === "answer" ||
              s.kind === "schedule" ||
              s.kind === "design_review" ||
              (s.kind === "session" && s.artifactId && !exportFile)
            ? "done"
            : "queued";
      await tx.employeeWork.update({
        where: { id },
        data: {
          state,
          decision: dto.decision,
          imageReviewId: null,
          ...(s.kind === "schedule" && dto.decision === "approve"
            ? { artifactId: s.id }
            : {}),
          ...assignment,
          ...(verified
            ? { result: exportFile ? "SAVING_SESSION_OUTPUT" : null }
            : {}),
          reviewerId: actor.id,
          reviewedAt: new Date(),
          fence: { increment: 1 },
          ...(answer ? { result: answer } : {}),
          ...(verified
            ? {
                sourceRefs: [...refs.map(sourceReceipt), verified],
              }
            : {}),
          dueAt: new Date(),
        },
      });
      if (answer)
        await notice(tx, e, s.run, "decision:" + id, answer, "decision");
      await refreshRun(tx, e, s.run);
      return { id, state };
    };
    return this.db.$transaction(
      decide,
      dto.imageBatch ? { timeout: 20000 } : undefined,
    );
  }
  answerChild(
    actor: Scope,
    p: string,
    id: string,
    dto: EmployeeInteractionDto,
    telegram?: AgentLink,
  ) {
    return this.db.$transaction(async (tx) => {
      const { employee: e, grants } = await ownedEmployee(tx, actor, p, true);
      if (telegram) await requireAgentLink(tx, e, telegram);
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
      const { target } = await employeeSessionAuthority(
        tx,
        i.workId,
        i.sessionId,
      );
      const question = i.kind === "question";
      if (
        i.state !== "pending" ||
        i.expiresAt <= new Date() ||
        i.version !== dto.expectedVersion ||
        i.work.run.revision !== dto.expectedRevision ||
        i.revision !== dto.expectedRevision ||
        (question
          ? dto.decision !== undefined
          : !["mcp", "command", "file"].includes(i.kind) ||
            !target.model ||
            !dto.decision ||
            dto.answers !== undefined ||
            (dto.decision === "accept" && !interactionSummary(i)))
      )
        throw new ConflictException("Session request is no longer current");
      const changed = await tx.employeeInteraction.updateMany({
        where: {
          id,
          state: "pending",
          version: i.version,
          expiresAt: { gt: new Date() },
        },
        data: {
          ...(question
            ? {
                answers: validateAnswers(questionsOf(i.questions), dto.answers),
              }
            : { questions: [] }),
          disposition: question ? "answer" : dto.decision,
          state: "authorized",
          actorId: actor.id,
          version: { increment: 1 },
        },
      });
      if (!changed.count)
        throw new ConflictException("Session request is no longer current");
      return { id, state: "authorized" };
    });
  }
  control(actor: Scope, p: string, id: string, dto: EmployeeRunControlDto) {
    return this.db.$transaction(async (tx) => {
      const { employee: e } = await ownedEmployee(tx, actor, p, true);
      const run = await tx.employeeRun.findFirst({
        where: { id, topic: { employeeId: e.id } },
        include: { message: { select: { language: true } } },
      });
      if (!run) throw unavailable();
      if (run.revision !== dto.expectedRevision)
        throw new ConflictException("Brief revision changed");
      if (dto.action === "cancel" && run.status === "cancelled")
        return { id, status: run.status };
      if (stoppedRuns.includes(run.status))
        throw new ConflictException("Initiative is closed");
      if (dto.action === "cancel") {
        const status = await cancelPending(tx, id);
        return { id, status };
      }
      if (e.paused) throw new ConflictException("Project agent is paused");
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
              "CONTEXT_BUDGET_EXHAUSTED",
              "MODEL_CONTEXT_TOO_LONG",
              "GOAL_CHANGED",
              "MODEL_NO_PROGRESS",
              "EMPLOYEE_EXECUTOR_UNAVAILABLE",
              "TASK_BOARD_UNAVAILABLE",
              "BROWSER_UNAVAILABLE",
              "BROWSER_PAGE_UNAVAILABLE",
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
      const { requestId, ...rule } = dto;
      return saveSchedule(tx, e, requestId.toLowerCase(), scheduleRule(rule));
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
