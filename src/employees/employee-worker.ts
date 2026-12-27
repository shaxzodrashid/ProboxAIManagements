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
  proContext,
  readProContext,
  mergeEvidence,
  validateEvidence,
  type ProContext,
} from "./employee-pro-context";
import { commitPro } from "./employee-pro-commit";
import { readProFile } from "./employee-pro-files";
import { Prisma, ProjectEmployee, type EmployeeWork } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { ModelCatalogService } from "../sessions/model-catalog.service";
import { sessionOptions, validateSelection } from "./employee-session-options";
import { SessionsService } from "../sessions/sessions.service";
import { employeeAccess, ownerOf, Tx } from "./employee-access";
import { EmployeeQueue, type Claim } from "./employee-queue";
import {
  conversation,
  chatGreeting,
  type Conversation,
} from "./employee-conversation";
import { applyDecision } from "./employee-apply-decision";
import {
  clarificationDecision,
  readDecisions,
  routingBatch,
} from "./employee-routing";
import { decisionInput } from "./employee-decision-input";
import { DELIVERY_TOOLS, type DeliveryChoices } from "./employee-deliveries";
import {
  classifyWithFallback,
  decisionMetrics,
  decisionModelKey,
  decisionPolicy,
  prepareDecision,
  reserveAlternative,
  type DecisionJob,
} from "./employee-decision-runtime";
import {
  conflictingFollowup,
  followupContext,
  followupMatch,
  followupMode,
  pendingQuestions,
  prepareFollowup,
  prepareTaskComparison,
  proposedTarget,
  taskComparison,
  type Followup,
} from "./employee-pro-decisions";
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
import {
  EmployeeModel,
  EmployeeModelError,
  invalidRoutingOutput,
} from "./employee-model";
import { EmployeeModelCatalog, ModelRoute } from "./employee-model-catalog";
import {
  notice,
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
import { checkedMedia } from "./employee-output";
import { deliveredImages, replacementFile } from "./employee-revisions";
import { approveAssignment, sessionProposal } from "./employee-delegation";
import { LibraryAssets } from "../library/library-assets.service";
import { availableRevision } from "../library/library-policy";
import { designTarget, ownerLinkedDesign } from "./employee-design-review";
import { nextRetry, workProgress, type Language } from "./employee-chat";
import { checkTasks, taskCheckTarget, watchTitle } from "./employee-task-check";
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

type Job =
  | {
      review: true;
      comparison?: DecisionJob;
      model: ModelRoute;
      request: ReviewEvidence;
      peers: { id: string; fence: number }[];
      refs: SourceRef[];
    }
  | {
      route: true;
      model: ModelRoute;
      decisions?: DecisionJob;
      messageId: string;
      attempt: number;
      previous: string | null;
      context: Conversation;
      refs: SourceRef[];
    }
  | {
      context: Record<string, unknown>;
      parts: FilePart[];
      pro?: {
        view: ProContext;
        employee: ProjectEmployee;
        followup?: Followup;
        deliveryOnly?: boolean;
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
    }
  | { session: true }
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
// Preserve the newest observation, event, mandate and quote under pressure.
// Older tool output is replaceable by a fresh scoped read.
function boundedProInput(
  context: Record<string, unknown>,
  observations: unknown[],
) {
  const recent = observations.slice(-8);
  const deps = (context.dependencies as Record<string, unknown>[]).map((d) => ({
    ...d,
  }));
  const view = { ...context, dependencies: deps, observations: recent };
  const size = () => JSON.stringify(view).length;
  const budget = 112000;
  while (recent.length > 1 && size() > budget) recent.shift();
  if (size() > budget) {
    for (const d of deps)
      if (typeof d.result === "string" && d.result.length > 600) {
        d.result = d.result.slice(0, 600);
        d.partial = true;
      }
    for (const field of [
      "history",
      "pastDecisions",
      "goals",
      "sources",
      "memories",
    ] as const) {
      const rows = context[field];
      if (!Array.isArray(rows)) continue;
      const copy = rows.slice();
      Object.assign(view, { [field]: copy });
      while (copy.length > 1 && size() > budget) {
        if (field === "history") copy.shift();
        else copy.pop();
      }
    }
  }
  if (size() > budget) {
    // Keep dependency keys and exact IDs. Avoid repeatedly serializing a
    // long list of identical source IDs for parallel branches.
    for (const d of deps) delete d.sourceIds;
  }
  if (size() > budget) {
    const files = context.attachments;
    if (Array.isArray(files))
      Object.assign(view, {
        attachments: files.map((f) => ({
          id: f.id,
          name: f.name,
          mime: f.mime,
          visual: f.visual,
          libraryRevisionId: f.libraryRevisionId,
          partial: true,
        })),
      });
  }
  if (size() > budget) throw new ConflictException("CONTEXT_BUDGET_EXHAUSTED");
  return view;
}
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
  ) {
    this.queue = new EmployeeQueue(db, (claim) => this.execute(claim));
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
          "DAILY_BUDGET_EXHAUSTED",
        ].includes(updated.result ?? ""))
    )
      await reportFailure(tx, e, s.run, updated, updated.result, true);
    if (deferRefresh) return;
    await refreshRun(
      tx,
      e,
      s.run,
      s.kind === "session" &&
        data.state === "done" &&
        !!s.artifactId &&
        !!sessionTarget(s.target).plugin,
    );
  }
  // Count every attempt, including retries, without serializing sponsors on
  // a per-day budget row or turning an accounting counter into a stop signal.
  private async reserveCall(tx: Tx, s: Item) {
    const reserved = await tx.employeeRun.updateMany({
      where: {
        id: s.runId,
        ...(s.run.pro ? { calls: { lt: s.run.limit } } : {}),
      },
      data: { calls: { increment: 1 }, status: "running" },
    });
    if (!reserved.count) throw new ConflictException("CALL_BUDGET_EXHAUSTED");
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
    if (request.guard || request.coveredExport || !planner) {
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
    if (assessment.outcome !== "allow") {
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
      decision: "auto_review",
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
      request.includeImageExport,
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
  private async prepare(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
  ): Promise<Job | undefined> {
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
    const requirements = [
      ...sourceRefs(s.sourceRefs),
      ...deps.flatMap((d) => sourceRefs(d.sourceRefs)),
    ];
    const unique = new Map(requirements.map((r) => [r.type + ":" + r.id, r]));
    if (
      requirements.some(
        (r) => unique.get(r.type + ":" + r.id)?.version !== r.version,
      )
    )
      throw new ConflictException("SOURCE_CHANGED");
    const refs = [...unique.values()];
    const sources = refs.length
      ? await searchSources(tx, e, grants, { q: "" }, refs)
      : [];
    if (sources.length !== refs.length)
      throw new ConflictException("SOURCE_CHANGED");
    const pro = s.run.pro && (s.kind === "route" || s.kind === "plan");
    const deliveryOnly =
      !s.run.pro &&
      s.kind === "chat" &&
      (s.target as { deliveryOnly?: boolean } | null)?.deliveryOnly === true;
    const privateInputs = refs.some(
      (r) =>
        r.type === "attachment" ||
        (s.run.pro &&
          ["revision", "session_history", "upload_handle"].includes(r.type)),
    );
    if (!pro && s.kind === "route") {
      const catalog = await EmployeeModelCatalog.load(tx);
      const { planner } = catalog.resolve(e);
      if (!planner) {
        await this.settle(tx, s, e, {
          state: "queued",
          result: "MODEL_UNCONFIGURED",
          dueAt: new Date(Date.now() + 30000),
        });
        return;
      }
      const context = await conversation(tx, e, s, grants);
      const attachments = sources.filter((x) => x.type === "attachment");
      if (attachments.length)
        context.input.attachmentCount = attachments.length;
      const policy = decisionPolicy(e, planner.providerId, true);
      let decisions: DecisionJob | undefined;
      if (
        policy &&
        s.attempts === 0 &&
        !(policy.legacyOnly && attachments.length) &&
        !context.input.pendingChange &&
        !context.input.uploads?.length
      ) {
        const batch = await decisionInput(
          tx,
          e,
          s,
          routingBatch(context.input),
        );
        if (batch)
          decisions = await prepareDecision(
            tx,
            s,
            e,
            catalog,
            policy,
            batch,
            "legacy",
            fingerprint([s.run.messageId, s.sourceRefs, context.input]),
            "live",
          );
      }
      if (!e.plannerModel && planner.providerId !== "gateway")
        await tx.projectEmployee.update({
          where: { id: e.id },
          data: catalog.defaults(),
        });
      await this.recordAttempt(
        tx,
        s,
        decisions ? decisionModelKey(decisions.providers[0]!) : planner.key,
      );
      return {
        route: true,
        context,
        model: planner,
        decisions,
        messageId: s.run.messageId,
        attempt: s.attempts + 1,
        previous: s.result,
        refs,
      };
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
      if (!s.run.pro)
        await notice(
          tx,
          e,
          s.run,
          "proposal:" + s.id,
          "Schedule for review.",
          "employee",
          s.id,
        );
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
        refs.length ? (s.run.pro ? "" : "Decision requested.") : prompt,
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
      const terminal = !(await tx.employeeWork.count({
        where: {
          runId: s.runId,
          OR: [{ kind: "summary" }, { dependencies: { has: s.key } }],
        },
      }));
      await this.settle(tx, s, e, {
        state: "done",
        result: report.text,
        digest: report.digest,
        sourceRefs: refsJson([...refs, ...report.refs]),
      });
      if (terminal && !s.run.pro)
        await notice(
          tx,
          e,
          s.run,
          "result:" + s.id,
          "Task report available.",
          "employee",
          s.id,
        );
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
          where: { workId: s.id, kind: "steer", revision: s.run.revision },
          orderBy: { expiresAt: "desc" },
        });
        if (
          steer &&
          steer.state !== "acknowledged" &&
          (!["QUEUED", "RUNNING"].includes(session.status) ||
            steer.expiresAt <= new Date() ||
            ["expired", "needs_verification"].includes(steer.state))
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        if (["QUEUED", "RUNNING"].includes(session.status)) {
          await this.settle(tx, s, e, {
            state: "queued",
            dueAt: new Date(Date.now() + 5000),
          });
          return;
        }
        if (session.recoveryReason === "SESSION_OUTPUT_MISSING")
          throw new ConflictException("SESSION_OUTPUT_MISSING");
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
        if (e.autoReview)
          return this.prepareReview(tx, s, e, grants, "checkpoint", refs);
        if (e.autonomous) {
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
        // A model cannot silently choose unrelated tasks, files or folders
        // from search results. New destinations belong to this assignment.
        const ownerText = (e.mandate + "\n" + s.run.message.text).toLowerCase();
        const { taskId, jobId, inputRevisionIds } = proposal.target;
        if (e.autoReview && !s.decision && !privateInputs)
          return this.prepareReview(tx, s, e, grants, "assignment", refs);
        if (
          e.autonomous &&
          target.sandbox !== "danger-full-access" &&
          !privateInputs &&
          !s.decision &&
          (revisionOfFile ||
            [taskId, jobId, ...inputRevisionIds].every(
              (id) => !id || id === "new" || ownerText.includes(id),
            ))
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
    const kind = pro
      ? "plan"
      : s.kind === "plan" || s.kind === "chat"
        ? s.kind
        : "analysis";
    const catalog = await EmployeeModelCatalog.load(tx);
    const { planner, worker } = catalog.resolve(e);
    const model = kind === "plan" || kind === "chat" ? planner : worker;
    if (
      !model ||
      (!pro && kind !== "chat" && !e.plannerModel && (!planner || !worker))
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
    if (!e.plannerModel && model.providerId !== "gateway") {
      await tx.projectEmployee.update({
        where: { id: e.id },
        data: catalog.defaults(),
      });
    }
    const readOnly =
      pro && (s.target as { readOnly?: boolean } | null)?.readOnly;
    const capabilities = e.capabilities.filter((c) =>
      readOnly && !["search", "browser"].includes(c)
        ? false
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
      (!pro || capabilities.includes("search")) &&
      capabilities.includes("session") &&
      grants.has("projects.files.read") &&
      grants.has("projects.files.write") &&
      grants.has("sessions.manage")
        ? await employeeTools(tx, e.projectId, e.ownerId)
        : [];
    const transcript = await topicContext(tx, s.run, {
      employee: e,
      grants,
      refs,
    });
    const memories = await recallMemories(tx, e, s.run.message.text);
    const pastDecisions = await recallAnswers(
      tx,
      e,
      s.run.message.text,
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
      pro || deliveryOnly ? await proContext(tx, e, s, grants) : undefined;
    if (view && deliveryOnly) {
      view.readTools = capabilities.includes("search") ? [DELIVERY_TOOLS] : [];
      view.callsLimit = 9;
      view.remainingCalls = 8;
    }
    const attached = pro ? await deliveredImages(tx, e, deps) : undefined;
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
      ...(view ? { pro: { view, employee: e, deliveryOnly } } : {}),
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
                pro,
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
                ...(!view?.readOnly &&
                s.run.message.role === "owner" &&
                !files.length
                  ? ["schedule"]
                  : []),
                ...(capabilities.includes("analysis") ? ["document"] : []),
                ...(capabilities.includes("search") ? ["task_check"] : []),
                ...(files.length ? ["read_file"] : []),
              ],
        ...(s.kind === "document"
          ? { outputFile: documentTarget(s.target) }
          : {}),
        ...(kind === "chat"
          ? {
              currentWork: await workProgress(
                tx,
                e,
                focus,
                undefined,
                s.run.message.language as Language,
              ),
            }
          : {}),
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
        step: deliveryOnly ? "resend" : pro ? "pro" : s.kind,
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
          ...(pro
            ? {
                digest: d.digest,
                observedAt: d.updatedAt,
                sourceIds: sourceRefs(d.sourceRefs).map((r) => r.id),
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
    if (
      job.pro?.view.allowChanges &&
      decisionPolicy(e, model.providerId) &&
      JSON.stringify(job.context).length <= 76000
    ) {
      const followup = await prepareFollowup(
        tx,
        e,
        s,
        job.pro.view,
        catalog,
        model,
      );
      if (followup) {
        job.pro.followup = followup;
        if (followup.decision?.variant === "live") {
          await this.reserveCall(tx, s);
          job.context.remainingCalls = job.pro.view.remainingCalls - 1;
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
      const revision = s.run.pro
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
      if (!s.run.pro || sessionTarget(s.target).plugin === "image-editor")
        await notice(
          tx,
          current,
          s.run,
          "file:" + s.id,
          s.run.pro ? "" : "File available.",
          "employee",
          s.id,
        );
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
    followup?: { view: ProContext; questions: Followup["questions"] },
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
            const policy =
              planner &&
              decisionPolicy(e, planner.providerId, job.key.phase === "legacy");
            if (
              !policy?.fallback ||
              policy.preferred !== job.preferred ||
              !catalog.decisionProviders().includes(provider) ||
              (job.variant === "live" &&
                s.run.pro &&
                s.run.calls >= s.run.limit) ||
              (refs.length &&
                (await searchSources(tx, e, g, { q: "" }, refs)).length !==
                  refs.length)
            )
              return false;
            if (job.key.phase === "legacy") {
              // The legacy context can contain readable excerpts from other
              // turns. Check their visibility again before sharing them.
              const current = await conversation(tx, e, s, g);
              const count = refs.filter((r) => r.type === "attachment").length;
              if (count) current.input.attachmentCount = count;
              if (
                fingerprint([s.run.messageId, s.sourceRefs, current.input]) !==
                job.key.evidenceHash
              )
                return false;
            }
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
              if (job.key.phase === "legacy")
                await tx.employeeWork.update({
                  where: { id: s.id },
                  data: { model: decisionModelKey(provider) },
                });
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
    followup?: { view: ProContext; questions: Followup["questions"] },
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

  private async route(
    claim: Claim,
    job: Extract<Job, { route: true }>,
    signal: AbortSignal,
  ) {
    try {
      if (job.decisions) {
        const { result, error } = await this.classify(
          claim,
          job.decisions,
          signal,
          job.refs,
        );
        if (!result)
          throw error ?? new EmployeeModelError("MODEL_UNAVAILABLE", true);
        return {
          value: readDecisions(job.context.input, result),
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        };
      }
      return await this.models.decide(
        job.model,
        job.context.input,
        signal,
        false,
        job.previous,
      );
    } catch (err) {
      if (!(err instanceof EmployeeModelError)) throw err;
      this.logger.warn(
        JSON.stringify({
          event: "employee_route_failure",
          messageId: job.messageId,
          provider: job.model.providerId,
          attempt: job.attempt,
          code: err.code,
          transport: err.transport,
        }),
      );
      // Keep the normal first retry and the optional Decisions fallback.
      // An unusable decision never gets to dispatch an action. The existing
      // fenced path rechecks access and sources before asking the owner.
      if (job.decisions || job.attempt < 2 || !invalidRoutingOutput(err.code))
        throw err;
      signal.throwIfAborted();
      return {
        value: clarificationDecision(job.context.input.language),
        inputTokens: null,
        outputTokens: null,
      };
    }
  }

  private async runPro(
    claim: Claim,
    job: Extract<Job, { parts: FilePart[] }>,
    pro: NonNullable<Extract<Job, { parts: FilePart[] }>["pro"]>,
    signal: AbortSignal,
  ) {
    const { refs, model, parts } = job;
    const prepared = new Map<string, PreparedFile>();
    const deliveries: DeliveryChoices = new Map();
    const observations: { tool: string; result: unknown }[] = [];
    const trace: string[] = [];
    const followup = pro.followup;
    const decision = followup?.decision;
    if (followup && decision) {
      const snapshot = { view: pro.view, questions: followup.questions };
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
            JSON.stringify(await pendingQuestions(tx, e, s, pro.view)) !==
              JSON.stringify(followup.questions)
          )
            throw new ConflictException("GOAL_CHANGED");
          job.context.remainingCalls = s.run.limit - s.run.calls;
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
    // Reads are side-effect free. Only the final fenced transaction can
    // write a reply, mutate memory or release a dependency graph.
    for (let round = 0; round <= 9; round++) {
      signal.throwIfAborted();
      const output = await this.models.pro(
        model,
        boundedProInput(job.context, observations),
        signal,
        parts,
      );
      const value = output.value;
      const ready = await this.fenced(claim, async (tx, s, e, g) => {
        // The legacy router can enter the same bounded read loop solely to
        // retrieve a prior delivery. Never admit a Pro action on this path.
        if (
          pro.deliveryOnly &&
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
        if (!("tool" in value)) {
          if (
            followup &&
            followup.mode !== "shadow" &&
            !clarifying &&
            (followup.match || proposedTarget(followup.questions, value))
          ) {
            const current = await pendingQuestions(tx, e, s, pro.view);
            if (
              !current ||
              JSON.stringify(current) !== JSON.stringify(followup.questions)
            )
              throw new ConflictException("GOAL_CHANGED");
            if (conflictingFollowup(followup, value)) {
              await this.reserveCall(tx, s);
              job.context.remainingCalls = s.run.limit - s.run.calls - 1;
              job.context.allowChanges = false;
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
          await commitPro(
            tx,
            e,
            s,
            g,
            this.sessionCatalog,
            pro.view,
            refs,
            prepared,
            value,
            trace,
            deliveries,
          );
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
        if (round >= 8) throw new ConflictException("CALL_BUDGET_EXHAUSTED");
        return true;
      });
      if (ready === "clarify") continue;
      if (!ready || !("tool" in value)) return;
      let observation: { result: unknown; refs: SourceRef[] } | undefined;
      if (value.tool === "file.inspect") {
        try {
          const inspected = await readProFile(
            this.db,
            pro.employee,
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
          observation ?? (await readProContext(tx, e, g, s, value, deliveries));
        mergeEvidence(refs, read.refs);
        await validateEvidence(tx, e, g, refs);
        await this.reserveCall(tx, s);
        trace.push(value.tool);
        observations.push({ tool: value.tool, result: read.result });
        job.context.remainingCalls = pro.deliveryOnly
          ? 8 - trace.length
          : s.run.limit - s.run.calls - 1;
        return true;
      });
      if (!next) return;
    }
  }
  private async execute(claim: Claim) {
    let usingDecisions = false;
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
      if ("review" in job) {
        if (job.comparison)
          this.compare(claim, job.comparison, ac.signal, job.refs);
        const recommendation = await this.models.review(
          job.model,
          job.request.evidence,
          ac.signal,
        );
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
          await this.resolveReview(
            tx,
            s,
            e,
            grants,
            current,
            verdict,
            job.model.key,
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
      } else if ("route" in job) {
        usingDecisions = !!job.decisions;
        const result = await this.route(claim, job, ac.signal);
        usingDecisions = false;
        await this.fenced(claim, async (tx, s, e, grants) => {
          if (
            job.refs.length &&
            (await searchSources(tx, e, grants, { q: "" }, job.refs)).length !==
              job.refs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
          await applyDecision(
            tx,
            e,
            s,
            grants,
            job.context,
            result,
            this.sessionCatalog,
          );
          if (job.decisions) {
            const applied = await tx.employeeWork.findUnique({
              where: { id: s.id },
              select: { target: true },
            });
            const action = (applied?.target as { action?: string } | null)
              ?.action;
            await tx.employeeDecisionObservation.updateMany({
              where: job.decisions.key,
              data: { outcome: action ?? "other" },
            });
          }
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
        if (job.pro) {
          try {
            await this.runPro(claim, job, job.pro, ac.signal);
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
                job.refs.length ? "Answer available." : plan.answer,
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
          const body =
            s.kind === "chat"
              ? chatGreeting(output.value as string, e.name)
              : (output.value as string);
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
            const result = s.run.pro ? s.title : "📎 " + name;
            const receipt = await notice(
              tx,
              e,
              s.run,
              "file:" + s.id,
              s.run.pro ? "" : "File available.",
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
                (e.autonomous || e.autoReview) &&
                !job.refs.some(
                  (r) =>
                    r.type === "attachment" ||
                    (s.run.pro &&
                      ["revision", "session_history", "upload_handle"].includes(
                        r.type,
                      )),
                )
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
            !s.run.pro &&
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
              job.refs.length ? "Result available." : body,
              "employee",
              job.refs.length ? s.id : undefined,
            );
        });
      }
    } catch (err) {
      await this.fenced(claim, async (tx, s, e) => {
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
          s.kind === "route" &&
          usingDecisions &&
          failure !== "MODEL_REFUSED"
        ) {
          // A distinct reservation accounts for the selected planner fallback.
          await this.settle(tx, s, e, {
            state: "queued",
            result: failure,
            dueAt: new Date(),
          });
          return;
        }
        if (
          (s.kind === "route" && err instanceof HttpException) ||
          (s.run.pro &&
            (err instanceof HttpException ||
              (s.attempts >= 3 && err instanceof EmployeeModelError))) ||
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
          s.artifactId &&
          s.kind === "session" &&
          failure !== "SESSION_OUTPUT_MISSING"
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
        const retry =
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
        await this.settle(tx, s, e, {
          state: retry ? "queued" : "blocked",
          result,
          dueAt: new Date(Date.now() + after),
        });
      });
    } finally {
      clearInterval(heartbeat);
      this.aborters.delete(ac);
    }
    return true;
  }
}
