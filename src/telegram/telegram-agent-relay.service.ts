import {
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import type { TelegramAgentDelivery } from "@prisma/client";
import { EmployeesService } from "../employees/employees.service";
import { unavailable } from "../employees/employee-access";
import { digest, type AttachmentMeta } from "../employees/employee-attachments";
import { fingerprint } from "../employees/employee-contract";
import { LibraryAssets } from "../library/library-assets.service";
import { PrismaService } from "../prisma/prisma.service";
import { renderAgentReview } from "./telegram-agent-review";
import {
  agentParts,
  agentReaction,
  agentScope,
  reviewOf,
} from "./telegram-agent-scope";
import { TelegramService } from "./telegram.service";

const MAX_UPLOAD = 49_000_000;

// The worker and the webhook can be in different processes. Send only from
// committed inbox receipts, using the same evidence projection as the app.
@Injectable()
export class TelegramAgentRelay
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(TelegramAgentRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(
    private readonly db: PrismaService,
    private readonly employees: EmployeesService,
    private readonly assets: LibraryAssets,
    private readonly telegram: TelegramService,
  ) {}

  onApplicationBootstrap() {
    if (!this.telegram.configured || process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.sweep()
        .catch(() => this.logger.warn("Telegram agent relay unavailable"))
        .finally(() => {
          this.running = undefined;
        });
    }, 1500);
    this.timer.unref();
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
  private async sweep() {
    // A crash after a remote send can leave no local receipt. Never replay it.
    await this.db.telegramAgentDelivery.updateMany({
      where: { status: "sending", dueAt: { lte: new Date() } },
      data: { status: "unknown" },
    });
    await Promise.allSettled(
      Array.from({ length: 4 }, async () => {
        for (let i = 0; this.timer && i < 10; i++)
          if (!(await this.deliverOne())) break;
      }),
    ).then((results) => {
      if (results.some((r) => r.status === "rejected"))
        this.logger.warn("Telegram agent delivery could not be recorded");
    });
  }

  private async inputMessageId(d: TelegramAgentDelivery) {
    const input = await this.db.telegramAgentDelivery.findFirst({
      where: {
        channelId: d.channelId,
        runId: d.runId,
        revision: d.revision,
        kind: "input",
        status: "sent",
        ...(d.kind === "reaction" ? { targetId: d.targetId } : {}),
      },
      select: {
        telegramIds: true,
        targetId: true,
        run: { select: { messageId: true } },
      },
    });
    const id = Number(input?.telegramIds[0]);
    if (
      input &&
      (input.targetId !== input.run.messageId ||
        !Number.isSafeInteger(id) ||
        id <= 0)
    )
      throw unavailable();
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  private async project(d: TelegramAgentDelivery) {
    const scope = await agentScope(this.db, d.channelId, undefined, d.runId);
    const { actor, projectId, employeeId, label } = scope;
    const run = await this.db.employeeRun.findFirst({
      where: {
        id: d.runId,
        revision: d.revision,
        deliveryBindingId: d.channelId,
        topic: { employeeId },
      },
      select: { messageId: true, status: true },
    });
    if (!run || ["cancelled", "superseded", "stopping"].includes(run.status))
      throw unavailable();
    const review = reviewOf(d);
    const snapshot = await this.employees.snapshot(
      actor,
      projectId,
      review ? run.messageId : d.targetId,
      undefined,
      "conversation",
    );
    if (snapshot.employee?.id !== employeeId || snapshot.employee.paused)
      throw unavailable();
    const files: AttachmentMeta[] = [];
    let omittedFile = false;
    let text: string;
    if (review) {
      const prompt = renderAgentReview(snapshot, review, d.id);
      return { scope, ...agentParts(label, prompt) };
    } else {
      const message = snapshot.messages?.find((m) => m.id === d.targetId);
      if (!message || message.kind === "source_unavailable")
        throw unavailable();
      if (d.kind === "reaction") {
        if (
          !message.reaction ||
          message.role !== "owner" ||
          message.id !== run.messageId
        )
          throw unavailable();
        const emoji = agentReaction(message.reaction);
        // A legacy text delivery with a recorded part must never send again.
        if (emoji && !d.telegramIds.length)
          return {
            scope,
            reaction: emoji,
            version: fingerprint(["reaction", emoji]),
          };
        text = message.reaction;
      } else {
        if (message.role !== "employee" || message.replyToId !== run.messageId)
          throw unavailable();
        text = message.text;
        for (const f of message.attachments) {
          if (f.size > MAX_UPLOAD) {
            omittedFile = true;
            text +=
              "\n\nOpen " +
              f.name +
              " in ProboxAI. It exceeds the bot’s 49 MB upload limit.";
          } else files.push(f);
        }
      }
    }
    return { scope, omittedFile, ...agentParts(label, { text }, files) };
  }

  async deliverOne() {
    // Preserve order within each channel, even when multiple API replicas
    // race to claim the same message or a previous part was rate limited.
    const [d] = await this.db.$queryRaw<TelegramAgentDelivery[]>`
      UPDATE "TelegramAgentDelivery" SET status='sending', attempts=attempts+1,
        "dueAt"=now()+interval '5 minutes'
      WHERE id=(
        SELECT q.id FROM "TelegramAgentDelivery" q
        WHERE q.status='queued' AND q."dueAt"<=now()
          AND NOT EXISTS (
            SELECT 1 FROM "TelegramAgentDelivery" earlier
            WHERE earlier."channelId"=q."channelId" AND earlier.sequence<q.sequence
              AND earlier.status IN ('queued','sending')
          )
        ORDER BY q.sequence LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING *`;
    if (!d) return false;
    const where = { id: d.id, attempts: d.attempts, status: "sending" };
    let sending = false;
    try {
      const delivery = await this.project(d);
      const { scope } = delivery;
      const { actor, projectId, chatId } = scope;
      // The target is the owner's input, even when it quotes an older message.
      const replyTo = await this.inputMessageId(d);
      // Approval callbacks validate the signed review rendering itself.
      // Replies additionally bind multipart retries to the original input.
      const version =
        replyTo && !reviewOf(d)
          ? fingerprint([delivery.version, replyTo])
          : delivery.version;
      if (d.contentHash && d.contentHash !== version) throw unavailable();
      if (d.kind === "reaction" && !replyTo) throw unavailable();
      const stillCurrent = async () => {
        if ((await this.project(d)).version !== delivery.version) return false;
        if ((await this.inputMessageId(d)) !== replyTo) return false;
        if (
          !(await this.db.telegramAgentDelivery.count({
            where: {
              ...where,
              channelId: d.channelId,
              targetId: d.targetId,
              runId: d.runId,
              revision: d.revision,
              kind: d.kind,
              run: { deliveryBindingId: d.channelId, revision: d.revision },
              channel: {
                disabledAt: null,
                chatId,
                employee: {
                  id: scope.employeeId,
                  paused: false,
                  owner: {
                    id: actor.id,
                    status: "OPEN",
                    telegramChatId: chatId,
                    telegramUserId: chatId,
                    verifiedAt: scope.verifiedAt,
                  },
                  project: {
                    status: "READY",
                    archivedAt: null,
                    members: { some: { userId: actor.id } },
                  },
                },
              },
            },
          }))
        )
          return false;
        sending = true;
        return true;
      };
      if (delivery.reaction) {
        const applied = await this.telegram.setAgentReaction(
          chatId,
          replyTo!,
          delivery.reaction,
          stillCurrent,
        );
        if (!applied) throw unavailable();
        // Telegram returns true without creating a message. Only the input
        // receipt owns the original ID for routing subsequent replies.
        await this.db.telegramAgentDelivery.updateMany({
          where,
          data: { status: "sent", contentHash: version },
        });
        return true;
      }
      const { chunks, keyboard, files } = delivery;
      let header = d.telegramIds[0];
      for (
        let index = d.telegramIds.length;
        index < chunks.length + files.length;
        index++
      ) {
        const file = files[index - chunks.length];
        const part = file
          ? await this.download(actor, projectId, file)
          : {
              text: chunks[index]!,
              keyboard: index === chunks.length - 1 ? keyboard : undefined,
            };
        const id = await this.telegram.sendAgentPart(
          chatId,
          part,
          stillCurrent,
          header ? Number(header) : replyTo,
        );
        if (!id) throw unavailable();
        header ??= BigInt(id);
        const recorded = await this.db.telegramAgentDelivery.updateMany({
          where,
          data: {
            contentHash: version,
            telegramIds: { push: BigInt(id) },
            dueAt: new Date(Date.now() + 300000),
          },
        });
        if (!recorded.count) return true;
        sending = false;
      }
      await this.db.telegramAgentDelivery.updateMany({
        where,
        data: {
          status:
            "omittedFile" in delivery && delivery.omittedFile
              ? "partial"
              : "sent",
        },
      });
    } catch (err) {
      const error = err as {
        error_code?: number;
        parameters?: { retry_after?: number };
      };
      const code = error?.error_code;
      const rejected = code === 429 || (code !== undefined && code >= 500);
      const permanent = err instanceof HttpException && err.getStatus() < 500;
      const retry = d.attempts < 4 && !permanent && (!sending || rejected);
      const delay = Math.max(
        10 * 2 ** (d.attempts - 1),
        error?.parameters?.retry_after ?? 0,
      );
      await this.db.telegramAgentDelivery.updateMany({
        where,
        data: retry
          ? { status: "queued", dueAt: new Date(Date.now() + delay * 1000) }
          : { status: sending && !code ? "unknown" : "failed" },
      });
    }
    return true;
  }
  private async download(
    actor: { id: string; workspaceId: string },
    projectId: string,
    file: AttachmentMeta,
  ) {
    const result = file.libraryRevisionId
      ? await this.assets.download(actor.id, projectId, file.libraryRevisionId)
      : await this.employees.download(actor, projectId, file.id);
    if (
      result.name !== file.name ||
      result.bytes.length !== file.size ||
      digest(result.bytes) !== file.sha256
    )
      throw unavailable();
    return result;
  }
}
