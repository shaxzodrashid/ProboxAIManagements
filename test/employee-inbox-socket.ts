import { once } from "node:events";
import { Test } from "@nestjs/testing";
import { WebSocket } from "ws";
import { PrismaModule } from "../src/prisma/prisma.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { EmployeeSockets } from "../src/browser-sessions/employee-sockets";
import { BrowserSessionModule } from "../src/browser-sessions/browser-session.module";
import { BROWSER_SESSION_CONFIG } from "../src/browser-sessions/browser-session.service";
import {
  browserCookieName,
  browserSecret,
  browserSessionConfig,
  browserDigest,
  encryptBrowserBundle,
} from "../src/browser-sessions/browser-session.config";
import { inboxHead } from "../src/employees/employee-inbox-cursor";

export async function startInboxGateway(
  db: PrismaService,
  userId: string,
  workspaceId: string,
) {
  const origin = "https://app.example.test";
  const config = browserSessionConfig({
    BROWSER_SESSIONS_ENABLED: "true",
    BROWSER_SESSION_ORIGIN: origin,
    BROWSER_SESSION_KEY: browserSecret(),
  });
  const cookie = browserSecret(),
    csrfToken = browserSecret(),
    refreshToken = browserSecret();
  const id = browserDigest(cookie),
    expiresAt = new Date(Date.now() + 600000);
  const refresh = await db.sessionToken.create({
    data: {
      userId,
      purpose: "REFRESH",
      tokenHash: browserDigest(refreshToken),
      expiresAt,
    },
  });
  await db.browserSession.create({
    data: {
      id,
      userId,
      workspaceId,
      refreshId: refresh.id,
      absoluteExpiresAt: expiresAt,
      idleExpiresAt: expiresAt,
      csrfHash: browserDigest(csrfToken),
      bundle: encryptBrowserBundle(config, id, {
        csrfToken,
        refreshToken,
        accessToken: "fixture",
        accessExpiresAt: +expiresAt,
      }),
    },
  });
  // Nest disconnects its providers on close. Do not let the websocket app
  // disconnect the API/worker pool while it still has requests in flight.
  const datasourceUrl = process.env.EMPLOYEE_TEST_DATABASE_URL;
  if (!datasourceUrl) throw new Error("Expected isolated employee database");
  const module = await Test.createTestingModule({
    imports: [PrismaModule, BrowserSessionModule],
  })
    .overrideProvider(PrismaService)
    .useValue(new PrismaService({ datasourceUrl }))
    .overrideProvider(BROWSER_SESSION_CONFIG)
    .useValue(config)
    .compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix("api/v1");
  await app.listen(0, "127.0.0.1");
  return {
    app,
    origin,
    csrfToken,
    id,
    refresh,
    expiresAt,
    cookie: browserCookieName(config) + "=" + cookie,
    url: await app.getUrl(),
    async close() {
      await app.close();
      await db.sessionToken.delete({ where: { id: refresh.id } });
    },
  };
}

export async function verifyInboxSocket(
  db: PrismaService,
  userId: string,
  workspaceId: string,
  projectId: string,
) {
  const gateway = await startInboxGateway(db, userId, workspaceId);
  const { app, origin, csrfToken, cookie, id, expiresAt, refresh } = gateway;
  const read = () =>
    db.$transaction((tx) =>
      inboxHead(tx, { id: userId, workspaceId }, projectId),
    );
  const { e, cursor } = await read();
  const topic = await db.employeeTopic.create({
    data: { employeeId: e!.id, title: "Private conversation" },
  });
  const sockets: WebSocket[] = [];
  try {
    const home = gateway.url + "/api/v1/browser";
    const issue = (token = csrfToken, endpoint = "socket-ticket") =>
      fetch(home + "/projects/" + projectId + "/employee/" + endpoint, {
        method: "POST",
        headers: {
          origin,
          cookie,
          "x-csrf-token": token,
          "content-type": "application/json",
        },
        body: "{}",
      });
    expect((await issue(browserSecret())).status).toBe(403);
    const unlock = () => issue(csrfToken, "draft-key");
    expect((await issue(browserSecret(), "draft-key")).status).toBe(403);
    const keys = await Promise.all([unlock(), unlock()]);
    expect(
      keys.every((reply) =>
        reply.headers.get("cache-control")?.includes("no-store"),
      ),
    ).toBe(true);
    const [first, second] = await Promise.all(
      keys.map((reply) => reply.json()),
    );
    expect(first).toEqual({
      employeeId: e!.id,
      key: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).not.toContain(csrfToken);
    const other = await startInboxGateway(db, userId, workspaceId);
    try {
      const separate = await fetch(
        other.url +
          "/api/v1/browser/projects/" +
          projectId +
          "/employee/draft-key",
        {
          method: "POST",
          headers: {
            origin,
            cookie: other.cookie,
            "x-csrf-token": other.csrfToken,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      expect(separate.status).toBe(200);
      expect(await separate.json()).not.toEqual(first);
    } finally {
      await other.close();
    }
    const response = await issue();
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };
    const url = home.replace("http:", "ws:") + "/employee/socket";
    const open = (originHeader = origin) => {
      const socket = new WebSocket(url, { origin: originHeader });
      sockets.push(socket);
      return socket;
    };
    const invalid = open("https://other.example.test");
    await expect(once(invalid, "open")).rejects.toThrow("403");
    let socket = open();
    await once(socket, "open");
    const next = async () =>
      JSON.parse(
        (
          await once(socket, "message", { signal: AbortSignal.timeout(5000) })
        )[0].toString(),
      );
    const ready = next();
    socket.send(ticket);
    expect(await ready).toEqual({ type: "ready", cursor });
    const replay = open();
    await once(replay, "open");
    const rejected = once(replay, "close");
    replay.send(ticket);
    expect((await rejected)[0]).toBe(4408);
    const change = next();
    await db.employeeMessage.create({
      data: {
        topicId: topic.id,
        role: "employee",
        authorName: "Agent",
        text: "This must only travel over HTTP",
        requestKey: browserSecret(),
      },
    });
    expect(await change).toEqual({
      type: "changed",
      cursor: (await read()).cursor,
    });
    expect(
      (await db.browserSession.findUniqueOrThrow({ where: { id } }))
        .idleExpiresAt,
    ).toEqual(expiresAt);
    // Drop only this fixture's LISTEN connection. A commit made during the
    // gap must be visible on the first ready receipt after reconnect.
    const dropped = once(socket, "close", {
      signal: AbortSignal.timeout(5000),
    });
    await app.get(EmployeeSockets)["listener"]!.end();
    expect((await dropped)[0]).toBe(1013);
    await db.employeeMessage.create({
      data: {
        topicId: topic.id,
        role: "employee",
        authorName: "Agent",
        text: "Committed during listener reconnect",
        requestKey: browserSecret(),
      },
    });
    const resubscribe = async () => {
      const nextTicket = await issue();
      expect(nextTicket.status).toBe(200);
      const credential = (await nextTicket.json()) as { ticket: string };
      socket = open();
      await once(socket, "open");
      const received = next();
      socket.send(credential.ticket);
      expect(await received).toEqual({
        type: "ready",
        cursor: (await read()).cursor,
      });
    };
    const service = app.get(EmployeeSockets);
    for (let n = 0; n < 100 && !service["listening"]; n++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    await resubscribe();
    const denied = once(socket, "close", { signal: AbortSignal.timeout(5000) });
    const member = await db.projectMember.delete({
      where: { projectId_userId: { projectId, userId } },
    });
    try {
      expect((await denied)[0]).toBe(4403);
      expect((await issue()).status).toBe(403);
      expect((await unlock()).status).toBe(404);
    } finally {
      await db.projectMember.create({ data: member });
    }
    await resubscribe();
    const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
    await db.sessionToken.update({
      where: { id: refresh.id },
      data: { revokedAt: new Date() },
    });
    expect((await closed)[0]).toBe(4401);
    expect((await unlock()).status).toBe(401);
  } finally {
    for (const socket of sockets) socket.terminate();
    await db.employeeTopic.delete({ where: { id: topic.id } });
    await gateway.close();
  }
}
