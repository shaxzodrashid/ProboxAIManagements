import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma, ProjectEmployee } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { SessionsService } from "../sessions/sessions.service";
import { employeeAccess, ownerOf, Tx } from "./employee-access";
import { EmployeeQueue, type Claim } from "./employee-queue";
import { fingerprint, Plan } from "./employee-contract";
import {
  createEmployeeDraft,
  createEmployeeTask,
  reviewTask,
} from "./employee-effects";
import { EmployeeModel, EmployeeModelError } from "./employee-model";
import { EmployeeModelCatalog, ModelRoute } from "./employee-model-catalog";
import { notice, refreshRun, stoppedRuns, topicContext } from "./employee-runs";
import {
  refsJson,
  searchSources,
  sourceRefs,
  SourceRef,
} from "./employee-search";
import {
  authorizedAssignment,
  assignmentExecutor,
  employeeExecutor,
  imageExecutor,
  sessionEvidence,
  sessionTarget,
} from "./employee-session-policy";
import { employeeTools } from "./employee-tools";
import { checkedMedia } from "./employee-output";
import { approveAssignment, sessionProposal } from "./employee-delegation";
import { LibraryAssets } from "../library/library-assets.service";
import { availableRevision } from "../library/library-policy";
import { designTarget, ownerLinkedDesign } from "./employee-design-review";

const include = {
  run: { include: { topic: { include: { employee: true } }, message: true } },
} as const;
type Item = Prisma.EmployeeWorkGetPayload<{ include: typeof include }>;

type Job =
  | {
      context: unknown;
      recovery: { reason: string | null; attempts: number; step: string };
      model: ModelRoute;
      kind: "plan" | "analysis";
      refs: SourceRef[];
    }
  | { session: true }
  | {
      export: true;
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
  private readonly queue: EmployeeQueue;
  private readonly aborters = new Set<AbortController>();
  constructor(
    private readonly db: PrismaService,
    private readonly models: EmployeeModel,
    private readonly sessions: SessionsService,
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
        if (
          !["plan", "question", "summary"].includes(s.kind) &&
          !e.capabilities.includes(s.kind)
        ) {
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
  ) {
    await tx.employeeWork.update({
      where: { id: s.id },
      data: { leaseUntil: null, ...data },
    });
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
  private async recordAttempt(tx: Tx, s: Item, model: string) {
    await tx.employeeRun.update({
      where: { id: s.runId },
      data: { calls: { increment: 1 }, status: "running" },
    });
    await tx.employeeWork.update({
      where: { id: s.id },
      data: { model, attempts: { increment: 1 }, result: null },
    });
  }
  private async prepare(
    tx: Tx,
    s: Item,
    e: ProjectEmployee,
    grants: Set<string>,
  ): Promise<Job | undefined> {
    const deps = await tx.employeeWork.findMany({
      where: { runId: s.runId, key: { in: s.dependencies } },
      orderBy: { key: "asc" },
    });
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
    if (s.kind === "question") {
      await this.settle(tx, s, e, { state: "review", result: s.instruction });
      await notice(
        tx,
        e,
        s.run,
        "question:" + s.id,
        refs.length ? "Decision requested." : s.instruction,
        "employee",
        refs.length ? s.id : undefined,
      );
      return;
    }
    if (s.kind === "search") {
      const hits = await searchSources(tx, e, grants, {
        q: s.instruction.slice(0, 180),
        timezone: s.run.message.timezone,
      });
      await this.settle(tx, s, e, {
        state: "done",
        sourceRefs: refsJson([
          ...new Map(
            [...refs, ...hits].map((r) => [r.type + ":" + r.id, r]),
          ).values(),
        ]),
        digest: fingerprint(refsJson(hits)),
        result: hits.length ? "SOURCE_RESULTS" : "NO_MATCH",
      });
      return;
    }
    if (s.kind === "session") {
      if (
        ![
          "sessions.create",
          "sessions.read",
          "projects.files.read",
          "projects.files.write",
        ].every((k) => grants.has(k))
      )
        throw new ForbiddenException();
      if (s.artifactId) {
        const session = await tx.proboxAiSession.findFirst({
          where: {
            id: s.artifactId,
            employeeWorkId: s.id,
            creatorId: e.ownerId,
            selectedProjectId: e.projectId,
          },
          include: { libraryBinding: true },
        });
        if (!session) throw new ConflictException("SESSION_NEEDS_VERIFICATION");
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
        if (
          session.status !== "COMPLETED" ||
          !session.libraryBinding?.checkpoint
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
        const plugin = sessionTarget(s.target).plugin;
        if (plugin) {
          const file = checkedMedia(
            session.libraryBinding.checkpoint,
            s.id,
            plugin,
          );
          if (
            authorizedAssignment(s, e) &&
            s.digest ===
              fingerprint([s.artifactId, session.libraryBinding.checkpoint]) &&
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
              sessionId: s.artifactId,
              generation: session.libraryBinding.generation,
              file,
              employee: e,
              refs,
            };
          }
        }
        if (e.autonomous) {
          const native = await sessionEvidence(tx, e, s.artifactId);
          if (
            !native ||
            native.stopConfirmation !== "LOCAL_EXIT_OBSERVED" ||
            (plugin && !grants.has("sessions.manage"))
          )
            throw new ForbiddenException();
          const digest = fingerprint([
            s.artifactId,
            session.libraryBinding.checkpoint,
          ]);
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
          digest: fingerprint([
            s.artifactId,
            session.libraryBinding.checkpoint,
          ]),
        });
        return;
      }
      const proposal = await sessionProposal(tx, e, s, grants);
      const executor = await assignmentExecutor(tx, e, proposal.tool?.tool);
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
      if (
        !authorizedAssignment(s, e) ||
        (proposal.tool && s.digest !== proposal.digest)
      ) {
        // A model cannot silently choose unrelated tasks, files or folders
        // from search results. New destinations belong to this assignment.
        const ownerText = (e.mandate + "\n" + s.run.message.text).toLowerCase();
        const { taskId, jobId, inputRevisionIds } = proposal.target;
        if (
          e.autonomous &&
          !s.decision &&
          [taskId, jobId, ...inputRevisionIds].every(
            (id) => id === "new" || ownerText.includes(id),
          )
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
          result: s.instruction,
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
    const kind = s.kind === "plan" ? "plan" : "analysis";
    const catalog = await EmployeeModelCatalog.load(tx);
    const { planner, worker } = catalog.resolve(e);
    const model = kind === "plan" ? planner : worker;
    if (!model || (!e.plannerModel && (!planner || !worker))) {
      // Keep accepted work durable during installation or key rotation. Don't
      // reserve a call, consume retry attempts, or require a manual replay.
      await this.settle(tx, s, e, {
        state: "queued",
        result: "MODEL_UNCONFIGURED",
        dueAt: new Date(Date.now() + 30000),
      });
      return;
    }
    await this.recordAttempt(tx, s, model.key);
    if (!e.plannerModel && model.providerId !== "gateway") {
      await tx.projectEmployee.update({
        where: { id: e.id },
        data: catalog.defaults(),
      });
    }
    const capabilities = e.capabilities.filter((c) =>
      c === "session"
        ? [
            "sessions.create",
            "sessions.read",
            "projects.files.read",
            "projects.files.write",
          ].every((p) => grants.has(p))
        : c === "task"
          ? grants.has("tasks.create")
          : c === "draft"
            ? grants.has("articles.create")
            : true,
    );
    const tools =
      kind === "plan" &&
      capabilities.includes("session") &&
      grants.has("sessions.manage")
        ? await employeeTools(tx, e.projectId, e.ownerId)
        : [];
    const transcript = await topicContext(tx, s.run);
    await tx.employeeWork.update({
      where: { id: s.id },
      data: { contextMessageIds: transcript.map((m) => m.id) },
    });
    if (s.run.message.replyToId) {
      const anchor = await tx.employeeMessage.findFirst({
        where: { id: s.run.message.replyToId, topicId: s.run.topicId },
        select: {
          id: true,
          resultWork: { select: { result: true, sourceRefs: true } },
        },
      });
      const quote = transcript.find((m) => m.id === anchor?.id);
      if (
        quote &&
        anchor?.resultWork?.result &&
        sourceRefs(anchor.resultWork.sourceRefs).every((ref) =>
          sources.some(
            (hit) =>
              hit.type === ref.type &&
              hit.id === ref.id &&
              hit.version === ref.version,
          ),
        )
      )
        quote.text = anchor.resultWork.result.slice(0, 6000);
    }
    return {
      kind,
      model,
      refs,
      recovery: { reason: s.result, attempts: s.attempts, step: s.kind },
      context: {
        ...(kind === "plan" && capabilities.includes("session")
          ? {
              sessionTools: tools.map(({ tool, disabled }) => ({
                tool,
                disabled,
              })),
              sessionExecutorReady: !!employeeExecutor(),
              imageExecutorReady:
                !!imageExecutor(worker) &&
                tools.some((t) => t.tool === "image-editor"),
              sessionTargetSchema: {
                taskId: "owner-managed task UUID",
                jobId: "managed job UUID",
                inputRevisionIds: [
                  "owner-approved immutable file revision UUID",
                ],
                plugin: "optional exact sessionTools tool name",
              },
              sessionInstructions:
                "Use a session step with target for actual files. Use image-editor to compose, inspect and export a PNG, video to export an MP4. Include the full brief in the instruction. Use only listed tools. The managed image editor supports local composition without provider credentials. Sessions queue during executor outages. Use [] without inputs. Use only IDs supplied by the owner. " +
                (capabilities.includes("task")
                  ? 'For media without existing IDs use taskId:"new", jobId:"new". The owner can authorize a dedicated task and output folder together.'
                  : "Ask for missing task or job IDs."),
            }
          : {}),
        ...(kind === "plan" && capabilities.includes("design_review")
          ? {
              designReviewInstructions:
                "For design_review use target {url} with the owner's exact versioned Figma frame link. The owner reviews it and the broker records the decision; do not claim Figma was changed.",
            }
          : {}),
        name: e.name,
        mandate: e.mandate,
        autonomous: e.autonomous,
        capabilities,
        now: new Date().toISOString(),
        timezone: s.run.message.timezone,
        revision: s.run.revision,
        message: s.run.message.text,
        topic: transcript,
        instruction: s.instruction,
        step: s.kind,
        dependencies: deps.map((d) => ({
          key: d.key,
          title: d.title,
          result: d.result?.slice(0, 2400),
          artifactId: d.artifactId,
        })),
        sources: sources.map((x) => ({
          type: x.type,
          at: x.at,
          id: x.id,
          version: x.version,
          title: x.title,
          excerpt: x.excerpt,
        })),
      },
    };
  }
  private async exportMedia(claim: Claim, job: Extract<Job, { export: true }>) {
    const { employee: e, sessionId, file, generation, refs } = job;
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
    );
    if (selected.sha256 !== file.sha256 || selected.size !== file.size)
      throw new ConflictException("SESSION_NEEDS_VERIFICATION");
    const saved = await this.assets.save(
      e.ownerId,
      e.projectId,
      selected.id,
      async (tx, intent) => {
        // Library scope holds the workspace share lock until commit. Check the
        // exact lease again after object storage I/O, before publishing a revision.
        const current = await tx.employeeWork.findFirst({
          where: {
            id: claim.id,
            fence: claim.fence,
            state: "leased",
            leaseUntil: { gt: new Date() },
            artifactId: sessionId,
            run: {
              status: { notIn: stoppedRuns },
              policyRevision: e.revision,
              topic: {
                employee: { id: e.id, revision: e.revision, paused: false },
              },
            },
          },
        });
        if (
          !current ||
          !authorizedAssignment(current, e) ||
          intent.sessionId !== sessionId ||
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
      },
    );
    if (!saved.revisionId)
      throw new ConflictException("SESSION_NEEDS_VERIFICATION");
    const revisionId = saved.revisionId;
    await this.fenced(claim, async (tx, s, current) => {
      const revision = await availableRevision(tx, e.projectId, revisionId);
      if (revision.sessionId !== sessionId || revision.sha256 !== file.sha256)
        throw new ConflictException("SESSION_NEEDS_VERIFICATION");
      const entry = await tx.libraryEntry.findUniqueOrThrow({
        where: { id: revision.entryId },
      });
      await this.settle(tx, s, current, {
        state: "done",
        result: file.name,
        sourceRefs: refsJson([
          ...refs,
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
    });
  }

  private async execute(claim: Claim) {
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
      if ("export" in job) {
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
        const output = await this.models.generate(
          job.kind,
          job.model,
          job.context,
          ac.signal,
          job.recovery,
        );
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
              const rows: Prisma.EmployeeWorkCreateManyInput[] = plan.steps.map(
                (p) => {
                  const denied =
                    p.kind !== "question" && !e.capabilities.includes(p.kind);
                  return {
                    runId: s.runId,
                    ...p,
                    sourceRefs: refsJson(job.refs),
                    target: p.target ? { ...p.target } : undefined,
                    state: denied ? "denied" : "queued",
                    result: denied ? refused : null,
                  };
                },
              );
              if (plan.steps.length > 1 || plan.steps[0]?.kind === "search")
                rows.push({
                  runId: s.runId,
                  key: "_delivery",
                  kind: "summary",
                  title: "Integrated result",
                  instruction:
                    "Synthesize the deliverables and decisions. Identify what was actually verified and any remaining limitations.",
                  dependencies: plan.steps.map((p) => p.key),
                });
              await tx.employeeWork.createMany({ data: rows });
            }
            await this.settle(tx, s, e, {
              ...usage,
              state: "done",
              result: "answer" in plan && job.refs.length ? plan.answer : null,
            });
            return;
          }
          const body = output.value as string;
          if (s.kind === "task") {
            if (!grants.has("tasks.create")) throw new ForbiddenException();
            await this.settle(tx, s, e, {
              ...usage,
              state: e.autonomous ? "queued" : "review",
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
                    ...job.refs,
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
            (s.kind === "analysis" &&
              !(await tx.employeeWork.count({
                where: { runId: s.runId, kind: "summary" },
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
