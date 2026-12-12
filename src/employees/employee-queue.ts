import { HttpException, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { employeeAccess, ownerOf } from "./employee-access";
import { EmployeeWakeup } from "./employee-wakeup";
import { admit } from "./employee-runs";

export type Claim = { id: string; fence: number; workspaceId: string };
const logger = new Logger("EmployeeQueue");

// Scheduling and lease ownership are independent of model and tool execution.
export class EmployeeQueue {
  private timer?: NodeJS.Timeout;
  private slots = 0;
  private claiming = false;
  private requested = false;
  private scheduled = false;
  private readonly notifications = new EmployeeWakeup(() => this.signal());
  private readonly concurrency = (() => {
    const n = Number(process.env.PROBOXAI_EMPLOYEE_CONCURRENCY);
    return Number.isSafeInteger(n) && n > 0 ? n : 4;
  })();
  private waking = false;
  private closing = false;

  constructor(
    private readonly db: PrismaService,
    private readonly execute: (claim: Claim) => Promise<boolean>,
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
  }
  private sweep() {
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
    if (!this.waking) {
      this.waking = true;
      try {
        await Promise.all([this.wakeSchedules(), this.reconcileStops()]);
      } finally {
        this.waking = false;
      }
    }
    await this.dispatch();
  }
  private async dispatch() {
    if (this.closing) return;
    if (this.claiming) {
      this.requested = true;
      return;
    }
    if (this.slots >= this.concurrency) return;
    this.claiming = true;
    let claims: Claim[];
    try {
      claims = await this.claim(this.concurrency - this.slots);
      this.slots += claims.length;
    } finally {
      this.claiming = false;
      if (this.requested) {
        this.requested = false;
        this.signal();
      }
    }
    await Promise.all(
      claims.map(async (claim) => {
        try {
          if (!this.closing) await this.execute(claim);
        } finally {
          this.slots--;
          // Release each slot independently, including when a sibling is slow.
          this.signal();
        }
      }),
    );
  }
  private async wakeSchedules() {
    // Coalesce missed occurrences, never duplicate the same schedule's live run.
    const candidates = await this.db.$queryRaw<
      { id: string; workspaceId: string; nextAt: Date }[]
    >`
      SELECT s.id,e."workspaceId",s."nextAt"
      FROM "EmployeeSchedule" s JOIN "ProjectEmployee" e ON e.id=s."employeeId"
      WHERE s.enabled AND NOT e.paused AND s."nextAt" <= statement_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM "EmployeeMessage" m JOIN "EmployeeRun" r ON r."messageId"=m.id
          WHERE m.role='schedule' AND split_part(m."requestKey",':',3)=s.id
            AND r.status IN ('queued','running','stopping')
        )
      ORDER BY s."nextAt",s.id LIMIT 50`;
    // Each occurrence gets its own short transaction. Failures in one
    // workspace cannot starve already due work in another.
    for (const candidate of candidates) {
      if (this.closing) return;
      await this.admitSchedule(candidate).catch(() =>
        logger.warn("Employee schedule will be checked again"),
      );
    }
  }
  private async admitSchedule(candidate: {
    id: string;
    workspaceId: string;
    nextAt: Date;
  }) {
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
  private claim(capacity: number) {
    return this.db.$queryRaw<Claim[]>`
      WITH ready AS (
        SELECT w.id,e."workspaceId"
        FROM "EmployeeWork" w JOIN "EmployeeRun" r ON r.id=w."runId"
        JOIN "EmployeeTopic" t ON t.id=r."topicId"
        JOIN "ProjectEmployee" e ON e.id=t."employeeId"
        WHERE NOT e.paused AND r.status NOT IN ('completed','cancelled','superseded','stopping','needs_verification')
          AND r."policyRevision"=e.revision
          AND ((w.state='queued' AND w."dueAt"<=statement_timestamp())
            OR (w.state='leased' AND w."leaseUntil"<=statement_timestamp()))
          AND NOT EXISTS (SELECT 1 FROM unnest(w.dependencies) k WHERE NOT EXISTS
            (SELECT 1 FROM "EmployeeWork" d WHERE d."runId"=r.id AND d.key=k AND d.state='done'))
        ORDER BY w."dueAt",w."createdAt",w.id LIMIT ${capacity} FOR UPDATE OF w SKIP LOCKED
      )
      UPDATE "EmployeeWork" w SET state='leased',fence=fence+1,
        "leaseUntil"=clock_timestamp()+interval '45 seconds',"updatedAt"=clock_timestamp()
      FROM ready WHERE ready.id=w.id RETURNING w.id,w.fence,ready."workspaceId"`;
  }

  async one() {
    const [claim] = await this.claim(1);
    if (!claim) return false;
    return this.execute(claim);
  }
}
