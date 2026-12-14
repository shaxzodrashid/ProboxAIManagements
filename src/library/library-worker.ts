import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { rm } from "node:fs/promises";
import { thumbnail } from "./library-preview";
import { PrismaService } from "../prisma/prisma.service";
import { LibraryStorage } from "./library-storage";
import { hash } from "./library-policy";
import { workspacePaths } from "./library-workspace";
@Injectable()
export class LibraryWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(
    readonly db: PrismaService,
    readonly store: LibraryStorage,
  ) {}
  onModuleInit() {
    this.timer = setInterval(() => {
      void this.tick().catch(() =>
        Logger.warn("Library maintenance will retry", "LibraryWorker"),
      );
    }, 30000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const events = await this.db.libraryEvent.findMany({
        where: { processedAt: null, retryAt: { lte: new Date() } },
        orderBy: { createdAt: "asc" },
        take: 50,
      });
      for (const e of events) {
        try {
          if (e.action === "revision.saved") {
            const id = (e.detail as { revisionId: string }).revisionId;
            const r = await this.db.libraryRevision.findUniqueOrThrow({
              where: { id },
            });
            if (
              !(await this.db.libraryPreview.findUnique({
                where: { revisionId: id },
              }))
            ) {
              let key: string | null = null;
              if (
                r.size <= 64 * 1024 ** 2 &&
                /\.(png|jpe?g|webp)$/i.test(r.requestedName)
              ) {
                const input = await this.store.verified(
                  r.objectKey,
                  r.sha256,
                  r.size,
                );
                const png = await thumbnail(input);
                if (png) {
                  key = "previews/" + id + "/" + hash(png);
                  await this.store.createVerified(key, png, hash(png));
                }
              }
              await this.db.libraryPreview.upsert({
                where: { revisionId: id },
                create: {
                  revisionId: id,
                  state: key ? "ready" : "unsupported",
                  objectKey: key,
                },
                update: {},
              });
            }
            await this.store.deleteObject("staging/" + id);
          }
          await this.db.libraryEvent.updateMany({
            where: { id: e.id, processedAt: null },
            data: { processedAt: new Date() },
          });
        } catch {
          await this.db.libraryEvent.updateMany({
            where: { id: e.id, processedAt: null },
            data: {
              attempts: { increment: 1 },
              retryAt: new Date(
                Date.now() +
                  Math.min(3600000, 30000 * 2 ** Math.min(e.attempts, 7)),
              ),
            },
          });
        }
      }
      const expired = await this.db.libraryIntent.findMany({
        where: { expiresAt: { lt: new Date() }, state: { not: "saved" } },
        orderBy: { expiresAt: "asc" },
        take: 30,
      });
      for (const i of expired) {
        const claim = await this.db.libraryIntent.updateMany({
          where: {
            id: i.id,
            state: { not: "saved" },
            expiresAt: { lt: new Date() },
          },
          data: {
            state: "expired",
            expiresAt: new Date(Date.now() + 86400000),
          },
        });
        if (claim.count) {
          await this.store.deleteObject("staging/" + i.id);
          if (!(await this.db.libraryRevision.count({ where: { id: i.id } })))
            await this.store.deleteObject("revisions/" + i.id);
        }
      }
      const old = await this.db.libraryBinding.findMany({
        where: {
          expiresAt: { lt: new Date() },
          session: {
            status: { notIn: ["QUEUED", "RUNNING"] },
            stopConfirmation: { not: "STOP_UNCONFIRMED" },
          },
          OR: [
            { checkpoint: { equals: Prisma.DbNull } },
            { NOT: { checkpoint: { equals: { expired: true } } } },
          ],
        },
        take: 20,
        select: {
          sessionId: true,
          session: { select: { managedWorkspaceId: true } },
        },
      });
      for (const b of old)
        if (b.session.managedWorkspaceId) {
          await rm(workspacePaths(b.session.managedWorkspaceId).home, {
            recursive: true,
            force: true,
          });
          await this.db.libraryBinding.update({
            where: { sessionId: b.sessionId },
            data: { checkpoint: { expired: true } },
          });
        }
    } finally {
      this.busy = false;
    }
  }
}
