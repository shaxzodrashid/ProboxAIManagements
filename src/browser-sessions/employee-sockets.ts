import {
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  UnauthorizedException,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { Client } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { inboxHead, type InboxView } from "../employees/employee-inbox-cursor";
import { PrismaService } from "../prisma/prisma.service";
import { browserDigest } from "./browser-session.config";
import { BrowserSessionService } from "./browser-session.service";

const path = "/api/v1/browser/employee/socket";
type Subscription = { browserId: string } & (
  | { projectId: string; view: InboxView }
  | { projectId: null; view: "notifications" }
);
type Watch = {
  userId?: string;
  employeeId?: string;
  view?: Subscription["view"];
  refresh: () => void;
};

// One authenticated subscription per socket. Account hints and project
// cursors share the upgrade route, never a command or transcript channel.
@Injectable()
export class EmployeeSockets
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(EmployeeSockets.name);
  private readonly sockets = new WebSocketServer({
    noServer: true,
    // The only client message is a one-time, 43-byte ticket. Bound both
    // message size and the number of buffered pieces per connection.
    maxPayload: 256,
    maxFragments: 16,
    maxBufferedChunks: 256,
    perMessageDeflate: false,
  });
  private readonly watches = new Map<WebSocket, Watch>();
  private server?: Server;
  private listener?: Client;
  private listening = false;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly sessions: BrowserSessionService,
    private readonly db: PrismaService,
  ) {}

  onApplicationBootstrap() {
    if (!this.sessions.config.enabled || !this.adapter.httpAdapter) return;
    const server: Server = this.adapter.httpAdapter.getHttpServer();
    this.server = server;
    server.on("upgrade", this.upgrade);
    return this.listen();
  }

  private readonly upgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => {
    const { origin } = req.headers,
      config = this.sessions.config;
    if (
      req.url !== path ||
      !origin ||
      !(config.origins ?? [config.origin]).includes(origin) ||
      req.headers["sec-websocket-protocol"]
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!this.listening || this.sockets.clients.size >= 2048) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    this.sockets.handleUpgrade(req, socket, head, (ws) =>
      this.accept(ws, origin),
    );
  };

  private async listen() {
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      application_name: "probox-employee-inbox",
      keepAlive: true,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    });
    this.listener = client;
    const disconnect = () => {
      if (this.listener !== client) return;
      this.listener = undefined;
      this.listening = false;
      clearInterval(this.heartbeat);
      void client.end().catch(() => {});
      // Force HTTP fallback while blind. A new subscription always reads the
      // durable cursor after LISTEN, even if every NOTIFY in the gap was lost.
      for (const ws of this.sockets.clients) ws.close(1013);
      this.logger.warn("Inbox listener disconnected. Retrying in 3 seconds.");
      this.retry = setTimeout(() => void this.listen(), 3000);
      this.retry.unref();
    };
    client.on("error", disconnect);
    client.on("end", disconnect);
    client.on("notification", ({ channel, payload }) => {
      for (const watch of this.watches.values()) {
        if (channel === "probox_notifications") {
          if (
            watch.view === "notifications" &&
            (!watch.userId || payload === watch.userId)
          )
            watch.refresh();
          continue;
        }
        if (
          !watch.userId ||
          payload === "scope" ||
          payload === "user:" + watch.userId ||
          (watch.employeeId &&
            (payload === watch.employeeId ||
              (watch.view !== "settings" &&
                payload === "conversation:" + watch.employeeId) ||
              (watch.view !== "conversation" &&
                payload === "settings:" + watch.employeeId)))
        )
          watch.refresh();
      }
    });
    try {
      await client.connect();
      await client.query("LISTEN probox_employee_inbox");
      await client.query("LISTEN probox_notifications");
      if (this.listener !== client) return;
      this.listening = true;
      this.heartbeat = setInterval(() => {
        if (!this.sockets.clients.size) return;
        void client.query("SELECT 1").catch(disconnect);
        for (const ws of this.sockets.clients) {
          if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 4096)
            ws.terminate();
          else ws.ping();
        }
      }, 20000);
      this.heartbeat.unref();
    } catch {
      disconnect();
    }
  }

  private accept(ws: WebSocket, origin: string) {
    const timeout = setTimeout(() => ws.close(4408), 5000);
    let subscription: Subscription | undefined;
    let last: string | null | undefined,
      reading = false,
      pending = false;
    let scheduled: NodeJS.Timeout | undefined,
      expiry: NodeJS.Timeout | undefined;
    let alive = true;
    const closeOnFailure = (err: unknown) => {
      const status = err instanceof HttpException ? err.getStatus() : 503;
      ws.close(
        status === 401 ? 4401 : status === 403 || status === 404 ? 4403 : 1013,
      );
    };
    const read = async () => {
      scheduled = undefined;
      if (!subscription || ws.readyState !== WebSocket.OPEN) return;
      reading = true;
      pending = false;
      try {
        const { employeeId, userId, cursor, deadline } =
          await this.check(subscription);
        if (ws.readyState !== WebSocket.OPEN) return;
        watch.userId = userId;
        watch.view = subscription.view;
        watch.employeeId = employeeId;
        if (cursor === null || last !== cursor) {
          ws.send(
            JSON.stringify({
              type: last === undefined ? "ready" : "changed",
              cursor: cursor ?? undefined,
            }),
          );
          last = cursor;
        }
        clearTimeout(expiry);
        expiry = setTimeout(
          refresh,
          Math.min(2_147_483_647, Math.max(1, deadline - Date.now())),
        );
      } catch (err) {
        closeOnFailure(err);
      } finally {
        reading = false;
        if (pending) refresh();
      }
    };
    function refresh() {
      if (reading) pending = true;
      else if (!scheduled && ws.readyState === WebSocket.OPEN)
        scheduled = setTimeout(() => void read(), 30);
    }
    const watch: Watch = { refresh };
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => {
      alive = true;
    });
    const pulse = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      if (last !== undefined && ws.readyState === WebSocket.OPEN) {
        // A healthy TCP connection does not prove that every LISTEN hint
        // arrived. Recheck the durable cursor, source expiry and grants too.
        if (subscription?.projectId) refresh();
        ws.send('{"type":"heartbeat"}');
      }
    }, 30000);
    ws.once("close", () => {
      clearTimeout(timeout);
      clearTimeout(scheduled);
      clearTimeout(expiry);
      clearInterval(pulse);
      this.watches.delete(ws);
    });
    ws.once("message", (bytes, binary) => {
      ws.on("message", () => ws.close(1008));
      const ticket = bytes.toString();
      if (binary || !/^[a-zA-Z0-9_-]{43}$/.test(ticket)) return ws.close(1008);
      // Atomic redemption across replicas. No bearer token, cookie or ticket
      // appears in a URL, server log or PostgreSQL notification.
      void this.db.$queryRaw<Subscription[]>`
        DELETE FROM "EmployeeSocketTicket" WHERE digest=${browserDigest(ticket)}
        AND origin=${origin} AND "expiresAt" > clock_timestamp()
        RETURNING "browserId","projectId",view
      `
        .then(([scope]) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!scope) return ws.close(4408);
          clearTimeout(timeout);
          subscription = scope;
          watch.view = scope.view;
          this.watches.set(ws, watch);
          void read();
        })
        .catch(closeOnFailure);
    });
  }

  private check({ browserId, projectId, view }: Subscription) {
    return this.db.$transaction(
      async (tx) => {
        const browser = await tx.browserSession.findUnique({
          where: { id: browserId },
          select: {
            idleExpiresAt: true,
            rolling: true,
            absoluteExpiresAt: true,
            revokedAt: true,
            userId: true,
            workspaceId: true,
            authenticatedAt: true,
            refresh: {
              select: {
                purpose: true,
                expiresAt: true,
                revokedAt: true,
                consumedAt: true,
                createdAt: true,
                user: {
                  select: {
                    id: true,
                    workspaceId: true,
                    status: true,
                    authRevokedAt: true,
                  },
                },
              },
            },
          },
        });
        const token = browser?.refresh,
          user = token?.user;
        if (
          !browser ||
          browser.revokedAt ||
          !token ||
          token.purpose !== "REFRESH" ||
          token.revokedAt ||
          token.consumedAt ||
          !user ||
          user.status !== "OPEN" ||
          user.id !== browser.userId ||
          user.workspaceId !== browser.workspaceId ||
          (user.authRevokedAt &&
            user.authRevokedAt >= (browser.authenticatedAt ?? token.createdAt))
        )
          throw new UnauthorizedException();
        const deadline = Math.min(
          +browser.idleExpiresAt,
          +token.expiresAt,
          browser.rolling ? Infinity : +browser.absoluteExpiresAt,
        );
        if (deadline <= Date.now()) throw new UnauthorizedException();
        if (view === "notifications")
          return {
            employeeId: undefined,
            userId: user.id,
            cursor: null,
            deadline,
          };
        const { e, cursor, nextExpiry } = await inboxHead(
          tx,
          user,
          projectId,
          view,
        );
        if (deadline <= Date.now()) throw new UnauthorizedException();
        return {
          employeeId: e?.id,
          userId: user.id,
          cursor,
          deadline: Math.min(deadline, nextExpiry),
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  onModuleDestroy() {
    this.server?.off("upgrade", this.upgrade);
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    const client = this.listener;
    this.listener = undefined;
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
    return client?.end().catch(() => {});
  }
}
