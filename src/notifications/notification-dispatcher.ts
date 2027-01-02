import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { BrowserSessionService } from "../browser-sessions/browser-session.service";
import { PrismaService } from "../prisma/prisma.service";
import { TelegramService } from "../telegram/telegram.service";
import { telegramNotification, notificationTitle } from "./notification-inbox";

// No network I/O in the producing transaction. Only API instances run this
// sweep. Each slot claims one due row, across all replicas, before sending.
@Injectable()
export class NotificationDispatcher
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationDispatcher.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(
    private readonly db: PrismaService,
    private readonly telegram: TelegramService,
    private readonly sessions: BrowserSessionService,
  ) {}

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === "test" || !this.telegram.configured) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.sweep()
        .catch(() => {
          this.logger.warn("Notification dispatch temporarily unavailable");
        })
        .finally(() => {
          this.running = undefined;
        });
    }, 2000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  private async sweep() {
    // A crashed worker may have sent successfully before losing its receipt.
    // Telegram has no idempotent send. Preserve uncertainty instead of replaying.
    await this.db.notificationDelivery.updateMany({
      where: {
        status: "PENDING",
        channel: "telegram",
        dueAt: { lte: new Date() },
      },
      data: { status: "FAILED", failureCode: "OUTCOME_UNKNOWN", dueAt: null },
    });
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, async () => {
        for (let i = 0; i < 10 && this.timer; i++) {
          if (!(await this.deliverOne())) break;
        }
      }),
    );
    if (results.some((result) => result.status === "rejected"))
      this.logger.warn(
        "One or more notification deliveries could not be recorded",
      );
  }

  async deliverOne() {
    const [claim] = await this.db.$queryRaw<{ id: string; attempts: number }[]>`
      UPDATE "NotificationDelivery" d
      SET channel='telegram', attempts=attempts+1, "dueAt"=now()+interval '5 minutes'
      WHERE d.id=(
        SELECT id FROM "NotificationDelivery"
        WHERE status='PENDING' AND channel IS NULL AND "readAt" IS NULL AND "dueAt"<=now()
        ORDER BY "dueAt",id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING d.id,d.attempts`;
    if (!claim) return false;
    const { id, attempts } = claim;
    const where = {
      id,
      attempts,
      channel: "telegram",
      status: "PENDING" as const,
    };
    const row = await telegramNotification(this.db, id);
    const keepInApp = () =>
      this.db.notificationDelivery.updateMany({
        where,
        data: { channel: null, dueAt: null },
      });
    if (row?.webOnly) {
      await keepInApp();
      return true;
    }
    if (!row?.chatId) {
      await this.db.notificationDelivery.updateMany({
        where,
        data: {
          status: "FAILED",
          dueAt: null,
          failureCode: row ? "TELEGRAM_UNLINKED" : "NO_LONGER_APPLICABLE",
        },
      });
      return true;
    }
    const { origins, origin } = this.sessions.config;
    const web = (origins ?? [origin]).find(
      (url) =>
        url?.startsWith("https://") &&
        !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname),
    );
    const link =
      web && row.path.startsWith("/") && new URL(row.path, web).origin === web
        ? web + row.path
        : undefined;
    const label =
      row.language === "uz"
        ? "ProboxAI’da ochish"
        : row.language === "ru"
          ? "Открыть в ProboxAI"
          : "Open in ProboxAI";
    let sent: boolean;
    let restricted = false;
    try {
      sent = await this.telegram.sendNotification(
        row.chatId,
        "ProboxAI · " + notificationTitle(row, row.language),
        link ? { inline_keyboard: [[{ text: label, url: link }]] } : undefined,
        async () => {
          const current = await telegramNotification(this.db, id);
          restricted = current?.webOnly === true;
          return !restricted && current?.chatId === row.chatId;
        },
      );
      if (!sent && restricted) {
        await keepInApp();
        return true;
      }
    } catch (error) {
      const failure = error as {
        error_code?: number;
        parameters?: { retry_after?: number };
      };
      const code = failure?.error_code;
      // Retry only explicit rejections. A timeout may hide a successful send.
      const retry =
        attempts < 4 && (code === 429 || (code !== undefined && code >= 500));
      const delay = Math.max(
        10 * 2 ** (attempts - 1),
        failure?.parameters?.retry_after ?? 0,
      );
      if (retry) {
        const scheduled = await this.db.notificationDelivery.updateMany({
          where: { ...where, readAt: null },
          data: { channel: null, dueAt: new Date(Date.now() + delay * 1000) },
        });
        if (scheduled.count) return true;
      }
      await this.db.notificationDelivery.updateMany({
        where,
        data: {
          status: "FAILED",
          dueAt: null,
          failureCode: code ? "TELEGRAM_REJECTED" : "OUTCOME_UNKNOWN",
        },
      });
      return true;
    }
    await this.db.notificationDelivery.updateMany({
      where,
      data: sent
        ? { status: "SENT", sentAt: new Date(), dueAt: null }
        : {
            status: "FAILED",
            failureCode: "NO_LONGER_APPLICABLE",
            dueAt: null,
          },
    });
    return true;
  }
}
