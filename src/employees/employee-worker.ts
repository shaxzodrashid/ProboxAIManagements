import { randomUUID } from "node:crypto";
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  turnContext,
  readTurnContext,
  mergeEvidence,
  validateEvidence,
  type TurnContext,
} from "./employee-turn-context";
import { RefreshDocument } from "./employee-document-recovery";
import { commitTurn } from "./employee-turn-commit";
import { readTurnFile } from "./employee-turn-files";
import { readTurnProjectPath } from "./employee-project-sources";
import { dependencyEvidence } from "./employee-context-summary";
import {
  projectChecksEnabled,
  projectBuildsEnabled,
} from "./employee-check-runner";
import { Prisma, ProjectEmployee, type EmployeeWork } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { ModelCatalogService } from "../sessions/model-catalog.service";
import { sessionOptions, validateSelection } from "./employee-session-options";
import { SessionsService } from "../sessions/sessions.service";
import { failedSessionIssue, sessionIssue } from "./employee-session-follow-up";
import { employeeAccess, ownerOf, Tx } from "./employee-access";
import { EmployeeQueue, type Claim } from "./employee-queue";
import { conversationLookup, type TurnRead } from "./employee-turn-contract";
import type { TurnObservation } from "./employee-turn-context";
import { MessageReads, ConversationChanged } from "./employee-message-reads";
import { selectedChannel } from "./employee-channel-contract";
import { explainIssue } from "./employee-issue-report";
import {
  modelCooldown,
  recordRateLimit,
  reviewRetryAt,
} from "./employee-model-cooldown";
import { pendingOwnerReply } from "./employee-pending-reply";
import {
  mergeOutcomes,
  requiredOutcomes,
  savedDraftReceipt,
} from "./employee-outcomes";
import { checkLongRunningWork } from "./employee-progress";
import { turnInput, TurnReads, turnWindow } from "./employee-turn-input";
import { workPreferences } from "./employee-priorities";
import { DELIVERY_TOOLS, type DeliveryChoices } from "./employee-deliveries";
import {
  classifyWithFallback,
  decisionMetrics,
  decisionPolicy,
  reserveAlternative,
  type DecisionJob,
} from "./employee-decision-runtime";
import {
  conflictingFollowup,
  followupContext,
  followupMatch,
  pendingQuestions,
  prepareFollowup,
  prepareTaskComparison,
  proposedTarget,
  taskComparison,
  type Followup,
} from "./employee-turn-decisions";
import { followupMode } from "./employee-turn-policy";
import {
  reviewEvidence,
  askOwner,
  type Assessment,
  type ReviewEvidence,
  type Phase,
} from "./employee-review";
import {
  imagePeers,
  lockedImages,
  reserveImages,
} from "./employee-image-review";
import {
  contextSources,
  missingOutputs,
  planningRows,
  requiredOutputs,
} from "./employee-planning";
import {
  delegatedStep,
  fingerprint,
  Plan,
  recallsLastNight,
} from "./employee-contract";
import {
  createEmployeeDraft,
  priorDraft,
  createEmployeeTask,
  reviewTask,
} from "./employee-effects";
import { EmployeeModel, EmployeeModelError } from "./employee-model";
import { EmployeeModelCatalog, ModelRoute } from "./employee-model-catalog";
import {
  BlockedSessionFollowUp,
  notice,
  reactToMessage,
  refreshRun,
  reportFailure,
  stoppedRuns,
  topicContext,
} from "./employee-runs";
import {
  refsJson,
  searchProject,
  searchSources,
  sourceRefs,
  SourceRef,
} from "./employee-search";
import {
  authorizedAssignment,
  assignmentExecutor,
  canDelegateSession,
  sessionReceipt,
  sessionEvidence,
  sessionTarget,
} from "./employee-session-policy";
import { employeeTools } from "./employee-tools";
import { ProjectPlugins } from "../plugins/project-plugins.service";
import {
  discoverPlugins,
  pluginActor,
  pluginDirectory,
  pluginInstructions,
  pluginProposal,
  privatePluginInput,
  type PluginDiscoveries,
} from "./employee-plugins";
import type { AgentInvocation } from "../plugins/agent-plugins";
import { checkedMedia } from "./employee-output";
import { deliveredImages, replacementFile } from "./employee-revisions";
import {
  approveAssignment,
  isNewImage,
  sessionProposal,
} from "./employee-delegation";
import { LibraryAssets } from "../library/library-assets.service";
import { availableRevision } from "../library/library-policy";
import { designTarget, ownerLinkedDesign } from "./employee-design-review";
import {
  nextRetry,
  progressVersion,
  workProgress,
  type Language,
} from "./employee-chat";
import {
  checkTasks,
  reportEvidence,
  taskCheckTarget,
  watchTitle,
} from "./employee-task-check";
import {
  recallAnswers,
  recallMemories,
  memoryVersion,
} from "./employee-memory";
import {
  attach,
  attachmentContext,
  type FilePart,
  type PreparedFile,
} from "./employee-attachments";
import {
  readTarget,
  inspectAttachment,
  documentFile,
  documentTarget,
} from "./employee-documents";
import { pdfFile, pdfPython } from "./employee-pdf";
import { displayQuestion } from "./employee-questions";
import {
  scheduleRule,
  scheduleHash,
  firstOccurrence,
  scheduleDescription,
} from "./employee-calendar";
import {
  admittedBrowserPage,
  browserConfig,
  browserTarget,
  readBrowserPage,
  type BrowserTarget,
} from "./employee-browser";

const include = {
  run: { include: { topic: { include: { employee: true } }, message: true } },
} as const;
type Item = Prisma.EmployeeWorkGetPayload<{ include: typeof include }>;

class ModelDeferred extends Error {
  constructor(
    readonly until: Date,
    readonly firstCall: boolean,
  ) {
    super("MODEL_RATE_LIMITED");
  }
}

type Job =
  | {
      review: true;
      employeeId: string;
      comparison?: DecisionJob;
      model: ModelRoute;
      request: ReviewEvidence;
      peers: { id: string; fence: number }[];
      refs: SourceRef[];
    }
  | {
      context: Record<string, unknown>;
      parts: FilePart[];
      progress?: { focus: { initiativeId: string } | null; version: string };
      turn?: {
        view: TurnContext;
        messageReads: MessageReads;
        employee: ProjectEmployee;
        followup?: Followup;
        deliveryOnly?: boolean;
        child?: boolean;
      };
      lookup?: {
        employee: ProjectEmployee;
        query: string;
        messageId: string;
        timezone: string;
      };
      recovery: { reason: string | null; attempts: number; step: string };
      model: ModelRoute;
      kind: "plan" | "analysis" | "chat";
      refs: SourceRef[];
      privateInputs: boolean;
    }
  | { session: true }
  | { plugin: AgentInvocation; employee: ProjectEmployee; refs: SourceRef[] }
  | {
      browser: true;
      target: BrowserTarget;
      ownerText: string;
      refs: SourceRef[];
    }
  | {
      search: true;
      employee: ProjectEmployee;
      query: string;
      timezone: string;
      messageId: string;
      refs: SourceRef[];
    }
  | {
      export: true;
      revisionOfFile?: string;
      sessionId: string;
      generation: number;
      file: ReturnType<typeof checkedMedia>;
      employee: ProjectEmployee;
      refs: SourceRef[];
    };
const refused = "CAPABILITY_NOT_DELEGATED";

const safeFailure = (error: unknown) =>
  error instanceof EmployeeModelError
    ? error.code
    : error instanceof ForbiddenException || error instanceof NotFoundException
      ? "AUTHORITY_CHANGED"
      : error instanceof ConflictException && /^[A-Z_]+$/.test(error.message)
        ? error.message
        : "DEPENDENCY_UNAVAILABLE";

@Injectable()
export class EmployeeWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmployeeWorker.name);
  private readonly queue: EmployeeQueue;
  private readonly aborters = new Set<AbortController>();
  private readonly comparisons = new Set<Promise<void>>();
  constructor(
    private readonly db: PrismaService,
    private readonly models: EmployeeModel,
    private readonly sessions: SessionsService,
    private readonly sessionCatalog: ModelCatalogService,
    @Optional() private readonly assets?: LibraryAssets,
    @Optional() private readonly plugins?: ProjectPlugins,
  ) {
    this.queue = new EmployeeQueue(
      db,
      (claim) => this.execute(claim),
      () => this.reviewProgress(),
      () => this.explainIssue(),
    );
  }
  onModuleInit() {
    this.queue.start();
  }
  keepAlive() {
    this.queue.keepAlive();
  }
  async onModuleDestroy() {
    for (const a of this.aborters) a.abort();
    await this.queue.close();
    await Promise.allSettled(this.comparisons);
  }
  tick() {
    return this.queue.tick();
  }
  one() {
    return this.queue.one();
  }
  async explainIssue() {
    const controller = new AbortController();
    this.aborters.add(controller);
    try {
      return await explainIssue(this.db, this.models, controller.signal);
    } finally {
      this.aborters.delete(controller);
    }
  }
  async reviewProgress() {
    const controller = new AbortController();
    this.aborters.add(controller);
    try {
      return await checkLongRunningWork(
        this.db,
        this.models,
        controller.signal,
      );
    } finally {
      this.aborters.delete(controller);
    }
  }
  private async fenced<T>(
    c: Claim,
    op: (
      tx: Tx,
      s: Item,
      e: ProjectEmployee,
      grants: Set<string>,
    ) => Promise<T>,
    observing = false,
  ) {
    return this.db.$transaction(
      async (tx) => {
        await lockWorkspace(tx, c.workspaceId);
        const locked = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "EmployeeWork" WHERE id=${c.id} AND fence=${c.fence} AND state='leased' AND "leaseUntil">clock_timestamp() FOR UPDATE`;
        if (!locked.length) return;
        const s = await tx.employeeWork.findUniqueOrThrow({
          where: { id: c.id },
          include,
        });
        const e = s.run.topic.employee;
        if (
          e.paused ||
          s.run.policyRevision !== e.revision ||
          stoppedRuns.includes(s.run.status)
        )
          return;
        let grants: Set<string>;
        try {
          grants = await employeeAccess(tx, ownerOf(e), e.projectId, true);
        } catch (err) {
          if (!(err instanceof HttpException)) throw err;
          if (observing) return;
          await this.settle(tx, s, e, {
            state: "blocked",
            result: "AUTHORITY_CHANGED",
          });
          return;
        }
        if (!delegatedStep(s.kind, e.capabilities)) {
          if (observing) return;
          await this.settle(tx, s, e, { state: "denied", result: refused });
          return;
        }
        return op(tx, s, e, grants);
      },
      { timeout: 12000 },
    );
  }
  private async settle(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    data: Prisma.EmployeeWorkUpdateInput,
    deferRefresh = false,
  ) {
    const now = new Date();
    const updated = await tx.employeeWork.update({
      where: { id: s.id },
      data: { leaseUntil: null, ...data },
    });
    // Every failed attempt stays in the timeline. Alert once for a long
    // delay or a second short failure, without announcing routine polls.
    if (
      updated.state === "queued" &&
      nextRetry(updated, now) &&
      (updated.attempts > 1 ||
        +updated.dueAt - +now >= 30000 ||
        [
          "MODEL_UNCONFIGURED",
          "EMPLOYEE_EXECUTOR_UNAVAILABLE",
          "DEPENDENCY_UNAVAILABLE",
        ].includes(updated.result ?? ""))
    )
      await reportFailure(tx, e, s.run, updated, true);
    if (deferRefresh) return;
    await refreshRun(tx, e, s.run);
  }
  // Count every attempt, including retries, without serializing sponsors on
  // a per-day budget row or turning an accounting counter into a stop signal.
  private async reserveCall(tx: Tx, s: Item) {
    await tx.employeeRun.update({
      where: { id: s.runId },
      data: { calls: { increment: 1 }, status: "running" },
    });
  }
  private async recordAttempt(
    tx: Tx,
    s: Item,
    model: string,
    contextMessageIds?: string[],
  ) {
    await this.reserveCall(tx, s);
    await tx.employeeWork.update({
      where: { id: s.id },
      data: {
        model,
        attempts: { increment: 1 },
        result: null,
        contextMessageIds,
      },
    });
  }
  private async prepareReview(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
    phase: Phase,
    refs: SourceRef[],
  ): Promise<Job | undefined> {
    const peers = phase === "assignment" ? await imagePeers(tx, s) : [];
    const request = await reviewEvidence(tx, e, s, grants, phase, peers);
    const claims = await reserveImages(tx, s, request);
    const catalog = await EmployeeModelCatalog.load(tx);
    const { planner } = catalog.resolve(e);
    if (
      request.guard ||
      request.coveredExport ||
      !planner ||
      (await modelCooldown(tx, e.id, planner.key))
    ) {
      await this.resolveReview(
        tx,
        s,
        e,
        grants,
        request,
        request.guard ??
          (request.coveredExport
            ? { outcome: "allow", risk: "low", reason: "authorized" }
            : askOwner),
        null,
        refs,
        peers,
      );
      return;
    }
    // Count reviewer calls separately from the work that generated the exact
    // proposal. In particular, do not clear the saved task body on retry.
    await this.reserveCall(tx, s);
    await tx.employeeRunEvent.create({
      data: {
        runId: s.runId,
        workId: s.id,
        event: "review_attempt",
        model: planner.key,
      },
    });
    const comparison = await prepareTaskComparison(
      tx,
      e,
      s,
      catalog,
      planner,
      request,
      refs,
    );
    return {
      review: true,
      employeeId: e.id,
      model: planner,
      request,
      refs,
      peers: claims,
      comparison,
    };
  }
  private async resolveReview(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
    request: ReviewEvidence,
    assessment: Assessment,
    model: string | null,
    refs: SourceRef[],
    peers: EmployeeWork[],
  ) {
    if (await this.deferForOwner(tx, s, e, peers)) return;
    const imageReviewId =
      request.includeImageExport &&
      !request.guard &&
      assessment.outcome === "ask" &&
      assessment.risk !== "high" &&
      ["scope", "uncertain", "unavailable"].includes(assessment.reason)
        ? randomUUID()
        : null;
    for (const w of [s, ...peers]) {
      const digest =
        w.id === s.id ? request.digest : request.peerDigests.get(w.id);
      if (!digest) throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
      await this.applyReview(
        tx,
        { ...w, run: s.run },
        e,
        grants,
        { ...request, digest },
        assessment,
        model,
        refs,
        imageReviewId,
      );
    }
    // Refresh once after every member has its decision, so the owner gets a
    // single notification and never sees a partially reviewed set.
    if (peers.length) await refreshRun(tx, e, s.run);
  }
  private async applyReview(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
    request: ReviewEvidence,
    assessment: Assessment,
    model: string | null,
    refs: SourceRef[],
    imageReviewId: string | null,
  ) {
    const { phase, digest, evidenceHash } = request;
    await tx.employeeActionReview.create({
      data: {
        workId: s.id,
        runId: s.runId,
        revision: s.run.revision,
        policyRevision: e.revision,
        phase,
        digest,
        evidenceHash,
        model,
        ...assessment,
      },
    });
    // A combined review can authorize the future PNG save as well. An
    // inconclusive export review does not hold up a delegated launch.
    // Explicit denials, disclosure concerns and changed evidence still win.
    const launchOnly =
      s.run.modelLed &&
      phase === "assignment" &&
      request.includeImageExport &&
      assessment.outcome === "ask" &&
      assessment.risk !== "high" &&
      ["scope", "uncertain", "unavailable"].includes(assessment.reason);
    if (assessment.outcome !== "allow" && !launchOnly) {
      const deny = assessment.outcome === "deny";
      await this.settle(
        tx,
        s,
        e,
        {
          state: deny ? "denied" : "review",
          imageReviewId,
          imageApprovalHash: null,
          decision: deny ? "auto_denied" : null,
          reviewerId: deny ? e.id : null,
          reviewedAt: deny ? new Date() : null,
          digest,
          result:
            phase === "task"
              ? s.result
              : phase === "checkpoint"
                ? "VERIFY_SESSION_CHECKPOINT"
                : s.instruction,
        },
        request.peerDigests.size > 0,
      );
      return;
    }
    const approval = {
      imageReviewId: null,
      decision: launchOnly ? "delegated" : "auto_review",
      reviewerId: e.id,
      reviewedAt: new Date(),
      digest,
    };
    if (phase === "checkpoint") {
      const media = sessionTarget(s.target).plugin;
      await this.settle(tx, s, e, {
        ...approval,
        state: media ? "queued" : "done",
        dueAt: new Date(),
        result: media ? "SAVING_SESSION_OUTPUT" : null,
        sourceRefs: refsJson([
          ...refs.filter((r) => r.type !== "session" || r.id !== s.artifactId),
          { type: "session", id: s.artifactId!, version: digest },
        ]),
      });
      return;
    }
    if (phase === "task") {
      const taskId = await createEmployeeTask(
        tx,
        e,
        { ...s, ...approval },
        s.result!,
      );
      await this.settle(tx, s, e, {
        ...approval,
        state: "done",
        artifactId: taskId,
        sourceRefs: refsJson([
          ...refs,
          {
            type: "task",
            id: taskId,
            version: fingerprint([s.title, s.result!, 1]),
          },
        ]),
      });
      return;
    }
    const resolved = await approveAssignment(
      tx,
      e,
      { ...s, ...approval },
      grants,
      this.sessionCatalog,
      request.includeImageExport && !launchOnly,
    );
    await this.settle(
      tx,
      s,
      e,
      {
        ...approval,
        ...resolved,
        state: "queued",
        result: null,
        dueAt: new Date(),
      },
      request.peerDigests.size > 0,
    );
  }
  // Preserve the reviewed proposal and release the lease. A later claim
  // revalidates the decision after the quoted input has been interpreted.
  private async deferForOwner(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    peers: EmployeeWork[] = [],
  ) {
    const pending = await pendingOwnerReply(tx, s.run);
    if (!pending) return false;
    await tx.employeeWork.updateMany({
      where: {
        runId: s.runId,
        state: "leased",
        id: { in: [s.id, ...peers.map((w) => w.id)] },
      },
      data: {
        state: "queued",
        heldForReplyId: pending,
        dueAt: new Date(),
        leaseUntil: null,
      },
    });
    await refreshRun(tx, e, s.run);
    return true;
  }
  private async prepare(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
  ): Promise<Job | undefined> {
    if (
      !s.artifactId &&
      ["task", "draft", "document", "session", "plugin"].includes(s.kind) &&
      (await this.deferForOwner(tx, s, e))
    )
      return;
    const deps = s.dependencies.length
      ? await tx.employeeWork.findMany({
          where: { runId: s.runId, key: { in: s.dependencies } },
          orderBy: { key: "asc" },
        })
      : [];
    if (
      deps.some((d) => d.state !== "done") ||
      deps.length !== s.dependencies.length
    )
      throw new ConflictException("DEPENDENCY_CHANGED");
    const refs = dependencyEvidence([
      ...sourceRefs(s.sourceRefs),
      ...deps.flatMap((d) => sourceRefs(d.sourceRefs)),
    ]);
    const sources = refs.length
      ? await searchSources(tx, e, grants, { q: "" }, refs)
      : [];
    if (sources.length !== refs.length)
      throw new ConflictException("SOURCE_CHANGED");
    const child = s.kind === "subagent";
    const modelLed =
      child || s.kind === "route" || (s.run.modelLed && s.kind === "plan");
    const deliveryOnly =
      !s.run.modelLed &&
      s.kind === "chat" &&
      (s.target as { deliveryOnly?: boolean } | null)?.deliveryOnly === true;
    const privatePlugin =
      s.run.modelLed &&
      e.capabilities.includes("plugin") &&
      (await privatePluginInput(tx, s, deps));
    const privateInputs =
      privatePlugin ||
      refs.some(
        (r) =>
          r.type === "attachment" ||
          (s.run.modelLed &&
            [
              "revision",
              "project_path",
              "session_history",
              "session_status",
              "upload_handle",
            ].includes(r.type)),
      );
    if (s.kind === "wait") {
      // PostgreSQL only leases this barrier once its due time and every
      // prerequisite have passed. No model, timer or sleeping process.
      await this.settle(tx, s, e, {
        state: "done",
        result: s.dueAt.toISOString(),
        digest: fingerprint([s.id, s.dueAt]),
        sourceRefs: refsJson(refs),
      });
      return;
    }
    if (s.kind === "plugin") {
      if (!s.run.modelLed || !this.plugins?.worker.enabled)
        throw new ConflictException("PLUGIN_UNAVAILABLE");
      const proposal = await pluginProposal(tx, e, s);
      if (
        !s.decision &&
        (proposal.mode !== "approve" || !e.autonomous || privateInputs)
      ) {
        await this.settle(tx, s, e, {
          state: "review",
          digest: proposal.digest,
          result: proposal.disclosure,
          sourceRefs: refsJson(refs),
        });
        return;
      }
      return { plugin: proposal.call, employee: e, refs };
    }
    if (s.kind === "browser") {
      const target = browserTarget(s.target);
      const ownerText = s.run.message.text + "\n" + e.mandate;
      admittedBrowserPage(target, ownerText);
      return { browser: true, target, ownerText, refs };
    }
    if (s.kind === "design_review") {
      const target = designTarget(s.target);
      const quoted = await tx.employeeMessage.findMany({
        where: {
          topicId: s.run.topicId,
          role: "owner",
          text: { contains: "https://www.figma.com/" },
        },
        orderBy: { sequence: "desc" },
        take: 64,
        select: { text: true },
      });
      if (
        ![e.mandate, ...quoted.map((m) => m.text)].some((text) =>
          ownerLinkedDesign(text, target),
        )
      )
        throw new ConflictException("OWNER_DESIGN_LINK_REQUIRED");
      await this.settle(tx, s, e, {
        state: "review",
        result: s.instruction,
        digest: fingerprint([s.run.revision, target.url, s.instruction]),
      });
      return;
    }
    if (s.kind === "schedule") {
      if (
        s.run.message.role !== "owner" ||
        refs.some((ref) => ref.type === "attachment")
      )
        throw new ConflictException("SCHEDULE_REQUIRES_OWNER");
      const rule = scheduleRule(s.target);
      if (rule.watch && !e.capabilities.includes("search"))
        throw new ConflictException("CAPABILITY_NOT_DELEGATED");
      let first: string;
      try {
        first = firstOccurrence(rule, new Date()).toISOString();
      } catch {
        throw new ConflictException("SCHEDULE_EXPIRED");
      }
      const language = s.run.message.language as Language;
      rule.language = language;
      if (rule.watch) rule.brief = watchTitle(rule.watch, language);
      const result = scheduleDescription(rule, first, language);
      await this.settle(tx, s, e, {
        state: "review",
        result,
        ...(rule.watch ? { title: rule.brief } : {}),
        sourceRefs: refsJson(refs),
        target: { rule, first },
        digest: fingerprint([s.run.revision, scheduleHash(rule), first]),
      });
      return;
    }
    if (s.kind === "question") {
      const prompt = displayQuestion(s);
      await this.settle(tx, s, e, {
        state: "review",
        result: prompt,
        sourceRefs: refsJson(refs),
      });
      await notice(
        tx,
        e,
        s.run,
        "question:" + s.id,
        refs.length ? "" : prompt,
        "employee",
        s.id,
      );
      return;
    }
    if (s.kind === "read_file") {
      const result = await inspectAttachment(tx, e, refs, readTarget(s.target));
      await this.settle(tx, s, e, {
        state: "done",
        result,
        sourceRefs: refsJson(refs),
        digest: fingerprint([s.target, result]),
      });
      return;
    }
    if (s.kind === "task_check") {
      const { filter } = taskCheckTarget(s.target);
      const report = await checkTasks(
        tx,
        e,
        filter,
        s.run.message.language as Language,
        s.run.message.timezone,
        new Date(),
      );
      await this.settle(tx, s, e, {
        state: "done",
        result: report.text,
        digest: report.digest,
        sourceRefs: refsJson([...refs, ...reportEvidence(s.id, report)]),
      });
      return;
    }
    if (s.kind === "search") {
      return {
        search: true,
        employee: e,
        query: s.instruction.slice(0, 180),
        timezone: s.run.message.timezone,
        messageId: s.run.messageId,
        refs,
      };
    }
    if (s.kind === "session") {
      const revisionOfFile = await replacementFile(tx, e, s);
      const target = sessionTarget(s.target, !s.artifactId);
      if (!canDelegateSession(grants, target.jobId))
        throw new ForbiddenException();
      if (s.artifactId) {
        const session = await sessionEvidence(tx, e, s.artifactId);
        if (!session || session.employeeWorkId !== s.id)
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const steer = await tx.employeeInteraction.findFirst({
          where: {
            workId: s.id,
            kind: "steer",
            state: { not: "acknowledged" },
          },
          orderBy: { revision: "asc" },
        });
        if (
          steer &&
          (!["QUEUED", "RUNNING"].includes(session.status) ||
            steer.expiresAt <= new Date() ||
            ["expired", "needs_verification"].includes(steer.state))
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        if (["QUEUED", "RUNNING"].includes(session.status)) {
          await this.settle(tx, s, e, {
            state: "queued",
            dueAt: new Date(),
          });
          return;
        }
        const issue = await failedSessionIssue(tx, session);
        if (issue) throw new ConflictException(issue);
        const digest = sessionReceipt(session);
        if (!digest) throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const plugin = target.plugin;
        if (plugin) {
          const file = checkedMedia(
            session.libraryBinding!.checkpoint,
            s.id,
            plugin,
          );
          if (
            authorizedAssignment(s, e) &&
            s.digest === digest &&
            refs.some(
              (r) =>
                r.type === "session" &&
                r.id === s.artifactId &&
                r.version === s.digest,
            )
          ) {
            if (!grants.has("sessions.manage")) throw new ForbiddenException();
            return {
              export: true,
              revisionOfFile,
              sessionId: s.artifactId,
              generation: session.libraryBinding!.generation,
              file,
              employee: e,
              refs,
            };
          }
        }
        // Recording a verified local exit on an already launched project
        // Session performs no further write to the owner's project.
        const recordExit =
          !target.jobId && s.run.modelLed && authorizedAssignment(s, e);
        if (e.autoReview && !recordExit)
          return this.prepareReview(tx, s, e, grants, "checkpoint", refs);
        if (e.autonomous || recordExit) {
          if (plugin && !grants.has("sessions.manage"))
            throw new ForbiddenException();
          await this.settle(tx, s, e, {
            state: plugin ? "queued" : "done",
            dueAt: new Date(),
            decision: "delegated",
            reviewerId: e.id,
            reviewedAt: new Date(),
            result: plugin ? "SAVING_SESSION_OUTPUT" : null,
            digest,
            sourceRefs: refsJson([
              ...refs,
              { type: "session", id: s.artifactId, version: digest },
            ]),
          });
          return;
        }
        await this.settle(tx, s, e, {
          state: "review",
          decision: null,
          reviewerId: null,
          result: "VERIFY_SESSION_CHECKPOINT",
          digest,
        });
        return;
      }
      const proposal = await sessionProposal(tx, e, s, grants);
      validateSelection(this.sessionCatalog, target);
      const executor = await assignmentExecutor(tx, e, target.plugin, target);
      if (
        !executor ||
        (proposal.tool?.tool === "video" &&
          (!process.env.PROBOXAI_VIDEO_DATABASE_URL ||
            !process.env.PROBOXAI_PLUGIN_IMAGE))
      ) {
        await this.settle(tx, s, e, {
          state: "queued",
          result: "EMPLOYEE_EXECUTOR_UNAVAILABLE",
          dueAt: new Date(Date.now() + 30000),
        });
        return;
      }
      if (!authorizedAssignment(s, e) || s.digest !== proposal.digest) {
        // Session delegation covers launching a bounded native assignment.
        // A selected private upload or unrestricted sandbox needs its own
        // consent. Never reuse an old decision after an assignment changes.
        const automaticLaunch =
          s.run.modelLed &&
          !privatePlugin &&
          !!target.model &&
          target.sandbox !== "danger-full-access" &&
          !target.deletePaths &&
          !target.attachmentIds?.length;
        const ownerText = (e.mandate + "\n" + s.run.message.text).toLowerCase();
        const { taskId, jobId, inputRevisionIds } = proposal.target;
        if (
          e.autoReview &&
          !s.decision &&
          !privateInputs &&
          !target.deletePaths &&
          (!automaticLaunch || isNewImage(s))
        )
          return this.prepareReview(tx, s, e, grants, "assignment", refs);
        if (
          !s.decision &&
          (automaticLaunch ||
            (e.autonomous &&
              target.sandbox !== "danger-full-access" &&
              !target.deletePaths &&
              !target.attachmentIds?.length &&
              !privateInputs &&
              (revisionOfFile ||
                [taskId, jobId, ...inputRevisionIds].every(
                  (id) => !id || id === "new" || ownerText.includes(id),
                ))))
        ) {
          const delegated = {
            decision: "delegated",
            reviewerId: e.id,
            reviewedAt: new Date(),
            digest: proposal.digest,
          };
          const resolved = await approveAssignment(
            tx,
            e,
            { ...s, ...delegated },
            grants,
            this.sessionCatalog,
            false,
            automaticLaunch &&
              (privateInputs ||
                refs.some((r) => ["draft", "memory"].includes(r.type))),
          );
          await tx.employeeWork.update({
            where: { id: s.id },
            data: { ...delegated, ...resolved },
          });
          await this.recordAttempt(tx, s, executor.key);
          return { session: true };
        }
        await this.settle(tx, s, e, {
          state: "review",
          decision: null,
          reviewerId: null,
          digest: proposal.digest,
          sourceRefs: refsJson(refs),
          result: proposal.target.attachmentIds?.length
            ? s.instruction +
              "\n\nRead-only attachments\n" +
              proposal.target.attachmentIds
                .map((id) => {
                  const file = sources.find(
                    (r) => r.type === "attachment" && r.id === id,
                  )!;
                  return file.title + " · " + file.version.slice(0, 12);
                })
                .join("\n")
            : s.instruction,
        });
        return;
      }
      await this.recordAttempt(tx, s, executor.key);
      return { session: true };
    }
    if (
      (s.kind === "task" && !grants.has("tasks.create")) ||
      (s.kind === "draft" && !grants.has("articles.create"))
    )
      throw new ForbiddenException();
    if (s.kind === "task" && s.result && s.digest && !s.decision) {
      if (e.autoReview && !privateInputs)
        return this.prepareReview(tx, s, e, grants, "task", refs);
      if (!e.autonomous || privateInputs) {
        await this.settle(tx, s, e, { state: "review" });
        return;
      }
    }
    if (
      s.kind === "task" &&
      s.result &&
      s.digest &&
      (authorizedAssignment(s, e) || (e.autonomous && !s.decision))
    ) {
      const authorization = !s.decision
        ? { decision: "delegated", reviewerId: e.id, reviewedAt: new Date() }
        : {};
      const id = await createEmployeeTask(
        tx,
        e,
        { ...s, ...authorization },
        s.result,
      );
      await this.settle(tx, s, e, {
        ...authorization,
        state: "done",
        artifactId: id,
        sourceRefs: refsJson([
          ...refs,
          { type: "task", id, version: fingerprint([s.title, s.result, 1]) },
        ]),
      });
      return;
    }
    if (
      s.kind === "document" &&
      documentTarget(s.target).name.endsWith(".pdf") &&
      !pdfPython()
    ) {
      await this.settle(tx, s, e, {
        state: "blocked",
        result: "PDF_UNAVAILABLE",
      });
      return;
    }
    const kind = modelLed
      ? "plan"
      : s.kind === "plan" || s.kind === "chat"
        ? s.kind
        : "analysis";
    const catalog = await EmployeeModelCatalog.load(tx);
    const { planner, worker } = catalog.resolve(e);
    // Only pre-upgrade authoring jobs use the old separate writer.
    const model =
      s.run.modelLed || kind === "plan" || kind === "chat" ? planner : worker;
    if (
      !model ||
      (!s.run.modelLed &&
        kind !== "chat" &&
        !e.plannerModel &&
        (!planner || !worker))
    ) {
      // Keep accepted work durable during installation or key rotation. Don't
      // reserve a call, consume retry attempts, or require a manual replay.
      await this.settle(tx, s, e, {
        state: "queued",
        result: "MODEL_UNCONFIGURED",
        dueAt: new Date(Date.now() + 30000),
      });
      return;
    }
    // Check before reserving an attempt or preparing private inputs. A new
    // owner message or a manual retry cannot bypass an active Retry-After.
    const until = await modelCooldown(tx, e.id, model.key);
    if (until) {
      await this.settle(tx, s, e, {
        state: "queued",
        result: "MODEL_RATE_LIMITED",
        dueAt: until,
      });
      return;
    }
    if (!e.plannerModel && model.providerId !== "gateway") {
      await tx.projectEmployee.update({
        where: { id: e.id },
        data: catalog.defaults(),
      });
    }
    const readOnly =
      child ||
      (modelLed && (s.target as { readOnly?: boolean } | null)?.readOnly);
    const capabilities = e.capabilities.filter((c) =>
      readOnly && !["search", "browser"].includes(c)
        ? false
        : c === "plugin"
          ? modelLed && !!this.plugins?.worker.enabled
          : c === "session"
            ? canDelegateSession(grants)
            : c === "task"
              ? grants.has("tasks.create")
              : c === "browser"
                ? !!browserConfig()
                : c === "draft"
                  ? grants.has("articles.create")
                  : true,
    );
    const tools =
      kind === "plan" &&
      (!modelLed || capabilities.includes("search")) &&
      capabilities.includes("session") &&
      grants.has("projects.files.read") &&
      grants.has("projects.files.write") &&
      grants.has("sessions.manage")
        ? await employeeTools(tx, e.projectId, e.ownerId)
        : [];
    const messageReads = new MessageReads();
    const transcript = child
      ? []
      : await topicContext(tx, s.run, {
          employee: e,
          grants,
          refs,
          // Keep private feedback out of scheduled jobs and delegated writers.
          includeOwnerFeedback: modelLed && s.run.message.role === "owner",
          messageReads,
        });
    const recallQuery = child ? s.instruction : s.run.message.text;
    const memories = await recallMemories(
      tx,
      e,
      recallQuery,
      refs.filter((ref) => ref.type === "memory").map((ref) => ref.id),
      grants,
    );
    const pastDecisions = await recallAnswers(
      tx,
      e,
      recallQuery,
      s.run.message.createdAt,
    );
    for (const previous of pastDecisions)
      if (!refs.some((r) => r.type === "experience" && r.id === previous.id))
        refs.push(previous);
    const { files, parts } = await attachmentContext(
      tx,
      e,
      refs,
      s.run.message.text + " " + s.instruction,
      s.result === "ATTACHMENT_INPUT_REJECTED" ? null : model.providerId,
    );
    for (const m of memories) {
      if (!refs.some((ref) => ref.type === "memory" && ref.id === m.id))
        refs.push({
          type: "memory",
          id: m.id,
          version: memoryVersion(m),
        });
    }
    const focus =
      s.target &&
      typeof s.target === "object" &&
      !Array.isArray(s.target) &&
      typeof s.target.initiativeId === "string"
        ? { initiativeId: s.target.initiativeId }
        : null;
    const view =
      modelLed || deliveryOnly
        ? await turnContext(tx, e, s, grants, messageReads)
        : undefined;
    if (view && deliveryOnly) {
      view.readTools = capabilities.includes("search") ? [DELIVERY_TOOLS] : [];
    }
    const projectPlugins =
      view && capabilities.includes("plugin")
        ? await pluginDirectory(tx, pluginActor(e))
        : undefined;
    if (view && projectPlugins) view.readTools.push(pluginInstructions);
    const attached = modelLed ? await deliveredImages(tx, e, deps) : undefined;
    const progress =
      kind === "chat" && !view
        ? await workProgress(tx, e, focus, undefined, {
            grants,
            refs,
            askedAt: s.run.message.createdAt,
          })
        : undefined;
    await this.recordAttempt(tx, s, model.key, [
      ...new Set([
        ...transcript.map((m) => m.id),
        ...(view?.history.map((m) => m.id) ?? []),
      ]),
    ]);
    const job: Extract<Job, { parts: FilePart[] }> = {
      kind,
      model,
      parts,
      privateInputs,
      ...(progress
        ? { progress: { focus, version: progressVersion(progress) } }
        : {}),
      ...(view
        ? { turn: { view, employee: e, deliveryOnly, child, messageReads } }
        : {}),
      refs,
      ...(kind === "chat" &&
      capabilities.includes("search") &&
      ((s.target as { lookup?: boolean } | null)?.lookup ??
        (!s.run.message.replyToId && transcript.length === 1))
        ? {
            lookup: {
              employee: e,
              query: recallsLastNight(s.run.message.text)
                ? s.run.message.text.slice(0, 180)
                : ((s.target as { query?: string } | null)?.query ??
                  s.run.message.text.slice(0, 180)),
              messageId: s.run.messageId,
              timezone: s.run.message.timezone,
            },
          }
        : {}),
      recovery: { reason: s.result, attempts: s.attempts, step: s.kind },
      context: {
        ...(projectPlugins ? { projectPlugins } : {}),
        ...(kind === "chat" &&
        !view &&
        !files.length &&
        s.run.message.role === "owner" &&
        !s.run.message.reaction &&
        (s.target as { allowReaction?: boolean } | null)?.allowReaction === true
          ? { allowReaction: true }
          : {}),
        ...(files.length ? { attachments: files } : {}),
        ...(kind === "plan" && capabilities.includes("analysis") && pdfPython()
          ? { pdfReports: true }
          : {}),
        ...(kind === "plan" && capabilities.includes("browser")
          ? {
              browserInstructions:
                "Read owner-provided public HTTPS pages only. Use a browser step with target {url,actions:[{kind,text}]}. Omit query strings and fragments by asking for a public link. Up to six actions can expand an exact disclosure label, find visible text, read a table by text or list headings. Use kinds expand, find, table or headings. This browser cannot log in, execute page scripts, submit forms or change sites. Quote the verified URL in your answer.",
              browserHosts: browserConfig()?.hosts,
            }
          : {}),
        ...(kind === "plan" && capabilities.includes("session")
          ? {
              sessionTools: tools.map(({ tool, disabled }) => ({
                tool,
                disabled,
              })),
              ...(await sessionOptions(
                tx,
                e.ownerId,
                this.sessionCatalog,
                capabilities.includes("task"),
                modelLed,
                grants.has("projects.files.delete"),
                grants.has("projects.files.read") && projectChecksEnabled(),
                grants.has("projects.files.read") && projectBuildsEnabled(),
              )),
            }
          : {}),
        ...(kind === "plan" && capabilities.includes("design_review")
          ? {
              designReviewInstructions:
                "For design_review use target {url} with the owner's exact versioned Figma frame link. The owner reviews it and the broker records the decision; do not claim Figma was changed.",
            }
          : {}),
        ...(kind === "plan"
          ? {
              requiredOutputs: requiredOutputs(s),
              ...(s.result === "REPEATED_PLAN"
                ? {
                    correction:
                      "The last proposal repeated work or continued searching without new evidence. Use the owner's answers and pinned files now. Choose a concrete next operation, or ask one precise question about the missing prerequisite. Do not repeat the searches or ask for a file already attached.",
                  }
                : {}),
              ...(s.result === "DELIVERABLE_NOT_PLANNED"
                ? {
                    correction:
                      "Your previous response did not provide the required deliverables. Use the correct operation for every requested output or ask a concrete prerequisite question.",
                  }
                : {}),
            }
          : {}),
        employeeName: e.name,
        workPreferences: workPreferences(e.priorities),
        ...(s.kind === "draft" ? { draftTitle: s.title } : {}),
        ...(s.kind === "draft" && s.replacesWorkId
          ? { previousDraft: await priorDraft(tx, e, s) }
          : {}),
        mandate: e.mandate,
        autonomous: e.autonomous,
        autoReview: e.autoReview,
        capabilities:
          kind === "chat"
            ? []
            : [
                ...capabilities,
                ...(modelLed && !readOnly && s.run.message.role === "owner"
                  ? ["wait"]
                  : []),
                ...(!view?.readOnly &&
                s.run.message.role === "owner" &&
                !files.length
                  ? ["schedule"]
                  : []),
                ...(capabilities.includes("analysis")
                  ? ["document", "subagent"]
                  : []),
                ...(capabilities.includes("search") ? ["task_check"] : []),
                ...(files.length ? ["read_file"] : []),
              ],
        ...(s.kind === "document"
          ? { outputFile: documentTarget(s.target) }
          : {}),
        ...(progress ? { currentWork: progress } : {}),
        memories,
        ...(pastDecisions.length ? { pastDecisions } : {}),
        now: new Date().toISOString(),
        timezone: s.run.message.timezone,
        language: s.run.message.language,
        origin: s.run.message.role,
        revision: s.run.revision,
        message: s.run.message.text,
        topic: transcript,
        instruction: s.instruction,
        step: child
          ? "subagent"
          : deliveryOnly
            ? "resend"
            : modelLed
              ? "turn"
              : s.kind,
        ...(view ?? {}),
        dependencies: deps.map((d) => ({
          key: d.key,
          title: d.title,
          kind: d.kind,
          ...(d.kind === "question" ? { question: d.instruction } : {}),
          ...(d.kind === "search"
            ? { query: d.instruction.slice(0, 180) }
            : {}),
          result: d.result?.slice(0, d.kind === "browser" ? 8000 : 6000),
          state: d.state,
          partial:
            !!d.result &&
            d.result.length > (d.kind === "browser" ? 8000 : 6000),
          decision: d.decision,
          artifactId: d.artifactId,
          ...(modelLed
            ? {
                digest: d.digest,
                observedAt: d.updatedAt,
                sourceIds: sourceRefs(d.sourceRefs).map((r) => r.id),
                ...(d.kind === "draft"
                  ? { savedDraft: savedDraftReceipt(d) }
                  : {}),
                ...(d.kind === "session" && sessionTarget(d.target).plugin
                  ? {
                      outputRevisionId: d.result,
                      outputAttached: attached?.get(d.id) === d.result,
                    }
                  : {}),
              }
            : {}),
        })),
        sources: contextSources(
          s,
          sources.filter(
            (x) => x.type !== "memory" || !memories.some((m) => m.id === x.id),
          ),
        ).map((x) => ({
          type: x.type,
          at: x.at,
          id: x.id,
          version: x.version,
          title: x.title,
          excerpt: x.excerpt,
          href: x.href,
        })),
      },
    };
    // Keep the complete candidate set and the planner's own first call.
    if (job.turn?.view.allowChanges && decisionPolicy(e, model.providerId)) {
      const followup = await prepareFollowup(
        tx,
        e,
        s,
        job.turn.view,
        catalog,
        model,
      );
      if (followup) {
        job.turn.followup = followup;
        if (followup.decision?.variant === "live") {
          await this.reserveCall(tx, s);
        }
      }
    }
    return job;
  }
  private async exportMedia(claim: Claim, job: Extract<Job, { export: true }>) {
    const {
      employee: e,
      sessionId,
      file,
      generation,
      refs,
      revisionOfFile,
    } = job;
    if (!this.assets) throw new ConflictException("SESSION_NEEDS_VERIFICATION");
    const selected = await this.assets.select(
      e.ownerId,
      e.projectId,
      sessionId,
      {
        requestId: claim.id,
        relativePath: file.name,
        generation,
      },
      revisionOfFile,
    );
    if (selected.sha256 !== file.sha256 || selected.size !== file.size)
      throw new ConflictException("SESSION_NEEDS_VERIFICATION");
    let published = false;
    const deliver = async (
      tx: Tx,
      s: Item,
      current: ProjectEmployee,
      entry: { id: string; updatedAt: Date },
    ) => {
      const revision = s.run.modelLed
        ? await tx.libraryRevision.findUniqueOrThrow({
            where: {
              id: selected.id,
              projectId: current.projectId,
              entryId: entry.id,
              sessionId,
              sha256: file.sha256,
            },
          })
        : null;
      await this.settle(tx, s, current, {
        state: "done",
        result: revision?.id ?? file.name,
        sourceRefs: refsJson([
          ...refs.filter((r) => r.type !== "file" || r.id !== entry.id),
          ...(revision
            ? [{ type: "revision", id: revision.id, version: revision.sha256 }]
            : []),
          {
            type: "file",
            id: entry.id,
            version: entry.updatedAt.toISOString(),
          },
        ]),
      });
      // Commit each verified PNG with its own chat message. A later model
      // failure or an unfinished sibling must not strand a saved export.
      if (!s.run.modelLed || sessionTarget(s.target).plugin === "image-editor")
        await notice(tx, current, s.run, "file:" + s.id, "", "employee", s.id);
    };
    const saved = await this.assets.save(
      e.ownerId,
      e.projectId,
      selected.id,
      async (tx, intent) => {
        // Library scope holds the workspace share lock until commit. Check the
        // exact lease again after object storage I/O, before publishing a revision.
        await tx.$queryRaw`SELECT id FROM "EmployeeWork" WHERE id=${claim.id} FOR UPDATE`;
        const current = await tx.employeeWork.findFirst({
          where: {
            id: claim.id,
            fence: claim.fence,
            state: "leased",
            leaseUntil: { gt: new Date() },
            artifactId: sessionId,
            run: {
              status: { notIn: stoppedRuns },
              topic: {
                employee: {
                  id: e.id,
                  ownerId: e.ownerId,
                  projectId: e.projectId,
                  workspaceId: e.workspaceId,
                  paused: false,
                },
              },
            },
          },
          include,
        });
        // A name/photo edit advances the settings revision, but it does not
        // replace the lease. A policy change always increments the work fence.
        const live = current?.run.topic.employee;
        if (
          !current ||
          !live ||
          current.run.policyRevision !== live.revision ||
          !live.capabilities.includes("session") ||
          !authorizedAssignment(current, live) ||
          intent.sessionId !== sessionId ||
          intent.requestId !== claim.id ||
          (intent.fileId ?? undefined) !== revisionOfFile ||
          (revisionOfFile &&
            (intent.fileId !== revisionOfFile ||
              (await replacementFile(tx, live, current)) !== revisionOfFile)) ||
          intent.sha256 !== file.sha256
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
        if (!grants.has("sessions.manage") || !grants.has("sessions.read"))
          throw new ForbiddenException();
        if (
          (await searchSources(tx, e, grants, { q: "" }, refs)).length !==
          refs.length
        )
          throw new ConflictException("SOURCE_CHANGED");
        return async (entry) => {
          if (revisionOfFile && entry.id !== revisionOfFile)
            throw new ConflictException("SESSION_NEEDS_VERIFICATION");
          await deliver(tx, current, live, entry);
          published = true;
        };
      },
    );
    if (published) return;
    // Reconcile a receipt already saved by an earlier worker version.
    if (!saved.revisionId)
      throw new ConflictException("SESSION_NEEDS_VERIFICATION");
    const revisionId = saved.revisionId;
    await this.fenced(claim, async (tx, s, current) => {
      const revision = await availableRevision(tx, e.projectId, revisionId);
      if (
        revision.sessionId !== sessionId ||
        revision.sha256 !== file.sha256 ||
        (revisionOfFile && revision.entryId !== revisionOfFile)
      )
        throw new ConflictException("SESSION_NEEDS_VERIFICATION");
      const entry = await tx.libraryEntry.findUniqueOrThrow({
        where: { id: revision.entryId },
      });
      await deliver(tx, s, current, entry);
    });
  }

  // Every alternate provider requires a fresh lease, live access, the same
  // evidence and its own reservation. Never reroute the planner or executor.
  private async classify(
    claim: Claim,
    job: DecisionJob,
    signal: AbortSignal,
    refs: SourceRef[],
    followup?: { view: TurnContext; questions: Followup["questions"] },
  ) {
    const result = await classifyWithFallback(
      this.models,
      job,
      signal,
      async (provider, deadline) =>
        !!(await this.fenced(
          claim,
          async (tx, s, e, g) => {
            const catalog = await EmployeeModelCatalog.load(tx);
            const { planner } = catalog.resolve(e);
            const policy = planner && decisionPolicy(e, planner.providerId);
            if (
              !policy?.fallback ||
              policy.preferred !== job.preferred ||
              !catalog.decisionProviders().includes(provider) ||
              (refs.length &&
                (await searchSources(tx, e, g, { q: "" }, refs)).length !==
                  refs.length)
            )
              return false;
            if (job.key.phase === "task") {
              if (!e.autoReview || !e.decisionReview || e.autonomous)
                return false;
              const request = await reviewEvidence(tx, e, s, g, "task");
              if (
                request.guard ||
                request.evidenceHash !== job.key.evidenceHash
              )
                return false;
            }
            if (followup) {
              const current = await pendingQuestions(tx, e, s, followup.view);
              if (
                !current ||
                JSON.stringify(current) !== JSON.stringify(followup.questions)
              )
                return false;
            }
            if (
              signal.aborted ||
              Date.now() >= deadline ||
              !(await reserveAlternative(tx, job, e.id))
            )
              return false;
            if (job.variant === "live") {
              await this.reserveCall(tx, s);
            }
            return true;
          },
          job.variant === "shadow",
        )),
    );
    const answers = result.result?.answers;
    const label = !answers
      ? "unavailable"
      : job.key.phase === "task"
        ? taskComparison(answers)
        : job.key.phase === "followup"
          ? (followupMatch(answers) ?? "abstain")
          : "routed";
    await this.db.employeeDecisionObservation
      .updateMany({
        where: job.key,
        data: { metrics: decisionMetrics(job, result, label) },
      })
      .catch(() =>
        this.logger.warn("Employee Decisions measurement unavailable"),
      );
    return result;
  }
  private compare(
    claim: Claim,
    job: DecisionJob,
    signal: AbortSignal,
    refs: SourceRef[],
    followup?: { view: TurnContext; questions: Followup["questions"] },
  ) {
    const ac = new AbortController();
    this.aborters.add(ac);
    const comparison = this.classify(
      claim,
      job,
      AbortSignal.any([signal, ac.signal]),
      refs,
      followup,
    )
      .then(() => undefined)
      .catch(() => {
        if (!signal.aborted && !ac.signal.aborted)
          this.logger.warn("Employee Decisions comparison unavailable");
      })
      .finally(() => {
        this.aborters.delete(ac);
        this.comparisons.delete(comparison);
      });
    this.comparisons.add(comparison);
  }

  // Evidence can be revoked during context assembly, file preparation,
  // another provider call or a retry. Never keep the lock during inference.
  private async beforeModelSend(
    claim: Claim,
    refs: SourceRef[],
    model: string,
    firstCall: boolean,
    messageReads?: MessageReads,
  ) {
    const current = await this.fenced(
      claim,
      async (tx, _s, e, g) => {
        await validateEvidence(tx, e, g, refs);
        await messageReads?.verify(tx, e.id);
        // Another turn can hit a provider limit while this one is reading
        // files, acknowledging the owner or preparing the next request.
        const until = await modelCooldown(tx, e.id, model);
        if (until) throw new ModelDeferred(until, firstCall);
        return true;
      },
      true,
    );
    if (!current) throw new ConflictException("SOURCE_CHANGED");
  }

  private async runTurn(
    claim: Claim,
    job: Extract<Job, { parts: FilePart[] }>,
    turn: NonNullable<Extract<Job, { parts: FilePart[] }>["turn"]>,
    signal: AbortSignal,
  ) {
    const { refs, model, parts } = job;
    const prepared = new Map<string, PreparedFile>();
    const deliveries: DeliveryChoices = new Map();
    const discoveries: PluginDiscoveries = new Map();
    const reads = new TurnReads();
    const inspected = new Map<
      string,
      { read: TurnRead; runId: string; version: string }
    >();
    const observed = new Map(turn.view.goals.map((goal) => [goal.runId, goal]));
    const refreshSummaries = () => {
      // Keep the compact navigation list consistent with fresh inspections.
      // Do not expand its bounded step list with every page read.
      job.context.goals = turn.view.goals.map((prior) => {
        const current = observed.get(prior.runId);
        if (!current || prior === current) return prior;
        return { ...current, steps: current.steps.slice(0, 12) };
      });
    };
    const recordRead = (value: TurnRead, read: TurnObservation) => {
      if (read.checkpoint) {
        inspected.set(read.checkpoint.runId + ":" + String(value.offset ?? 0), {
          read: value,
          ...read.checkpoint,
        });
        refreshSummaries();
      }
      if (!reads.append(value, read.result))
        throw new ConflictException("MODEL_NO_PROGRESS");
    };
    const preload = turn.view.statusRunId ?? turn.view.refreshDocument?.runId;
    if (preload && !turn.deliveryOnly) {
      if (turn.view.refreshDocument)
        job.context.correction =
          "The quoted document progressed during your previous response. No change was applied. Check the fresh inspection and revise that same document step only. If it no longer matches, explain what is needed in a new reply.";
      const input = { tool: "goal.inspect", runId: preload };
      const ready = await this.fenced(claim, async (tx, s, e, g) => {
        const read = await readTurnContext(
          tx,
          e,
          g,
          s,
          input,
          deliveries,
          observed,
        );
        mergeEvidence(refs, read.refs);
        await validateEvidence(tx, e, g, refs);
        recordRead(input, read);
        return true;
      });
      if (!ready) return;
    }
    let windowSize = turnWindow;
    const followup = turn.followup;
    const decision = followup?.decision;
    if (followup && decision) {
      const snapshot = { view: turn.view, questions: followup.questions };
      if (decision.variant === "shadow")
        this.compare(claim, decision, signal, [...refs], snapshot);
      else {
        const { result } = await this.classify(
          claim,
          decision,
          signal,
          refs,
          snapshot,
        );
        const ready = await this.fenced(claim, async (tx, s, e, g) => {
          await validateEvidence(tx, e, g, refs);
          if (
            followupMode() !== "advice" ||
            JSON.stringify(await pendingQuestions(tx, e, s, turn.view)) !==
              JSON.stringify(followup.questions)
          )
            throw new ConflictException("GOAL_CHANGED");
          if (result) {
            followup.match = followupMatch(result.answers);
            await tx.employeeWork.update({
              where: { id: s.id },
              data: {
                inputTokens:
                  result.inputTokens === null
                    ? s.inputTokens
                    : (s.inputTokens ?? 0) + result.inputTokens,
                outputTokens:
                  result.outputTokens === null
                    ? s.outputTokens
                    : (s.outputTokens ?? 0) + result.outputTokens,
              },
            });
          }
          return true;
        });
        if (!ready) return;
      }
    }
    if (followup && followup.mode !== "shadow")
      Object.assign(job.context, followupContext(followup));
    let clarifying = false;
    let reminded = false;
    let firstCall = true;
    // Reads are side-effect free. Only the final fenced transaction can
    // write a reply, mutate memory or release a dependency graph.
    for (;;) {
      signal.throwIfAborted();
      const input = turnInput(job.context, reads.recent, windowSize);
      const initial = firstCall;
      firstCall = false;
      let output;
      try {
        output = await this.models.respondToTurn(
          model,
          input,
          signal,
          parts,
          () =>
            this.beforeModelSend(
              claim,
              refs,
              model.key,
              initial,
              turn.messageReads,
            ),
          initial &&
            job.recovery.attempts === 0 &&
            !turn.child &&
            turn.view.event.kind === "owner" &&
            !turn.view.acknowledged &&
            !turn.view.acceptance,
        );
      } catch (error) {
        if (
          !(error instanceof EmployeeModelError) ||
          error.code !== "MODEL_CONTEXT_TOO_LONG"
        )
          throw error;
        // Only retry a rejected context when compaction actually shrinks it.
        const size = JSON.stringify(input).length;
        windowSize = Math.floor(size / 2);
        if (
          JSON.stringify(turnInput(job.context, reads.recent, windowSize))
            .length >= size
        )
          throw error;
        const active = await this.fenced(claim, async (tx, s, e, g) => {
          await validateEvidence(tx, e, g, refs);
          await this.reserveCall(tx, s);
          return true;
        });
        if (!active) return;
        continue;
      }
      const value = output.value;
      const ready = await this.fenced(claim, async (tx, s, e, g) => {
        await turn.messageReads.verify(tx, e.id);
        // A queued legacy job can enter the same read loop solely to
        // retrieve a prior delivery. Never allow actions during a delivery lookup.
        if (
          turn.deliveryOnly &&
          ("tool" in value
            ? !["delivery.search", "delivery.read"].includes(value.tool)
            : !("answer" in value) ||
              Object.keys(value).some((k) => !["answer", "resend"].includes(k)))
        )
          throw new EmployeeModelError("MODEL_PLAN_INVALID", true);
        if (
          clarifying &&
          (!("answer" in value) || Object.keys(value).length !== 1)
        )
          throw new ConflictException("GOAL_CHANGED");
        if ("tool" in value) await validateEvidence(tx, e, g, refs);
        await tx.employeeWork.update({
          where: { id: s.id },
          data: {
            inputTokens:
              output.inputTokens === null
                ? s.inputTokens
                : (s.inputTokens ?? 0) + output.inputTokens,
            outputTokens:
              output.outputTokens === null
                ? s.outputTokens
                : (s.outputTokens ?? 0) + output.outputTokens,
          },
        });
        // A standalone emoji cannot discharge a promise already made or
        // abandon work held back by the acknowledgement check.
        const missingReply =
          (turn.view.acknowledged || reminded) &&
          "reaction" in value &&
          !("steps" in value);
        if (
          output.needsAcknowledgement ||
          missingReply ||
          output.methodCorrection
        ) {
          if (reminded) throw new EmployeeModelError("MODEL_PLAN_INVALID");
          await this.reserveCall(tx, s);
          job.context.correction =
            output.methodCorrection ??
            (missingReply
              ? "You already acknowledged this work. A reaction alone cannot complete it. Continue the assignment, answer with verified findings, ask for clarification or explain the blocker."
              : 'No work has been dispatched for this proposal. First return {"acknowledge":"brief, specific acceptance in the owner’s language"} for substantive work. For an allowed exception supply quiet with the tool or plan as instructed. You may also answer directly.');
          reminded = true;
          return "refresh";
        }
        if (!("tool" in value) && "acknowledge" in value) {
          if (
            turn.child ||
            turn.deliveryOnly ||
            !turn.view.canAcknowledge ||
            !reads.trace.every(conversationLookup) ||
            job.context.canAcknowledge !== true
          )
            throw new EmployeeModelError("MODEL_PLAN_INVALID");
          await validateEvidence(tx, e, g, refs);
          const channel =
            selectedChannel(value.channel, turn.view.delivery) ??
            s.run.deliveryChannel;
          if (channel !== s.run.deliveryChannel)
            await tx.employeeRun.update({
              where: { id: s.runId },
              data: { deliveryChannel: channel },
            });
          await notice(
            tx,
            e,
            s.run,
            "ack",
            value.acknowledge,
            "employee",
            undefined,
            channel,
          );
          if (value.outcomes?.length) {
            const required = mergeOutcomes(
              requiredOutcomes(s.target),
              value.outcomes,
            );
            await tx.employeeWork.update({
              where: { id: s.id },
              data: {
                target: {
                  ...((s.target as Prisma.JsonObject | null) ?? {}),
                  requiredOutcomes: required,
                },
              },
            });
            job.context.requiredOutcomes = turn.view.requiredOutcomes =
              required;
          }
          await this.reserveCall(tx, s);
          job.context.canAcknowledge = turn.view.canAcknowledge = false;
          job.context.acknowledged = turn.view.acknowledged = true;
          if (reminded) {
            delete job.context.correction;
            reminded = false;
          }
          if (turn.view.delivery) turn.view.delivery.preferred = channel;
          return "refresh";
        }
        if (!("tool" in value)) {
          if (turn.child) {
            if (!("answer" in value) || Object.keys(value).length !== 1)
              throw new EmployeeModelError("MODEL_PLAN_INVALID", true);
            await validateEvidence(tx, e, g, refs);
            await this.settle(tx, s, e, {
              state: "done",
              result: value.answer,
              sourceRefs: refsJson(refs),
              digest: fingerprint([s.key, value.answer, refsJson(refs)]),
            });
            // Coalesce closely spaced results. A new finding can matter well
            // before the next hourly review. The ordinary dependency join
            // remains immediate, and a time barrier alone cannot trigger it.
            if (!refs.length && decisionPolicy(e, model.providerId)) {
              await tx.$executeRaw`UPDATE "EmployeeRun"
                SET "progressDueAt"=LEAST("progressDueAt",statement_timestamp()+interval '15 seconds')
                WHERE id=${s.runId} AND status IN ('queued','running')
                  AND EXISTS (SELECT 1 FROM "EmployeeWork" w WHERE w."runId"=${s.runId} AND
                    ((w.kind='subagent' AND w.state IN ('queued','leased'))
                     OR (w.kind='session' AND w.state='queued' AND w."artifactId" IS NOT NULL)))`;
            }
            return false;
          }
          if (
            followup &&
            followup.mode !== "shadow" &&
            !clarifying &&
            (followup.match || proposedTarget(followup.questions, value))
          ) {
            const current = await pendingQuestions(tx, e, s, turn.view);
            if (
              !current ||
              JSON.stringify(current) !== JSON.stringify(followup.questions)
            )
              throw new ConflictException("GOAL_CHANGED");
            if (conflictingFollowup(followup, value)) {
              await this.reserveCall(tx, s);
              job.context.allowChanges = false;
              job.context.allowNotes = false;
              job.context.readOnly = true;
              job.context.allowReaction = false;
              job.context.readTools = [];
              job.context.correction =
                'The answer target is disputed. Return only {"answer":"..."} asking which open question the owner meant. Identify the alternatives concisely. No action was taken.';
              delete job.context.suggestedAnswerTarget;
              clarifying = true;
              return "clarify";
            }
          }
          const report =
            "answer" in value &&
            !value.goal &&
            !value.memory &&
            inspected.size > 0;
          // A Session can be linked while the model is choosing how to
          // revise an unstarted step. Re-observe that same step before
          // acting instead of applying a pre-launch decision to live work.
          const edit = "answer" in value ? value.goal : undefined;
          const launching =
            edit?.action === "revise" &&
            edit.stepKey &&
            !edit.sessionChange &&
            observed
              .get(edit.runId)
              ?.steps.some(
                (w) => w.key === edit.stepKey && w.session?.created === false,
              )
              ? edit
              : undefined;
          if ((report || launching) && !clarifying) {
            let changed = false;
            const pages = launching
              ? [
                  {
                    read: { tool: "goal.inspect", runId: launching.runId },
                    version: "",
                  },
                ]
              : inspected.values();
            for (const prior of pages) {
              // Keep the original fences unless this exact step became live.
              const snapshot = launching ? new Map(observed) : observed;
              const fresh = await readTurnContext(
                tx,
                e,
                g,
                s,
                prior.read,
                deliveries,
                snapshot,
              );
              if (!fresh.checkpoint)
                throw new ConflictException("GOAL_CHANGED");
              if (launching) {
                const goal = snapshot.get(launching.runId);
                const step = goal?.steps.find(
                  (w) => w.key === launching.stepKey,
                );
                if (
                  goal?.revision !== launching.revision ||
                  !["queued", "running", "waiting"].includes(goal.status) ||
                  !step?.session?.created ||
                  !["queued", "leased"].includes(step.state)
                )
                  continue;
                observed.set(goal.runId, goal);
                inspected.set(goal.runId + ":0", {
                  read: prior.read,
                  ...fresh.checkpoint,
                });
              }
              if (fresh.checkpoint.version === prior.version) continue;
              prior.version = fresh.checkpoint.version;
              mergeEvidence(refs, fresh.refs);
              if (!reads.append(prior.read, fresh.result))
                throw new ConflictException("MODEL_NO_PROGRESS");
              changed = true;
            }
            if (changed) {
              await validateEvidence(tx, e, g, refs);
              refreshSummaries();
              job.context.correction = launching
                ? "The selected Session was linked while you were replying. Send any correction to that same step without starting a new job."
                : "The assignment changed while you were writing. Use the latest inspection. Report any relevant files already posted in filesInChat separately from remaining work.";
              await this.reserveCall(tx, s);
              return "refresh";
            }
          }
          await commitTurn(
            tx,
            e,
            s,
            g,
            this.sessionCatalog,
            { ...turn.view, goals: [...observed.values()] },
            refs,
            prepared,
            value,
            reads.trace,
            deliveries,
            discoveries,
          );
          if (report && !clarifying) {
            // Prevent an unsolicited echo, including a review in flight.
            // Do not alter the underlying work, leases, revision or updatedAt.
            const ids = [
              ...new Set([...inspected.values()].map((x) => x.runId)),
            ];
            await tx.$executeRaw`UPDATE "EmployeeRun"
              SET "progressDueAt"=GREATEST("progressDueAt",clock_timestamp()+interval '60 minutes')
              WHERE id=ANY(${ids}::text[]) AND lane='work' AND status IN ('queued','running')`;
          }
          if (decision && followup)
            await tx.employeeDecisionObservation.updateMany({
              where: decision.key,
              data: {
                outcome: clarifying
                  ? "clarified"
                  : (proposedTarget(followup.questions, value) ?? "other"),
              },
            });
          return false;
        }
        return true;
      });
      if (ready === "clarify" || ready === "refresh") continue;
      if (!ready || !("tool" in value)) return;
      // A quiet lookup applies to this one read. It must not authorize
      // unrelated work on the next model call or suppress its acceptance.
      let observation: TurnObservation | undefined;
      if (value.tool === "plugin.tools") {
        let result: unknown = { unavailable: true };
        if (
          !turn.child &&
          !turn.deliveryOnly &&
          !turn.view.readOnly &&
          this.plugins?.worker.enabled &&
          turn.employee.capabilities.includes("plugin")
        ) {
          try {
            result = await discoverPlugins(
              this.plugins,
              turn.employee,
              value,
              discoveries,
              signal,
            );
          } catch {
            signal.throwIfAborted();
            // Never forward native diagnostics, provider URLs or secrets.
          }
        }
        observation = { refs: [], result };
      }
      if (value.tool === "file.lookup")
        observation = await readTurnProjectPath(this.db, turn.employee, {
          path: value.path,
          offset: value.offset,
          metadataOnly: value.metadataOnly,
        });
      if (value.tool === "file.inspect") {
        try {
          const inspected = await readTurnFile(
            this.db,
            turn.employee,
            this.assets?.storage,
            {
              revisionId: value.revisionId as string,
              q: value.q as string | undefined,
              offset: value.offset as number | undefined,
            },
          );
          const { prepared: file } = inspected;
          const id = file.libraryRevisionId!;
          let visual = false;
          if (
            !prepared.has(id) &&
            file.preview &&
            job.recovery.reason !== "ATTACHMENT_INPUT_REJECTED" &&
            parts.reduce((sum, p) => sum + p.data.length, 0) +
              (file.preview.byteLength * 4) / 3 <
              18 * 1024 * 1024
          ) {
            parts.push({
              name: file.name,
              mime: "image/jpeg",
              data: Buffer.from(file.preview).toString("base64"),
            });
            visual = true;
          }
          prepared.set(id, file);
          observation = {
            refs: inspected.refs,
            result: { ...inspected.result, visual },
          };
        } catch (err) {
          if (!(err instanceof HttpException)) throw err;
          observation = { refs: [], result: { unavailable: true } };
        }
      }
      const next = await this.fenced(claim, async (tx, s, e, g) => {
        const read =
          observation ??
          (await readTurnContext(
            tx,
            e,
            g,
            s,
            value,
            deliveries,
            observed,
            turn.messageReads,
          ));
        mergeEvidence(refs, read.refs);
        await validateEvidence(tx, e, g, refs);
        recordRead(value, read);
        await this.reserveCall(tx, s);
        return true;
      });
      if (!next) return;
    }
  }
  private async executePlugin(
    claim: Claim,
    job: Extract<Job, { plugin: AgentInvocation }>,
    signal: AbortSignal,
  ) {
    const result = await this.plugins!.agentCall(
      pluginActor(job.employee),
      job.plugin,
      async () => {
        // Discovery and process startup can take seconds. Recheck the lease,
        // account, grants and review immediately before the external effect.
        // Commit the dispatch marker first. An expired lease or ambiguous RPC
        // must never replay a potentially non-idempotent call.
        const reserved = await this.fenced(claim, async (tx, s, e, grants) => {
          if (await this.deferForOwner(tx, s, e)) return false;
          await validateEvidence(tx, e, grants, job.refs);
          const proposal = await pluginProposal(tx, e, s);
          if (
            JSON.stringify(proposal.call) !== JSON.stringify(job.plugin) ||
            (!s.decision && (proposal.mode !== "approve" || !e.autonomous))
          )
            throw new ConflictException("PLUGIN_CHANGED");
          await tx.employeeWork.update({
            where: { id: s.id },
            data: {
              artifactId: s.id,
              attempts: { increment: 1 },
              sourceRefs: refsJson(job.refs),
              digest: proposal.digest,
              ...(!s.decision
                ? {
                    decision: "delegated",
                    reviewerId: e.id,
                    reviewedAt: new Date(),
                  }
                : {}),
            },
          });
          return true;
        });
        if (!reserved) throw new ConflictException("AUTHORITY_CHANGED");
      },
      signal,
    );
    await this.fenced(claim, async (tx, s, e, grants) => {
      await validateEvidence(tx, e, grants, job.refs);
      if (s.artifactId !== s.id)
        throw new ConflictException("PLUGIN_NEEDS_VERIFICATION");
      await this.settle(tx, s, e, {
        state: "done",
        result,
        digest: fingerprint([s.digest, result]),
      });
    });
  }
  private async execute(claim: Claim) {
    let binaryRequest = false;
    let submittingSession = false;
    let savingFile = false;
    const ac = new AbortController();
    this.aborters.add(ac);
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const job = await this.fenced(claim, (tx, s, e, g) =>
        this.prepare(tx, s, e, g),
      );
      if (!job) return true;
      heartbeat = setInterval(() => {
        void this.fenced(claim, async (tx) => {
          await tx.$executeRaw`UPDATE "EmployeeWork" SET "leaseUntil"=clock_timestamp()+interval '45 seconds' WHERE id=${claim.id}`;
          return true;
        })
          .then((ok) => {
            if (!ok) ac.abort();
          })
          .catch(() => ac.abort());
      }, 10000);
      heartbeat.unref();
      if ("plugin" in job) {
        await this.executePlugin(claim, job, ac.signal);
        return true;
      }
      if ("review" in job) {
        if (job.comparison)
          this.compare(claim, job.comparison, ac.signal, job.refs);
        let deferred = false;
        const recommendation = await this.models
          .review(
            job.model,
            job.request.evidence,
            ac.signal,
            () => this.beforeModelSend(claim, job.refs, job.model.key, false),
            async (retryAfterMs) => {
              await recordRateLimit(
                this.db,
                job.employeeId,
                job.model.key,
                reviewRetryAt(retryAfterMs),
              );
            },
          )
          .catch((error: unknown) => {
            if (!(error instanceof ModelDeferred)) throw error;
            deferred = true;
            return askOwner;
          });
        await this.fenced(claim, async (tx, s, e, grants) => {
          if (
            !e.autoReview ||
            e.autonomous ||
            (job.refs.length &&
              (await searchSources(tx, e, grants, { q: "" }, job.refs))
                .length !== job.refs.length)
          )
            throw new ConflictException("SOURCE_CHANGED");
          const peers = await lockedImages(tx, s, job.peers);
          const current = await reviewEvidence(
            tx,
            e,
            s,
            grants,
            job.request.phase,
            peers,
          );
          const verdict: Assessment =
            current.evidenceHash !== job.request.evidenceHash
              ? { outcome: "ask", risk: "unknown", reason: "changed" }
              : (current.guard ?? recommendation);
          if (deferred)
            await tx.employeeRun.update({
              where: { id: s.runId },
              data: { calls: { decrement: 1 } },
            });
          await this.resolveReview(
            tx,
            s,
            e,
            grants,
            current,
            verdict,
            deferred ? null : job.model.key,
            job.refs,
            peers,
          );
          if (job.comparison)
            await tx.employeeDecisionObservation.updateMany({
              where: job.comparison.key,
              data: {
                outcome:
                  current.evidenceHash === job.request.evidenceHash
                    ? verdict.outcome
                    : "changed",
              },
            });
        });
      } else if ("browser" in job) {
        const result = await readBrowserPage(
          job.target,
          job.ownerText,
          ac.signal,
        );
        await this.fenced(claim, async (tx, s, e, grants) => {
          admittedBrowserPage(
            browserTarget(s.target),
            s.run.message.text + "\n" + e.mandate,
          );
          if (
            (await searchSources(tx, e, grants, { q: "" }, job.refs)).length !==
            job.refs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
          await this.settle(tx, s, e, {
            state: "done",
            sourceRefs: refsJson(job.refs),
            result,
            digest: fingerprint([job.target, result]),
          });
        });
      } else if ("search" in job) {
        const { items, status } = await searchProject(
          this.db,
          ownerOf(job.employee),
          job.employee.projectId,
          {
            q: job.query,
            timezone: job.timezone,
            excludeMessageId: job.messageId,
            limit: 8,
          },
          ac.signal,
        );
        await this.fenced(claim, async (tx, s, e, grants) => {
          const refs = [
            ...new Map(
              [...job.refs, ...items].map((r) => [r.type + ":" + r.id, r]),
            ).values(),
          ];
          if (
            job.refs.some(
              (r) =>
                !refs.some(
                  (v) =>
                    v.type === r.type &&
                    v.id === r.id &&
                    v.version === r.version,
                ),
            ) ||
            (await searchSources(tx, e, grants, { q: "" }, refs)).length !==
              refs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
          await this.settle(tx, s, e, {
            state: "done",
            sourceRefs: refsJson(refs),
            digest: fingerprint(refsJson(items)),
            result:
              status === "degraded"
                ? "SEARCH_DEGRADED"
                : status === "unavailable"
                  ? "SOURCE_UNAVAILABLE"
                  : items.length
                    ? "SOURCE_RESULTS"
                    : "NO_MATCH",
          });
        });
      } else if ("export" in job) {
        savingFile = true;
        await this.exportMedia(claim, job);
      } else if ("session" in job) {
        submittingSession = true;
        await this.sessions.startEmployeeSession(claim.id, claim.fence);
        await this.fenced(claim, (tx, s, e) =>
          this.settle(tx, s, e, {
            state: "queued",
            dueAt: new Date(),
          }),
        );
      } else {
        if (job.lookup) {
          const { employee, query, messageId, timezone } = job.lookup;
          const found = await searchProject(
            this.db,
            ownerOf(employee),
            employee.projectId,
            { q: query, timezone, excludeMessageId: messageId, limit: 5 },
            ac.signal,
          );
          const additions = found.items.filter(
            (item) =>
              !job.refs.some((r) => r.type === item.type && r.id === item.id),
          );
          job.refs.push(...additions);
          if (
            !(await this.fenced(claim, async (tx, _s, e, g) => {
              if (
                !e.capabilities.includes("search") ||
                (await searchSources(tx, e, g, { q: "" }, job.refs)).length !==
                  job.refs.length
              )
                throw new ConflictException("SOURCE_CHANGED");
              return true;
            }))
          )
            return true;
          job.context = {
            ...job.context,
            searchStatus: found.status,
            sources: [...(job.context.sources as unknown[]), ...additions],
          };
        }
        binaryRequest = job.parts.length > 0;
        if (job.turn) {
          try {
            await this.runTurn(claim, job, job.turn, ac.signal);
          } finally {
            // A file.inspect read can add a preview after the first request.
            binaryRequest = job.parts.length > 0;
          }
          return true;
        }
        const output = await this.models.generate(
          job.kind,
          job.model,
          job.context,
          ac.signal,
          job.recovery,
          job.parts,
          () => this.beforeModelSend(claim, job.refs, job.model.key, true),
        );
        binaryRequest = false;
        const outputName =
          job.recovery.step === "document"
            ? documentTarget(job.context.outputFile).name
            : undefined;
        const pdf = outputName?.endsWith(".pdf")
          ? await pdfFile(outputName, output.value as string, ac.signal)
          : undefined;
        await this.fenced(claim, async (tx, s, e, grants) => {
          if (
            ["draft", "document"].includes(s.kind) &&
            (await this.deferForOwner(tx, s, e))
          )
            return;
          if (
            job.refs.length &&
            (await searchSources(tx, e, grants, { q: "" }, job.refs)).length !==
              job.refs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
          const usage = {
            inputTokens: output.inputTokens,
            outputTokens: output.outputTokens,
            sourceRefs: refsJson(job.refs),
          };
          if (job.progress && typeof output.value === "string") {
            // Legacy queued chat jobs use currentWork instead of goal.inspect.
            // Rebuild stale context outside this transaction, without posting.
            const fresh = await workProgress(
              tx,
              e,
              job.progress.focus,
              undefined,
              {
                grants,
                refs: [],
                askedAt: s.run.message.createdAt,
              },
            );
            if (progressVersion(fresh) !== job.progress.version) {
              await this.settle(tx, s, e, {
                state: "queued",
                dueAt: new Date(),
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
              });
              return;
            }
          }
          if (s.kind === "plan") {
            const plan = output.value as Plan;
            if (
              "steps" in plan &&
              plan.steps.some((p) => p.kind === "schedule") &&
              (s.run.message.role !== "owner" ||
                job.refs.some((r) => r.type === "attachment"))
            ) {
              await this.settle(tx, s, e, {
                ...usage,
                state: "blocked",
                result: "SCHEDULE_REQUIRES_OWNER",
              });
              return;
            }
            const missing = missingOutputs(plan, requiredOutputs(s));
            if (missing.length) {
              const retry = s.attempts === 1;
              await this.settle(tx, s, e, {
                ...usage,
                state: retry ? "queued" : "blocked",
                result: "DELIVERABLE_NOT_PLANNED",
                dueAt: new Date(),
              });
              return;
            }
            if ("answer" in plan)
              await notice(
                tx,
                e,
                s.run,
                "answer",
                job.refs.length ? "" : plan.answer,
                "employee",
                job.refs.length ? s.id : undefined,
              );
            else {
              const earlier = s.dependencies.length
                ? await tx.employeeWork.findMany({
                    where: { runId: s.runId },
                    select: {
                      key: true,
                      instruction: true,
                      kind: true,
                      target: true,
                    },
                  })
                : [];
              for (const step of plan.steps) {
                if (step.kind !== "session") continue;
                try {
                  validateSelection(
                    this.sessionCatalog,
                    sessionTarget(step.target, true),
                  );
                } catch (err) {
                  if (err instanceof ConflictException)
                    throw new EmployeeModelError("MODEL_PLAN_INVALID", true);
                  throw err;
                }
              }
              const rows = planningRows(s, e, plan, job.refs, earlier);
              if (!rows) {
                await this.settle(tx, s, e, {
                  ...usage,
                  state: s.attempts === 1 ? "queued" : "blocked",
                  dueAt: new Date(),
                  result: "REPEATED_PLAN",
                });
                return;
              }
              await tx.employeeWork.createMany({ data: rows });
            }
            await this.settle(tx, s, e, {
              ...usage,
              state: "done",
              result: "answer" in plan && job.refs.length ? plan.answer : null,
            });
            return;
          }
          if (typeof output.value !== "string" && "reaction" in output.value) {
            if (
              s.kind !== "chat" ||
              job.context.allowReaction !== true ||
              s.run.lane !== "chat"
            )
              throw new EmployeeModelError("MODEL_RESPONSE_INVALID");
            await reactToMessage(tx, e, s.run, output.value.reaction);
            await this.settle(tx, s, e, {
              ...usage,
              state: "done",
              result: null,
              digest: fingerprint([s.run.messageId, output.value.reaction]),
            });
            return;
          }
          const body = output.value as string;
          if (s.kind === "document") {
            const { name } = documentTarget(s.target);
            if (name !== outputName)
              throw new ConflictException("SOURCE_CHANGED");
            if (pdf === "PDF_UNAVAILABLE") {
              await this.settle(tx, s, e, {
                ...usage,
                state: "blocked",
                result: pdf,
              });
              return;
            }
            let file;
            try {
              if (pdf === "INVALID_DOCUMENT") throw new Error();
              file = pdf ?? documentFile(name, body);
            } catch {
              await this.settle(tx, s, e, {
                ...usage,
                state: s.attempts === 1 ? "queued" : "blocked",
                result: "INVALID_DOCUMENT",
                dueAt: new Date(),
              });
              return;
            }
            const result = s.run.modelLed ? s.title : "📎 " + name;
            const receipt = await notice(
              tx,
              e,
              s.run,
              "file:" + s.id,
              "",
              "employee",
              s.id,
            );
            const [ref] = await attach(tx, e, receipt.id, [file]);
            await this.settle(tx, s, e, {
              ...usage,
              state: "done",
              result,
              artifactId: ref!.id,
              digest: file.sha256,
              sourceRefs: refsJson([...job.refs, ref!]),
            });
            return;
          }
          if (s.kind === "task") {
            if (!grants.has("tasks.create")) throw new ForbiddenException();
            await this.settle(tx, s, e, {
              ...usage,
              state:
                (e.autonomous || e.autoReview) && !job.privateInputs
                  ? "queued"
                  : "review",
              dueAt: new Date(),
              result: body,
              ...(await reviewTask(tx, e, s.title, body)),
            });
            return;
          }
          let artifactId: string | undefined;
          if (s.kind === "draft") {
            if (!grants.has("articles.create")) throw new ForbiddenException();
            artifactId = await createEmployeeDraft(tx, e, s, body);
          }
          await this.settle(tx, s, e, {
            ...usage,
            state: "done",
            result: body,
            artifactId,
            ...(artifactId && s.kind === "draft"
              ? {
                  sourceRefs: refsJson([
                    ...job.refs.filter(
                      (r) => r.type !== "draft" || r.id !== artifactId,
                    ),
                    {
                      type: "draft",
                      id: artifactId,
                      version: fingerprint([s.title, body]),
                    },
                  ]),
                }
              : {}),
            digest: fingerprint([s.kind, s.title, body]),
          });
          if (
            !s.run.modelLed &&
            (s.kind === "summary" ||
              s.kind === "chat" ||
              (s.kind === "analysis" &&
                !(await tx.employeeWork.count({
                  where: {
                    runId: s.runId,
                    OR: [{ kind: "summary" }, { dependencies: { has: s.key } }],
                  },
                }))))
          )
            await notice(
              tx,
              e,
              s.run,
              "result:" + s.id,
              job.refs.length ? "" : body,
              "employee",
              job.refs.length ? s.id : undefined,
            );
        });
      }
    } catch (err) {
      await this.fenced(claim, async (tx, s, e) => {
        if (err instanceof ModelDeferred) {
          // The provider saw no request for this reservation. Keep earlier
          // calls (including an acknowledgement) and their attempt counted.
          await tx.employeeRun.update({
            where: { id: s.runId },
            data: { calls: { decrement: 1 } },
          });
          await this.settle(tx, s, e, {
            state: "queued",
            result: "MODEL_RATE_LIMITED",
            dueAt:
              (s.model && (await modelCooldown(tx, e.id, s.model))) ||
              err.until,
            ...(err.firstCall ? { attempts: { decrement: 1 } } : {}),
          });
          return;
        }
        if (s.kind === "plugin") {
          const code = safeFailure(err);
          await this.settle(tx, s, e, {
            state: "blocked",
            result:
              s.artifactId && code !== "PLUGIN_CALL_FAILED"
                ? "PLUGIN_NEEDS_VERIFICATION"
                : [
                      "PLUGIN_CHANGED",
                      "PLUGIN_CALL_FAILED",
                      "AUTHORITY_CHANGED",
                    ].includes(code)
                  ? code
                  : "PLUGIN_UNAVAILABLE",
          });
          return;
        }
        if (submittingSession && s.artifactId) {
          await this.settle(tx, s, e, { state: "queued", dueAt: new Date() });
          return;
        }
        if (savingFile && err instanceof ServiceUnavailableException) {
          // The same work key, generation and digest are reconciled by
          // Project Files. A storage outage must never launch another Session.
          await this.settle(tx, s, e, {
            state: "queued",
            result: "DEPENDENCY_UNAVAILABLE",
            dueAt: new Date(Date.now() + 30000),
          });
          return;
        }
        const failure = safeFailure(err);
        if (
          s.kind === "route" &&
          err instanceof ConversationChanged &&
          s.attempts <= 1
        ) {
          // Discard stale provider output and rebuild from current grants. The
          // acknowledgement, if already committed, belongs to the original run.
          await this.settle(tx, s, e, {
            state: "queued",
            result: null,
            dueAt: new Date(),
          });
          return;
        }
        if (s.kind === "route" && err instanceof RefreshDocument) {
          // The attempted reply rolled back. Rebuild from the authorized
          // quote once, pinned to this exact version, never a newer brief.
          await this.settle(tx, s, e, {
            state: "queued",
            result: "GOAL_CHANGED",
            dueAt: new Date(),
            target: {
              ...((s.target as Prisma.JsonObject | null) ?? {}),
              refreshDocument: {
                runId: err.runId,
                revision: err.revision,
                stepKey: err.stepKey,
                ...(err.recoveryOf ? { recoveryOf: err.recoveryOf } : {}),
              },
            },
          });
          return;
        }
        if (
          failure === "DELIVERABLE_NOT_PLANNED" &&
          s.run.modelLed &&
          s.attempts <= 1
        ) {
          // The failed reply transaction rolled back. Let the primary correct
          // its proposal once using the existing receipts, never repeat effects.
          await this.settle(tx, s, e, {
            state: "queued",
            result: failure,
            dueAt: new Date(),
          });
          return;
        }
        if (s.kind === "route" && err instanceof BlockedSessionFollowUp) {
          await this.settle(tx, s, e, {
            state: "blocked",
            result: failure,
            target: {
              ...(s.target &&
              typeof s.target === "object" &&
              !Array.isArray(s.target)
                ? s.target
                : {}),
              blockedSessionId: err.sessionId,
            },
          });
          return;
        }
        // Some catalog models are text-only. Retry a rejected binary request
        // once using its text evidence, on the same route. Never retry refusals.
        if (binaryRequest && failure === "MODEL_REQUEST_REJECTED") {
          await this.settle(tx, s, e, {
            state: "queued",
            result: "ATTACHMENT_INPUT_REJECTED",
            dueAt: new Date(),
          });
          return;
        }
        if (
          (s.kind === "route" && err instanceof HttpException) ||
          (s.run.modelLed && err instanceof HttpException) ||
          failure === "MODEL_REFUSED" ||
          (s.attempts >= 2 &&
            [
              "MODEL_JSON_INVALID",
              "MODEL_OUTPUT_TRUNCATED",
              "MODEL_OUTPUT_TOO_LONG",
              "MODEL_PLAN_INVALID",
              "MODEL_RESPONSE_INVALID",
            ].includes(failure))
        ) {
          await this.settle(tx, s, e, { state: "blocked", result: failure });
          return;
        }
        const result =
          s.artifactId && s.kind === "session" && !sessionIssue(failure)
            ? "SESSION_NEEDS_VERIFICATION"
            : failure;
        const modelFault = err instanceof EmployeeModelError;
        const configuration = [
          "MODEL_AUTH_FAILED",
          "MODEL_REQUEST_REJECTED",
          "MODEL_UNCONFIGURED",
        ].includes(result);
        // A transient failure or key rotation cannot consume an initiative's
        // last attempt. Never repeat a refused action or an ambiguous effect.
        // Repeated outages cannot keep an unanswered owner message (and
        // any quoted work it holds) retrying in the background forever.
        const exhausted =
          s.kind === "route" &&
          s.run.message.role === "owner" &&
          s.attempts >= 5 &&
          ["MODEL_RATE_LIMITED", "MODEL_UNAVAILABLE"].includes(result);
        const retry =
          !exhausted &&
          !s.artifactId &&
          ((modelFault && (err.retryable || configuration)) ||
            result === "EMPLOYEE_EXECUTOR_UNAVAILABLE" ||
            (result === "DEPENDENCY_UNAVAILABLE" && !submittingSession));
        const base = configuration ? 300000 : modelFault ? 2000 : 30000;
        const backoff = Math.min(
          3600000,
          base * 2 ** Math.min(12, Math.max(0, s.attempts - 1)),
        );
        const after = Math.max(
          modelFault ? err.retryAfterMs : 0,
          backoff * (1 + Math.random() / 4),
        );
        let dueAt = new Date(Date.now() + after);
        if (result === "MODEL_RATE_LIMITED" && s.model)
          dueAt = await recordRateLimit(tx, e.id, s.model, dueAt);
        await this.settle(tx, s, e, {
          state: retry ? "queued" : "blocked",
          result,
          dueAt,
        });
      });
    } finally {
      clearInterval(heartbeat);
      this.aborters.delete(ac);
    }
    return true;
  }
}
