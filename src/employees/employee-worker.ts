import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Prisma, ProjectEmployee } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { SessionsService } from "../sessions/sessions.service";
import { employeeAccess, ownerOf, Tx } from "./employee-access";
import { fingerprint, Plan } from "./employee-contract";
import {
  createEmployeeDraft,
  createEmployeeTask,
  reviewTask,
} from "./employee-effects";
import { EmployeeModel, EmployeeModelError } from "./employee-model";
import { EmployeeModelCatalog, ModelRoute } from "./employee-model-catalog";
import {
  admit,
  notice,
  refreshRun,
  stoppedRuns,
  topicContext,
} from "./employee-runs";
import {
  refsJson,
  searchSources,
  sourceRefs,
  SourceRef,
} from "./employee-search";
import { employeeExecutor } from "./employee-session-policy";
import { designTarget, ownerLinkedDesign } from "./employee-design-review";

const include = {
  run: { include: { topic: { include: { employee: true } }, message: true } },
} as const;
type Item = Prisma.EmployeeWorkGetPayload<{ include: typeof include }>;
type Claim = { id: string; fence: number; workspaceId: string };
type Job =
  | {
      context: unknown;
      model: ModelRoute;
      kind: "plan" | "analysis";
      refs: SourceRef[];
    }
  | { session: true };
const refused = "CAPABILITY_NOT_DELEGATED";
const logger = new Logger("ProjectEmployee");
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
  private timer?: NodeJS.Timeout;
  private slots = 0;
  private waking = false;
  private closing = false;
  private readonly aborters = new Set<AbortController>();
  constructor(
    private readonly db: PrismaService,
    private readonly models: EmployeeModel,
    private readonly sessions: SessionsService,
  ) {}
  onModuleInit() {
    if (
      process.env.PROBOXAI_EMPLOYEE_WORKER === "off" ||
      process.env.NODE_ENV === "test"
    )
      return;
    this.timer = setInterval(() => {
      void this.tick().catch(() =>
        logger.warn("Employee queue temporarily unavailable"),
      );
    }, 2000);
    this.timer.unref();
  }
  keepAlive() {
    if (!this.timer) throw new Error("Employee worker is disabled");
    this.timer.ref();
  }
  onModuleDestroy() {
    this.closing = true;
    clearInterval(this.timer);
    for (const a of this.aborters) a.abort();
  }
  async tick() {
    if (this.closing) return;
    if (!this.waking) {
      this.waking = true;
      try {
        await this.wakeSchedule();
        await this.reconcileStops();
      } finally {
        this.waking = false;
      }
    }
    const capacity = 3 - this.slots;
    this.slots += capacity;
    await Promise.all(
      Array.from({ length: capacity }, async () => {
        try {
          await this.one();
        } finally {
          this.slots--;
        }
      }),
    );
  }
  private async wakeSchedule() {
    // Coalesce missed occurrences while a previous run of this schedule still
    // needs attention. A broken key must not fill all 40 open initiative slots.
    const [candidate] = await this.db.$queryRaw<
      { id: string; workspaceId: string; nextAt: Date }[]
    >`
      SELECT s.id,e."workspaceId",s."nextAt"
      FROM "EmployeeSchedule" s JOIN "ProjectEmployee" e ON e.id=s."employeeId"
      WHERE s.enabled AND NOT e.paused AND s."nextAt" <= clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM "EmployeeMessage" m JOIN "EmployeeRun" r ON r."messageId"=m.id
          WHERE m.role='schedule' AND starts_with(m."requestKey",e.id||':schedule:'||s.id||':')
            AND r.status NOT IN ('completed','cancelled','superseded')
        )
        AND (SELECT count(*) FROM "EmployeeRun" r JOIN "EmployeeTopic" t ON t.id=r."topicId"
          WHERE t."employeeId"=e.id AND r.status NOT IN ('completed','cancelled','superseded','stopping','needs_verification')) < 40
      ORDER BY s."nextAt",s.id LIMIT 1`;
    if (!candidate) return;
    await this.db.$transaction(async (tx) => {
      await lockWorkspace(tx, candidate.workspaceId);
      const s = await tx.employeeSchedule.findUnique({
        where: { id: candidate.id },
        include: { employee: true },
      });
      const now = Date.now();
      if (
        !s ||
        !s.enabled ||
        s.employee.paused ||
        s.nextAt.getTime() > now ||
        s.nextAt.getTime() !== candidate.nextAt.getTime()
      )
        return;
      try {
        await employeeAccess(
          tx,
          ownerOf(s.employee),
          s.employee.projectId,
          true,
        );
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        await tx.employeeSchedule.update({
          where: { id: s.id },
          data: { enabled: false },
        });
        return;
      }
      await admit(
        tx,
        s.employee,
        { requestId: s.id, text: s.brief, timezone: s.timezone },
        "schedule",
        "schedule:" + s.id + ":" + s.nextAt.toISOString(),
      );
      const period = (s.intervalMinutes ?? 0) * 60000;
      await tx.employeeSchedule.update({
        where: { id: s.id },
        data: period
          ? {
              nextAt: new Date(
                s.nextAt.getTime() +
                  (1 + Math.floor((now - s.nextAt.getTime()) / period)) *
                    period,
              ),
            }
          : { enabled: false },
      });
    });
  }
  private async reconcileStops() {
    const runs = await this.db.employeeRun.findMany({
      where: { status: "stopping" },
      orderBy: { updatedAt: "asc" },
      take: 20,
      select: {
        id: true,
        work: {
          where: { kind: "session", artifactId: { not: null } },
          select: { artifactId: true },
        },
      },
    });
    for (const r of runs) {
      const ids = r.work.map((w) => w.artifactId!);
      const children = await this.db.proboxAiSession.findMany({
        where: { id: { in: ids } },
        select: { status: true, stopConfirmation: true },
      });
      if (children.some((s) => ["RUNNING", "QUEUED"].includes(s.status)))
        continue;
      const confirmed =
        children.length === ids.length &&
        children.every((s) =>
          ["LOCAL_EXIT_OBSERVED", "NOT_STARTED"].includes(s.stopConfirmation),
        );
      await this.db.employeeRun.updateMany({
        where: { id: r.id, status: "stopping" },
        data: { status: confirmed ? "cancelled" : "needs_verification" },
      });
    }
  }
  private async claim(): Promise<Claim | null> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; workspaceId: string }[]
      >`SELECT w.id,e."workspaceId" FROM "EmployeeWork" w JOIN "EmployeeRun" r ON r.id=w."runId" JOIN "EmployeeTopic" t ON t.id=r."topicId" JOIN "ProjectEmployee" e ON e.id=t."employeeId"
        WHERE NOT e.paused AND r.status NOT IN ('completed','cancelled','superseded','stopping','needs_verification') AND r."policyRevision"=e.revision
        AND ((w.state='queued' AND w."dueAt"<=clock_timestamp()) OR (w.state='leased' AND w."leaseUntil"<=clock_timestamp()))
        AND NOT EXISTS (SELECT 1 FROM unnest(w.dependencies) k WHERE NOT EXISTS (SELECT 1 FROM "EmployeeWork" d WHERE d."runId"=r.id AND d.key=k AND d.state='done'))
        ORDER BY w."dueAt", w."createdAt", w.id FOR UPDATE OF w SKIP LOCKED LIMIT 1`;
      if (!rows[0]) return null;
      const [c] = rows;
      const [lease] = await tx.$queryRaw<
        { fence: number }[]
      >`UPDATE "EmployeeWork" SET state='leased',fence=fence+1,"leaseUntil"=clock_timestamp()+interval '45 seconds',"updatedAt"=clock_timestamp() WHERE id=${c.id} RETURNING fence`;
      return { ...c, fence: lease!.fence };
    });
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
    await refreshRun(tx, e, s.run);
  }
  private async reserve(tx: Tx, s: Item, e: ProjectEmployee, model: string) {
    const day = new Date().toISOString().slice(0, 10),
      used = e.budgetDay === day ? e.spentToday : 0;
    const cap = Number(
      process.env.PROBOXAI_EMPLOYEE_WORKSPACE_DAILY_CALLS ?? 1000,
    );
    const key = { workspaceId: e.workspaceId, day };
    const workspace = await tx.employeeWorkspaceBudget.findUnique({
      where: { workspaceId_day: key },
    });
    if (
      !Number.isSafeInteger(cap) ||
      cap < 1 ||
      s.run.calls >= Math.min(s.run.limit, e.maxCalls)
    ) {
      await this.settle(tx, s, e, {
        state: "blocked",
        result: "CALL_BUDGET_EXHAUSTED",
      });
      return false;
    }
    if ((workspace?.reserved ?? 0) >= cap || used >= e.dailyCalls) {
      // A daily ceiling recovers on its own. A per-initiative ceiling above
      // needs an explicit decision and must survive a change of UTC date.
      await this.settle(tx, s, e, {
        state: "queued",
        result: "DAILY_BUDGET_EXHAUSTED",
        dueAt: new Date(Date.parse(day + "T00:00:00Z") + 86400000),
      });
      return false;
    }
    await tx.employeeWorkspaceBudget.upsert({
      where: { workspaceId_day: key },
      create: { ...key, reserved: 1 },
      update: { reserved: { increment: 1 } },
    });
    await tx.projectEmployee.update({
      where: { id: e.id },
      data: { budgetDay: day, spentToday: used + 1 },
    });
    await tx.employeeRun.update({
      where: { id: s.runId },
      data: { calls: { increment: 1 }, status: "running" },
    });
    await tx.employeeWork.update({
      where: { id: s.id },
      data: { model, attempts: { increment: 1 }, result: null },
    });
    return true;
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
      if (!employeeExecutor())
        throw new ConflictException("EMPLOYEE_EXECUTOR_UNAVAILABLE");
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
        if (
          session.status !== "COMPLETED" ||
          !session.libraryBinding?.checkpoint
        )
          throw new ConflictException("SESSION_NEEDS_VERIFICATION");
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
      if (s.decision !== "approve") {
        await this.settle(tx, s, e, {
          state: "review",
          digest: fingerprint([s.target, s.instruction]),
          result: s.instruction,
        });
        return;
      }
      if (await this.reserve(tx, s, e, employeeExecutor()!.model))
        return { session: true };
      return;
    }
    if (
      (s.kind === "task" && !grants.has("tasks.create")) ||
      (s.kind === "draft" && !grants.has("articles.create"))
    )
      throw new ForbiddenException();
    if (s.kind === "task" && s.decision === "approve" && s.result) {
      const id = await createEmployeeTask(tx, e, s, s.result);
      await this.settle(tx, s, e, {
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
    if (!(await this.reserve(tx, s, e, model.key))) return;
    if (!e.plannerModel && model.providerId !== "gateway") {
      await tx.projectEmployee.update({
        where: { id: e.id },
        data: catalog.defaults(),
      });
    }
    const capabilities = e.capabilities.filter((c) =>
      c === "session"
        ? !!employeeExecutor() &&
          [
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
      context: {
        ...(kind === "plan" && capabilities.includes("session")
          ? {
              sessionTargetSchema: {
                taskId: "existing project task UUID",
                jobId: "existing managed job UUID",
                inputRevisionIds: ["approved immutable file revision UUID"],
              },
              sessionInstructions:
                "For a session supply this target field, only with IDs established by the owner. Ask a question if IDs are missing.",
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
        capabilities,
        remainingCalls: Math.max(
          0,
          Math.min(s.run.limit, e.maxCalls) - s.run.calls - 1,
        ),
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
  async one() {
    const claim = await this.claim();
    if (!claim) return false;
    let submittingSession = false;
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
      if ("session" in job) {
        submittingSession = true;
        await this.sessions.startEmployeeSession(claim.id, claim.fence);
        await this.fenced(claim, (tx, s, e) =>
          this.settle(tx, s, e, {
            state: "queued",
            dueAt: new Date(Date.now() + 3000),
          }),
        );
      } else {
        const output = await this.models.generate(
          job.kind,
          job.model,
          job.context,
          ac.signal,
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
              for (const p of plan.steps) {
                const denied =
                  p.kind !== "question" && !e.capabilities.includes(p.kind);
                await tx.employeeWork.create({
                  data: {
                    runId: s.runId,
                    ...p,
                    sourceRefs: refsJson(job.refs),
                    target: p.target ? { ...p.target } : undefined,
                    state: denied ? "denied" : "queued",
                    result: denied ? refused : null,
                  },
                });
              }
              if (plan.steps.length > 1 || plan.steps[0]?.kind === "search")
                await tx.employeeWork.create({
                  data: {
                    runId: s.runId,
                    key: "_delivery",
                    kind: "summary",
                    title: "Integrated result",
                    instruction:
                      "Synthesize the deliverables and decisions. Identify what was actually verified and any remaining limitations.",
                    dependencies: plan.steps.map((p) => p.key),
                  },
                });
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
              state: "review",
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
        const retry =
          err instanceof EmployeeModelError && err.retryable && s.attempts < 3;
        await this.settle(tx, s, e, {
          state: retry ? "queued" : "blocked",
          result:
            s.artifactId && s.kind === "session"
              ? "SESSION_NEEDS_VERIFICATION"
              : safeFailure(err),
          dueAt: new Date(
            Date.now() +
              Math.max(
                err instanceof EmployeeModelError ? err.retryAfterMs : 0,
                Math.min(60000, 2000 * 2 ** s.attempts),
              ),
          ),
        });
      });
    } finally {
      clearInterval(heartbeat);
      this.aborters.delete(ac);
    }
    return true;
  }
}
