import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { Client } from "pg";

/** A single dedicated LISTEN connection wakes local viewers after commit.
 * Notifications are hints only. Never send them directly to a browser. */
@Injectable()
export class TaskBoardSignal implements OnModuleDestroy {
  private readonly subscribers = new Map<string, Set<() => void>>();
  private readonly logger = new Logger(TaskBoardSignal.name);
  private client?: Client;
  private retry?: NodeJS.Timeout;
  private stopped = false;

  watch(projectId: string, wake: () => void) {
    const listeners = this.subscribers.get(projectId) ?? new Set<() => void>();
    this.subscribers.set(projectId, listeners);
    listeners.add(wake);
    void this.listen();
    return () => {
      listeners.delete(wake);
      if (!listeners.size) this.subscribers.delete(projectId);
    };
  }

  private async listen() {
    const connectionString = process.env.DATABASE_URL;
    if (
      !connectionString ||
      this.stopped ||
      this.client ||
      this.retry ||
      !this.subscribers.size
    )
      return;
    const client = new Client({
      connectionString,
      application_name: "probox-task-boards",
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    });
    this.client = client;
    const retry = () => {
      if (this.stopped || client !== this.client) return;
      this.client = undefined;
      void client.end().catch(() => {});
      this.logger.warn(
        "Board notifications disconnected. Continuing revision checks.",
      );
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.listen();
      }, 10000);
      this.retry.unref();
    };
    client.on("error", retry);
    client.on("end", retry);
    client.on("notification", ({ payload }) => {
      if (payload) this.subscribers.get(payload)?.forEach((wake) => wake());
    });
    try {
      await client.connect();
      await client.query("LISTEN probox_task_board");
      for (const listeners of this.subscribers.values())
        listeners.forEach((wake) => wake());
    } catch {
      retry();
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.subscribers.clear();
    await this.client?.end().catch(() => {});
  }
}
