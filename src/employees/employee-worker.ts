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
import { Prisma, ProjectEmployee } from "@prisma/client";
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
  blocker,
  type Conversation,
} from "./employee-conversation";
import { applyDecision } from "./employee-apply-decision";
import { decisionsModel } from "./employee-routing";
import {
  reviewEvidence,
  askOwner,
  type Assessment,
  type ReviewEvidence,
  type Phase,
} from "./employee-review";
import {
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
import { notice, refreshRun, stoppedRuns, topicContext } from "./employee-runs";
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
import { replacementFile } from "./employee-revisions";
import { approveAssignment, sessionProposal } from "./employee-delegation";
import { LibraryAssets } from "../library/library-assets.service";
import { availableRevision } from "../library/library-policy";
import { designTarget, ownerLinkedDesign } from "./employee-design-review";
import { workProgress, type Language } from "./employee-chat";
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
} from "./employee-attachments";
import {
  readTarget,
  inspectAttachment,
  documentFile,
  documentTarget,
} from "./employee-documents";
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
      model: ModelRoute;
      request: ReviewEvidence;
      refs: SourceRef[];
    }
  | {
      route: true;
      model: ModelRoute;
      decisions: boolean;
      context: Conversation;
      refs: SourceRef[];
    }
  | {
      context: Record<string, unknown>;
      parts: FilePart[];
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
          await this.settle(tx, s, e, {
            state: "blocked",
            result: "AUTHORITY_CHANGED",
          });
          return;
        }
        if (!delegatedStep(s.kind, e.capabilities)) {
          await this.settle(tx, s, e, { state: "denied", result: refused });
          return;
        }
        return op(tx, s, e, grants);
      },
      { timeout: 12000 },
    );
  }
  private async attention(tx: Tx, s: Item, e: ProjectEmployee, code: string) {
    const alert = await blocker(tx, s.runId, code);
    if (alert)
      await notice(tx, e, s.run, "attention:" + alert.reason, alert.text);
  }
  private async settle(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    data: Prisma.EmployeeWorkUpdateInput,
  ) {
    await tx.employeeWork.update({
      where: { id: s.id },
      data: { leaseUntil: null, ...data },
    });
    if (
      s.kind !== "route" &&
      ["blocked", "queued", "denied"].includes(String(data.state)) &&
      typeof data.result === "string" &&
      (data.state !== "queued" ||
        !["DELIVERABLE_NOT_PLANNED", "INVALID_DOCUMENT"].includes(
          data.result,
        )) &&
      data.decision !== "auto_denied"
    )
      await this.attention(tx, s, e, data.result);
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
  private async recordAttempt(
    tx: Tx,
    s: Item,
    model: string,
    contextMessageIds?: string[],
  ) {
    await tx.employeeRun.update({
      where: { id: s.runId },
      data: { calls: { increment: 1 }, status: "running" },
    });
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
    const request = await reviewEvidence(tx, e, s, grants, phase);
    const { planner } = (await EmployeeModelCatalog.load(tx)).resolve(e);
    if (request.guard || !planner) {
      await this.resolveReview(
        tx,
        s,
        e,
        grants,
        request,
        request.guard ?? askOwner,
        null,
        refs,
      );
      return;
    }
    // Count reviewer calls separately from the work that generated the exact
    // proposal. In particular, do not clear the saved task body on retry.
    await tx.employeeRun.update({
      where: { id: s.runId },
      data: { calls: { increment: 1 }, status: "running" },
    });
    await tx.employeeRunEvent.create({
      data: {
        runId: s.runId,
        workId: s.id,
        event: "review_attempt",
        model: planner.key,
      },
    });
    return { review: true, model: planner, request, refs };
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
      await this.settle(tx, s, e, {
        state: deny ? "denied" : "review",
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
      });
      if (deny) await this.attention(tx, s, e, "AUTO_DENIED");
      return;
    }
    const approval = {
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
    );
    await this.settle(tx, s, e, {
      ...approval,
      ...resolved,
      state: "queued",
      result: null,
      dueAt: new Date(),
    });
  }
  private async routeDelay(tx: Tx, s: Item, e: ProjectEmployee, code: string) {
    const language = (s.target as { language: "en" | "ru" | "uz" }).language;
    const alert = await blocker(tx, s.runId, code);
    await notice(
      tx,
      e,
      s.run,
      "routing-delay",
      alert?.text ??
        {
          en: "Your message is queued. I’ll retry automatically. You don’t need to resend it.",
          ru: "Ваше сообщение в очереди. Я повторю попытку автоматически. Отправлять сообщение снова не нужно.",
          uz: "Xabaringiz navbatda. Avtomatik ravishda qayta urinaman. Xabarni qayta yuborishingiz shart emas.",
        }[language],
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
    if (s.kind === "route") {
      const catalog = await EmployeeModelCatalog.load(tx);
      const { planner } = catalog.resolve(e);
      if (!planner) {
        await this.routeDelay(tx, s, e, "MODEL_UNCONFIGURED");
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
      const fast =
        !context.input.pendingChange &&
        planner.providerId === "openai" &&
        s.attempts === 0 &&
        process.env.PROBOXAI_EMPLOYEE_OPENAI_DECISIONS === "on"
          ? catalog.models.find((m) => m.key === "openai:" + decisionsModel)
          : undefined;
      const model = fast ?? planner;
      if (!e.plannerModel && planner.providerId !== "gateway")
        await tx.projectEmployee.update({
          where: { id: e.id },
          data: catalog.defaults(),
        });
      await this.recordAttempt(tx, s, model.key);
      return { route: true, context, model, decisions: !!fast, refs };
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
        refs.length ? "Decision requested." : prompt,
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
      if (terminal)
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
        if (
          e.autoReview &&
          !s.decision &&
          !refs.some((r) => r.type === "attachment")
        )
          return this.prepareReview(tx, s, e, grants, "assignment", refs);
        if (
          e.autonomous &&
          target.sandbox !== "danger-full-access" &&
          !refs.some((r) => r.type === "attachment") &&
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
      if (e.autoReview && !refs.some((r) => r.type === "attachment"))
        return this.prepareReview(tx, s, e, grants, "task", refs);
      if (!e.autonomous || refs.some((r) => r.type === "attachment")) {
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
    const kind = s.kind === "plan" || s.kind === "chat" ? s.kind : "analysis";
    const catalog = await EmployeeModelCatalog.load(tx);
    const { planner, worker } = catalog.resolve(e);
    const model = kind === "plan" || kind === "chat" ? planner : worker;
    if (
      !model ||
      (kind !== "chat" && !e.plannerModel && (!planner || !worker))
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
    const capabilities = e.capabilities.filter((c) =>
      c === "session"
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
    await this.recordAttempt(
      tx,
      s,
      model.key,
      transcript.map((m) => m.id),
    );
    return {
      kind,
      model,
      parts,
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
                ...(s.run.message.role === "owner" && !files.length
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
          ? { currentWork: await workProgress(tx, e, focus) }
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
        step: s.kind,
        dependencies: deps.map((d) => ({
          key: d.key,
          title: d.title,
          kind: d.kind,
          ...(d.kind === "question" ? { question: d.instruction } : {}),
          result: d.result?.slice(0, d.kind === "browser" ? 8000 : 6000),
          state: d.state,
          partial:
            !!d.result &&
            d.result.length > (d.kind === "browser" ? 8000 : 6000),
          decision: d.decision,
          artifactId: d.artifactId,
        })),
        sources: sources
          .filter(
            (x) => x.type !== "memory" || !memories.some((m) => m.id === x.id),
          )
          .slice(0, 16)
          .map((x) => ({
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
      await this.settle(tx, s, current, {
        state: "done",
        result: file.name,
        sourceRefs: refsJson([
          ...refs.filter((r) => r.type !== "file" || r.id !== entry.id),
          {
            type: "file",
            id: entry.id,
            version: entry.updatedAt.toISOString(),
          },
        ]),
      });
      await notice(
        tx,
        current,
        s.run,
        "file:" + s.id,
        "File available.",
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

  private async execute(claim: Claim) {
    let usingDecisions = false;
    let routingProvider: ModelRoute["providerId"] | undefined;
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
          const current = await reviewEvidence(
            tx,
            e,
            s,
            grants,
            job.request.phase,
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
          );
        });
      } else if ("route" in job) {
        usingDecisions = job.decisions;
        routingProvider = job.model.providerId;
        const result = await this.models.decide(
          job.model,
          job.context.input,
          ac.signal,
          job.decisions,
        );
        usingDecisions = false;
        await this.fenced(claim, async (tx, s, e, grants) => {
          if (
            job.refs.length &&
            (await searchSources(tx, e, grants, { q: "" }, job.refs)).length !==
              job.refs.length
          )
            throw new ConflictException("SOURCE_CHANGED");
          await applyDecision(tx, e, s, grants, job.context, result);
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
        const output = await this.models.generate(
          job.kind,
          job.model,
          job.context,
          ac.signal,
          job.recovery,
          job.parts,
        );
        binaryRequest = false;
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
                  state: "blocked",
                  result: "REPEATED_PLAN",
                });
                return;
              }
              await tx.employeeWork.createMany({ data: rows });
              if (rows.some((row) => row.state === "denied"))
                await this.attention(tx, s, e, refused);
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
            let file;
            try {
              file = documentFile(name, body);
            } catch {
              await this.settle(tx, s, e, {
                ...usage,
                state: s.attempts === 1 ? "queued" : "blocked",
                result: "INVALID_DOCUMENT",
                dueAt: new Date(),
              });
              return;
            }
            const result = "📎 " + name;
            const receipt = await notice(
              tx,
              e,
              s.run,
              "file:" + s.id,
              "File available.",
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
                !job.refs.some((r) => r.type === "attachment")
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
            s.kind === "summary" ||
            s.kind === "chat" ||
            (s.kind === "analysis" &&
              !(await tx.employeeWork.count({
                where: {
                  runId: s.runId,
                  OR: [{ kind: "summary" }, { dependencies: { has: s.key } }],
                },
              })))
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
        if (s.kind === "route") {
          if (err instanceof EmployeeModelError)
            this.logger.warn(
              JSON.stringify({
                event: "employee_route_failure",
                messageId: s.run.messageId,
                provider: routingProvider,
                attempt: s.attempts,
                code: err.code,
                transport: err.transport,
              }),
            );
          if (usingDecisions && failure !== "MODEL_REFUSED") {
            // A distinct reservation accounts for the selected planner fallback.
            await this.settle(tx, s, e, {
              state: "queued",
              result: failure,
              dueAt: new Date(),
            });
            return;
          }
          const language = (s.target as { language: "en" | "ru" | "uz" })
            .language;
          if (
            err instanceof HttpException ||
            failure === "MODEL_REFUSED" ||
            (s.attempts >= 2 &&
              [
                "MODEL_JSON_INVALID",
                "MODEL_OUTPUT_TRUNCATED",
                "MODEL_RESPONSE_INVALID",
              ].includes(failure))
          ) {
            await notice(
              tx,
              e,
              s.run,
              "clarify",
              failure === "MODEL_REFUSED"
                ? {
                    en: "I couldn’t process this request. I haven’t changed anything.",
                    ru: "Не удалось обработать запрос. Ничего не менял.",
                    uz: "So‘rovni bajara olmadim. Hech narsani o‘zgartirmadim.",
                  }[language]
                : {
                    en: "I couldn’t work out how to handle that request. Nothing changed. Could you rephrase it or tell me what result you want?",
                    ru: "Не получилось разобраться в запросе. Ничего не менял. Переформулируйте его или уточните, какой результат вам нужен.",
                    uz: "So‘rovni qanday bajarishni tushuna olmadim. Hech narsani o‘zgartirmadim. Boshqacha yozib bera olasizmi yoki qanday natija kerakligini aytasizmi?",
                  }[language],
            );
            await this.settle(tx, s, e, { state: "done", result: failure });
            return;
          }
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
        // Keep the first short retry out of the conversation. The durable
        // queue still records the failure and honors the provider's delay.
        if (s.kind === "route" && retry && (s.attempts > 1 || after >= 30000))
          await this.routeDelay(tx, s, e, result);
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
