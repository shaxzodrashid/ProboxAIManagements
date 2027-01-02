import { HttpException, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf } from "./employee-access";
import { EmployeeWakeup } from "./employee-wakeup";
import { admit } from "./employee-runs";
import {
  notifyAgentOwner,
  notifyScheduleDelay,
} from "./employee-notifications";
import { sourceRefs } from "./employee-search";
import { nextOccurrence } from "./employee-calendar";
import { checkTasks, taskFilter } from "./employee-task-check";
import type { Language } from "./employee-chat";

export type Claim = { id: string; fence: number; workspaceId: string };
type DueSchedule = {
  id: string;
  workspaceId: string;
  nextAt: Date;
  failureCount: number;
};
type Slot = "route" | "chat" | "work";
const logger = new Logger("EmployeeQueue");

// Scheduling and lease ownership are independent of model and tool execution.
export class EmployeeQueue {
  private timer?: NodeJS.Timeout;
  private slots = { route: 0, chat: 0, work: 0 };
  private readonly lane = (() => {
    const lane = process.env.PROBOXAI_EMPLOYEE_LANE ?? "both";
    if (!["work", "chat", "both"].includes(lane))
      throw new Error("Invalid employee worker lane");
    return lane;
  })();
  private readonly chatConcurrency = (() => {
    const n = Number(process.env.PROBOXAI_EMPLOYEE_CHAT_CONCURRENCY);
    return Number.isSafeInteger(n) && n > 0 ? n : 2;
  })();
  private readonly routeConcurrency = (() => {
    const n = Number(process.env.PROBOXAI_EMPLOYEE_ROUTE_CONCURRENCY);
    return Number.isSafeInteger(n) && n > 0 ? n : 2;
  })();
  private readonly claiming = new Set<Slot>();
  private readonly requested = new Set<Slot>();
  private scheduled = false;
  private readonly notifications = new EmployeeWakeup(() => this.signal());
  private readonly concurrency = (() => {
    const n = Number(process.env.PROBOXAI_EMPLOYEE_CONCURRENCY);
    return Number.isSafeInteger(n) && n > 0 ? n : 4;
  })();
  private maintenance?: Promise<boolean>;
  private closing = false;
  private reviewing?: Promise<void>;
  private explaining?: Promise<void>;

  constructor(
    private readonly db: PrismaService,
    private readonly execute: (claim: Claim) => Promise<boolean>,
    private readonly reviewProgress?: () => Promise<boolean>,
    private readonly explainIssue?: () => Promise<boolean>,
  ) {}
  start() {
    if (
      process.env.PROBOXAI_EMPLOYEE_WORKER === "off" ||
      process.env.NODE_ENV === "test"
    )
      return;
    void this.notifications.listen();
    this.timer = setInterval(() => this.sweep(), 2000);
    this.timer.unref();
    this.sweep();
  }
  keepAlive() {
    if (!this.timer) throw new Error("Employee worker is disabled");
    this.timer.ref();
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.notifications.close();
    await Promise.allSettled([
      this.reviewing,
      this.maintenance,
      this.explaining,
    ]);
  }
  private sweep() {
    if (
      !this.closing &&
      this.lane !== "work" &&
      !this.explaining &&
      this.explainIssue
    ) {
      this.explaining = this.explainIssue()
        .then(() => undefined)
        .catch(() => logger.warn("Agent issue explanation unavailable"))
        .finally(() => {
          this.explaining = undefined;
        });
    }
    void this.tick().catch(() =>
      logger.warn("Employee queue temporarily unavailable"),
    );
  }
  private signal() {
    if (!this.timer || this.closing || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      void this.dispatch().catch(() =>
        logger.warn("Employee dispatch temporarily unavailable"),
      );
    });
  }
  async tick() {
    if (this.closing) return;
    // Never make route/chat claims wait for schedule or Session maintenance.
    // A second dispatch picks up newly admitted work in the same tick.
    let sweep: Promise<boolean> | undefined;
    if (!this.maintenance && this.lane !== "chat") {
      sweep = this.maintenance = Promise.allSettled([
        this.wakeSchedules(),
        this.reconcileStops(),
      ])
        .then((results) => {
          if (results.some((result) => result.status === "rejected"))
            logger.warn("Project agent maintenance will retry next sweep");
          return results[0].status === "fulfilled" && !!results[0].value;
        })
        .finally(() => {
          this.maintenance = undefined;
        });
    }
    // Progress checks have their own slot. A long Session must never occupy
    // the only worker that can ask whether the owner needs an update.
    if (
      this.lane !== "chat" &&
      !this.reviewing &&
      this.reviewProgress &&
      !this.closing
    ) {
      this.reviewing = this.reviewProgress()
        .then(() => undefined)
        .catch(() =>
          logger.warn("Skipping an optional project agent progress review"),
        )
        .finally(() => {
          this.reviewing = undefined;
        });
    }
    await Promise.all([
      this.dispatch(),
      sweep?.then((due) => (due ? this.dispatch() : undefined)),
    ]);
  }
  private async dispatch() {
    if (this.closing) return;
    // A slow work claim must not retain already leased chat rows in memory
    // or prevent a second notification from claiming more conversation work.
    await Promise.all([
      this.dispatchLane("route", this.routeConcurrency),
      this.dispatchLane("chat", this.chatConcurrency),
      this.dispatchLane("work", this.concurrency),
    ]);
  }
  private async dispatchLane(lane: Slot, capacity: number) {
    if (
      this.closing ||
      (this.lane !== "both" && this.lane !== (lane === "route" ? "chat" : lane))
    )
      return;
    if (this.claiming.has(lane)) {
      this.requested.add(lane);
      return;
    }
    const free = capacity - this.slots[lane];
    if (free <= 0) return;
    this.claiming.add(lane);
    let claims: Claim[];
    try {
      claims = await this.claim(free, lane);
      this.slots[lane] += claims.length;
    } finally {
      this.claiming.delete(lane);
      if (this.requested.delete(lane) && this.timer && !this.closing)
        setImmediate(
          () =>
            void this.dispatchLane(lane, capacity).catch(() =>
              logger.warn("One employee lane is temporarily unavailable"),
            ),
        );
    }
    await Promise.all(
      claims.map(async (claim) => {
        try {
          if (!this.closing) await this.execute(claim);
        } finally {
          this.slots[lane]--;
          // Release each slot independently, including when a sibling is slow.
          this.signal();
        }
      }),
    );
  }
  private async wakeSchedules() {
    // Coalesce missed occurrences, never duplicate the same schedule's live run.
    const candidates = await this.db.$queryRaw<DueSchedule[]>`
      SELECT s.id,e."workspaceId",s."nextAt",s."failureCount"
      FROM "EmployeeSchedule" s JOIN "ProjectEmployee" e ON e.id=s."employeeId"
      WHERE s.enabled AND NOT e.paused AND s."nextAt" <= statement_timestamp()
        AND (s."retryAt" IS NULL OR s."retryAt" <= statement_timestamp())
        AND NOT EXISTS (
          SELECT 1 FROM "EmployeeMessage" m JOIN "EmployeeRun" r ON r."messageId"=m.id
          WHERE m.role='schedule' AND split_part(m."requestKey",':',3)=s.id
            AND r.status IN ('queued','running','stopping','waiting','blocked','needs_verification')
        )
      ORDER BY s."nextAt",s.id LIMIT 50`;
    // Each occurrence gets its own short transaction. Failures in one
    // workspace cannot starve already due work in another.
    for (const candidate of candidates) {
      if (this.closing) return;
      try {
        await this.admitSchedule(candidate);
      } catch {
        // The receipt and baseline rolled back together. Keep the original
        // occurrence key, and compete only for this failed generation.
        const failedAt = new Date();
        const delay = Math.min(
          900000,
          30000 * 2 ** Math.min(candidate.failureCount, 5),
        );
        await this.db
          .$transaction(async (tx) => {
            const changed = await tx.employeeSchedule.updateMany({
              where: {
                id: candidate.id,
                enabled: true,
                nextAt: candidate.nextAt,
                failureCount: candidate.failureCount,
                employee: { workspaceId: candidate.workspaceId, paused: false },
              },
              data: {
                failedAt,
                retryAt: new Date(+failedAt + delay),
                failureCount: { increment: 1 },
              },
            });
            // No run exists when admission rolls back. Record one independent
            // private receipt without advancing the schedule or watch baseline.
            if (!changed.count || candidate.failureCount) return;
            const schedule = await tx.employeeSchedule.findUniqueOrThrow({
              where: { id: candidate.id },
              include: { employee: true },
            });
            await notifyScheduleDelay(tx, schedule.employee, schedule);
          })
          .catch(() =>
            logger.warn("Employee schedule retry could not be recorded"),
          );
        logger.warn("Employee schedule will be checked again");
      }
    }
    return candidates.length;
  }
  private async admitSchedule(candidate: DueSchedule) {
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
        s.failureCount !== candidate.failureCount ||
        (s.retryAt && s.retryAt.getTime() > now) ||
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
      if (
        (s.until && s.until.getTime() < now) ||
        s.remaining === 0 ||
        (s.watch && !s.employee.capabilities.includes("search"))
      ) {
        await tx.employeeSchedule.update({
          where: { id: s.id },
          data: { enabled: false },
        });
        return;
      }
      // Compare and advance the baseline with the receipt under the same
      // workspace lock. A failed or racing check cannot swallow an update.
      const language = s.language as Language;
      const filter = s.watch ? taskFilter(s.watch) : null;
      const last =
        filter && s.lastRunId && s.matchCount !== null
          ? await tx.employeeWork.findFirst({
              where: {
                runId: s.lastRunId,
                kind: "task_check",
                key: "_tasks",
                run: { topic: { employeeId: s.employeeId } },
              },
              select: { sourceRefs: true },
            })
          : null;
      const report = filter
        ? await checkTasks(
            tx,
            s.employee,
            filter,
            language,
            s.timezone,
            new Date(now),
            last && s.matchCount !== null
              ? { total: s.matchCount, refs: sourceRefs(last.sourceRefs) }
              : undefined,
          )
        : null;
      const quiet = report !== null && s.watchDigest === report.digest;
      const receipt = quiet
        ? null
        : await admit(
            tx,
            s.employee,
            { requestId: s.id, text: s.brief, timezone: s.timezone, language },
            {
              occurrenceKey: "schedule:" + s.id + ":" + s.nextAt.toISOString(),
              schedule: s,
              checked: filter && report ? { filter, report } : undefined,
            },
          );
      const nextAt = nextOccurrence(s, new Date(now));
      await tx.employeeSchedule.update({
        where: { id: s.id },
        data: {
          failureCount: 0,
          failedAt: null,
          retryAt: null,
          ...(receipt ? { lastRunId: receipt.runId, lastAt: s.nextAt } : {}),
          ...(report
            ? {
                checkedAt: new Date(now),
                watchDigest: report.digest,
                matchCount: report.total,
                quietChecks: quiet ? { increment: 1 } : 0,
              }
            : {}),
          remaining: s.remaining === null ? null : s.remaining - 1,
          ...(nextAt ? { nextAt } : { enabled: false }),
        },
      });
    });
  }
  private async reconcileStops() {
    const runs = await this.db.employeeRun.findMany({
      where: { status: "stopping" },
      orderBy: { updatedAt: "asc" },
      take: 20,
      include: {
        topic: { include: { employee: true } },
        message: { select: { language: true } },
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
      await this.db.$transaction(async (tx) => {
        const changed = await tx.employeeRun.updateMany({
          where: { id: r.id, status: "stopping" },
          data: { status: confirmed ? "cancelled" : "needs_verification" },
        });
        if (confirmed || !changed.count) return;
        await notifyAgentOwner(tx, r.topic.employee, r, "agent.verification");
      });
    }
  }
  private claim(capacity: number, lane: Slot) {
    return this.db.$queryRaw<Claim[]>`
      WITH ready AS (
        SELECT w.id,e."workspaceId"
        FROM "EmployeeWork" w JOIN "EmployeeRun" r ON r.id=w."runId"
        JOIN "EmployeeTopic" t ON t.id=r."topicId"
        JOIN "ProjectEmployee" e ON e.id=t."employeeId"
        WHERE NOT e.paused AND r.status NOT IN ('completed','cancelled','superseded','stopping','needs_verification')
          AND r."policyRevision"=e.revision
          AND r.lane=${lane === "route" ? "chat" : lane} AND (w.kind='chat')=${lane === "chat"} AND (w.kind='route')=${lane === "route"}
          -- Interpret rapid follow-ups in owner order even across worker replicas.
          -- Independent assignments and plain chat never wait for work to finish.
          AND (w.kind<>'route' OR NOT EXISTS (
            SELECT 1 FROM "EmployeeWork" earlier JOIN "EmployeeRun" parent ON parent.id=earlier."runId"
            JOIN "EmployeeTopic" topic ON topic.id=parent."topicId"
            JOIN "EmployeeMessage" previous ON previous.id=parent."messageId"
            WHERE earlier.kind='route' AND earlier.state IN ('queued','leased')
              AND topic."employeeId"=e.id AND parent.lane='chat'
              AND parent.status IN ('queued','running')
              AND (earlier.state='leased' OR earlier."dueAt"<=statement_timestamp())
              AND previous.sequence < (SELECT sequence FROM "EmployeeMessage" WHERE id=r."messageId")
          ))
          AND ((w.state='queued' AND w."dueAt"<=statement_timestamp())
            OR (w.state='leased' AND w."leaseUntil"<=statement_timestamp()))
          -- A quoted instruction might retract an effect. Preserve it
          -- through cooldowns and blocked retries without leasing the
          -- original assignment on a timer. Recheck all quotes at dispatch.
          AND (w."heldForReplyId" IS NULL OR NOT EXISTS (
            SELECT 1 FROM "EmployeeWork" reply JOIN "EmployeeRun" turn ON turn.id=reply."runId"
            WHERE reply.id=w."heldForReplyId" AND turn.lane='chat'
              AND turn."policyRevision"=r."policyRevision"
              AND turn.status NOT IN ('cancelled','superseded','completed','stopping')
              AND reply.kind='route' AND reply.state IN ('queued','leased','blocked')
          ))
          -- The Session runner owns its lease. Its terminal transaction wakes
          -- the work item. Checking durable status also covers a lost NOTIFY
          -- or a finish racing the parent handing back its launch lease.
          AND NOT EXISTS (
            SELECT 1 FROM "ProboxAiSession" child
            WHERE w.kind='session' AND w.state='queued'
              AND child.id=w."artifactId" AND child."employeeWorkId"=w.id
              AND child.status IN ('QUEUED','RUNNING')
          )
          AND NOT EXISTS (SELECT 1 FROM unnest(w.dependencies) k WHERE NOT EXISTS
            (SELECT 1 FROM "EmployeeWork" d WHERE d."runId"=r.id AND d.key=k AND d.state='done'))
        ORDER BY w."dueAt",w."createdAt",w.id LIMIT ${capacity} FOR UPDATE OF w SKIP LOCKED
      )
      UPDATE "EmployeeWork" w SET state='leased',fence=fence+1,"heldForReplyId"=NULL,
        "leaseUntil"=clock_timestamp()+interval '45 seconds',"updatedAt"=clock_timestamp()
      FROM ready WHERE ready.id=w.id RETURNING w.id,w.fence,ready."workspaceId"`;
  }

  async one() {
    if (this.lane !== "work") {
      const [route] = await this.claim(1, "route");
      if (route) return this.execute(route);
      const [chat] = await this.claim(1, "chat");
      if (chat) return this.execute(chat);
    }
    if (this.lane === "chat") return false;
    const [work] = await this.claim(1, "work");
    return work ? this.execute(work) : false;
  }
}
