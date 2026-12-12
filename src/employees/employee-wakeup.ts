import { Logger } from "@nestjs/common";
import { Client } from "pg";

// A dedicated connection is required for LISTEN. Do not pin a Prisma
// transaction or depend on notification delivery for correctness.
export class EmployeeWakeup {
  private client?: Client;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private readonly logger = new Logger(EmployeeWakeup.name);
  constructor(private readonly wake: () => void) {}

  async listen() {
    if (this.stopped || !process.env.DATABASE_URL) return;
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      application_name: "probox-employee-wakeup",
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    });
    this.client = client;
    const reconnect = () => {
      if (this.stopped || this.client !== client) return;
      this.client = undefined;
      void client.end().catch(() => {});
      this.logger.warn(
        "Employee notifications disconnected, polling until reconnected",
      );
      this.retry = setTimeout(() => void this.listen(), 10000);
      this.retry.unref();
    };
    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", this.wake);
    try {
      await client.connect();
      await client.query("LISTEN probox_employee_ready");
      // Cover commits between the initial sweep and LISTEN, also on reconnect.
      if (this.client === client && !this.stopped) this.wake();
    } catch {
      reconnect();
    }
  }
  async close() {
    this.stopped = true;
    clearTimeout(this.retry);
    await this.client?.end().catch(() => {});
  }
}
