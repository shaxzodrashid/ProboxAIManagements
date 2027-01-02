import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { type CacheRead, RedisCache } from "../src/cache/redis-cache";
import { EmployeesService } from "../src/employees/employees.service";
import type { PrismaService } from "../src/prisma/prisma.service";
import type { ModelCatalogService } from "../src/sessions/model-catalog.service";

// Model the JSON round trip, including the feature's shape and scope check.
// RedisCache's own tests cover timeouts, disabled clients and size limits.
function memoryCache() {
  const values = new Map<string, string>();
  const remember = jest.fn(
    async (spec: CacheRead<unknown>, load: () => Promise<unknown>) => {
      const key = JSON.stringify(spec.key);
      const stored = values.get(key);
      if (stored) {
        const parsed: unknown = JSON.parse(stored);
        if (spec.accept(parsed)) return parsed;
      }
      const value = await load();
      values.set(key, JSON.stringify(value));
      return value;
    },
  );
  return { cache: { remember } as unknown as RedisCache, values, remember };
}

function fixture() {
  const actor = { id: "owner", workspaceId: "workspace" };
  const permissions = ["projects.read", "employees.manage-own"];
  const clock = { revision: 1n, conversationRevision: 1n, history: [] };
  const employee = {
    id: "agent",
    ownerId: actor.id,
    workspaceId: actor.workspaceId,
    projectId: "marketing",
    inboxClock: clock,
    capabilities: [],
  };
  const reply = {
    id: "reply",
    role: "employee",
    authorName: "Agent",
    topicId: "topic",
    sequence: 2,
    requestKey: "private-receipt",
    inputHash: "private-hash",
    text: "",
    reaction: null,
    ownerReaction: "👏🏽" as string | null,
    reactionRevision: 1,
    replyToId: "brief",
    resultWorkId: "work",
    createdAt: new Date(100),
  };
  const tx = {
    $queryRaw: jest.fn(async (query: TemplateStringsArray) =>
      query.join("").includes('FROM "Project"') ? [{ permissions }] : [],
    ),
    projectEmployee: { findUnique: jest.fn(async () => employee) },
    employeeMemory: { findFirst: jest.fn(async () => null) },
    managedModel: { findMany: jest.fn(async () => []) },
    employeeMessage: {
      findMany: jest.fn(async () => [reply]),
      findFirst: jest.fn(async () => null),
    },
    employeeRun: {
      findMany: jest.fn(async ({ where }) =>
        where.OR ? [{ messageId: "brief", id: "linked" }] : [],
      ),
    },
    employeeWork: {
      findMany: jest.fn(async () => [
        { id: "work", kind: "analysis", result: "Live result" },
      ]),
    },
    employeeAttachment: { findMany: jest.fn(async () => []) },
    employeeActionReview: { findMany: jest.fn(async () => []) },
    employeeSchedule: { findMany: jest.fn(async () => []) },
  };
  const db = {
    $transaction: (read: (client: typeof tx) => unknown) => read(tx),
  } as unknown as PrismaService;
  function service(cache: RedisCache) {
    return new EmployeesService(
      db,
      {} as ModelCatalogService,
      undefined,
      undefined,
      cache,
    );
  }
  const read = (cache: RedisCache) =>
    service(cache).snapshot(
      actor,
      employee.projectId,
      undefined,
      undefined,
      "conversation",
    );
  return { tx, read, service, actor, clock, employee, permissions, reply };
}

describe("project agent conversation cache", () => {
  it("skips the five window reads but rechecks access and linked results on hits", async () => {
    const { read, tx, permissions } = fixture();
    const { cache, values, remember } = memoryCache();
    const first = await read(cache);
    expect(first.messages?.[0]).toMatchObject({
      text: "Live result",
      runId: "linked",
      ownerReaction: "👏🏽",
      reactionRevision: 1,
      createdAt: new Date(100),
    });
    expect(await read(cache)).toEqual(first);
    const raw = [...values.values()][0]!;
    expect(raw).not.toMatch(/private-receipt|private-hash|Live result/);
    expect(remember.mock.calls[0]![0].ttlSeconds).toBe(30);
    tx.employeeWork.findMany.mockResolvedValueOnce([]);
    const redacted = (await read(cache)).messages?.[0];
    expect(redacted?.kind).toBe("source_unavailable");
    expect(redacted).not.toHaveProperty("ownerReaction");
    expect(redacted).not.toHaveProperty("reactionRevision");
    expect(tx.employeeMessage.findMany).toHaveBeenCalledTimes(1);
    expect(tx.employeeRun.findMany).toHaveBeenCalledTimes(4);
    expect(tx.employeeWork.findMany).toHaveBeenCalledTimes(3);
    expect(tx.employeeAttachment.findMany).toHaveBeenCalledTimes(3);
    permissions.pop();
    await expect(read(cache)).rejects.toMatchObject({ status: 403 });
    expect(remember).toHaveBeenCalledTimes(3);
  });

  it("resets malformed cached reaction records and keeps the original message on clear", async () => {
    const { read, tx, clock, reply } = fixture();
    const { cache, values } = memoryCache();
    const first = await read(cache);
    const key = [...values.keys()][0]!;
    for (const damaged of [
      { ownerReaction: "thanks" },
      { reactionRevision: -1 },
      { reactionRevision: 0 },
      { role: "owner" },
      { reaction: "🤔" },
    ]) {
      const entry = JSON.parse(values.get(key)!);
      Object.assign(entry.messages[0], damaged);
      values.set(key, JSON.stringify(entry));
      expect(await read(cache)).toEqual(first);
    }
    expect(tx.employeeMessage.findMany).toHaveBeenCalledTimes(6);
    reply.ownerReaction = null;
    reply.reactionRevision = 2;
    clock.conversationRevision++;
    const after = await read(cache);
    expect(after.cursor).not.toBe(first.cursor);
    expect(after.messages).toHaveLength(1);
    expect(after.messages![0]).toMatchObject({
      id: "reply",
      text: "Live result",
      reactionRevision: 2,
    });
    expect(after.messages![0]).not.toHaveProperty("ownerReaction");
  });

  it("invalidates by revision, grants, owner, project and workspace and rejects misplaced or corrupt rows", async () => {
    const { read, actor, employee, permissions, clock, tx } = fixture();
    const { cache, values } = memoryCache();
    await read(cache);
    const first = [...values.values()][0]!;
    clock.conversationRevision++;
    await read(cache);
    permissions.push("sessions.read");
    await read(cache);
    employee.ownerId = actor.id = "peer";
    await read(cache);
    employee.projectId = "another-project";
    await read(cache);
    employee.workspaceId = actor.workspaceId = "another-workspace";
    await read(cache);
    expect(values.size).toBe(6);
    const last = [...values.keys()].at(-1)!;
    values.set(last, first);
    await read(cache);
    const malformed = JSON.parse(values.get(last)!);
    malformed.messages[0].createdAt = "invalid";
    values.set(last, JSON.stringify(malformed));
    await read(cache);
    expect(tx.employeeMessage.findMany).toHaveBeenCalledTimes(8);
  });

  it("refreshes a lease without evicting the queue order or leaking raw work", async () => {
    const { read, tx } = fixture();
    const { cache, values } = memoryCache();
    const run = { id: "linked", messageId: "brief" };
    const step = {
      id: "work",
      kind: "analysis",
      state: "leased",
      instruction: "Private instructions",
      leaseUntil: new Date(Date.now() + 60000),
    };
    tx.employeeRun.findMany.mockImplementation(async ({ where }) => {
      if (where.OR || (where.lane === "work" && where.status.notIn))
        return [run];
      if (where.id?.in.includes(run.id))
        return [
          {
            ...run,
            status: "running",
            lane: "work",
            work: [step],
            message: { role: "owner", text: "Please investigate" },
          },
        ];
      return [];
    });
    const first = await read(cache);
    expect(first.openWorkCount).toBe(1);
    expect(first.runs?.[0]?.work[0]?.state).toBe("working");
    step.leaseUntil = new Date(0);
    const next = await read(cache);
    expect(next.cursor).toBe(first.cursor);
    expect(next.runs?.[0]?.work[0]?.state).toBe("queued");
    expect(tx.employeeRun.findMany).toHaveBeenCalledTimes(6);
    expect([...values.values()][0]).not.toContain("Private instructions");
  });

  it("batches session lookups and drops inaccessible results on a warm read", async () => {
    const { read, tx, permissions } = fixture();
    permissions.push("sessions.read", "sessions.manage");
    const { cache } = memoryCache();
    const run = { id: "linked", messageId: "brief" };
    const work = ["work", "other"].map((id) => ({
      id,
      kind: "session",
      state: "done",
      artifactId: "session-" + id,
      result: "Output " + id,
    }));
    const sessions = work.map((w) => ({
      id: w.artifactId,
      status: "COMPLETED",
      employeeWorkId: w.id,
      managedWorkspaceId: null,
      libraryBinding: null,
    }));
    const findMany = jest.fn(async () => sessions);
    Object.assign(tx, { proboxAiSession: { findMany } });
    tx.employeeRun.findMany.mockImplementation(async ({ where }) => {
      if (where.OR || (where.lane === "work" && where.status.in)) return [run];
      return where.id?.in.includes(run.id)
        ? [
            {
              ...run,
              status: "completed",
              lane: "work",
              work,
              message: { role: "owner", text: "Check files" },
            },
          ]
        : [];
    });
    const first = await read(cache);
    expect(first.runs?.[0]?.work.map((w) => w.result)).toEqual([
      "Output work",
      "Output other",
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["session-work", "session-other"] },
          creatorId: "owner",
          selectedProjectId: "marketing",
        }),
      }),
    );
    const promptReads = () =>
      tx.$queryRaw.mock.calls.filter(([query]) =>
        query.join("").includes('FROM "EmployeeInteraction"'),
      );
    expect(promptReads()).toHaveLength(1);
    sessions.shift();
    const next = await read(cache);
    expect(next.runs?.[0]?.work[0]).toMatchObject({
      result: "SOURCE_CHANGED",
      href: null,
      interactions: [],
    });
    expect(next.runs?.[0]?.work[1]?.result).toBe("Output other");
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(promptReads()).toHaveLength(2);
    expect(tx.employeeMessage.findMany).toHaveBeenCalledTimes(1);
  });

  it("leaves deltas, anchored, timed and combined reads out of the cache", async () => {
    const { read, service, actor } = fixture();
    const { cache, remember } = memoryCache();
    const { cursor } = await read(cache);
    const api = service(cache);
    const delta = await api.snapshot(
      actor,
      "marketing",
      undefined,
      cursor,
      "conversation",
    );
    expect(delta).toEqual({ cursor, base: cursor });
    await api.snapshot(actor, "marketing");
    await api.snapshot(
      actor,
      "marketing",
      undefined,
      undefined,
      "conversation",
      randomUUID(),
    );
    await expect(
      api.snapshot(actor, "marketing", "missing", undefined, "conversation"),
    ).rejects.toMatchObject({ status: 404 });
    expect(remember).toHaveBeenCalledTimes(1);
  });
});

const url = process.env.TEST_REDIS_URL;
(url ? it : it.skip)(
  "shares authorized conversation windows across Redis clients",
  async () => {
    if (!url || !/^redis:\/\/127\.0\.0\.1:\d{1,5}\/6$/.test(url))
      throw new Error("Requires an isolated localhost test Redis database");
    const env = process.env;
    const prefix = "test-inbox:" + randomUUID();
    let first: RedisCache | undefined, second: RedisCache | undefined;
    try {
      process.env = { ...env, REDIS_URL: url, REDIS_PREFIX: prefix };
      first = new RedisCache();
      second = new RedisCache();
      process.env = env;
      const deadline = Date.now() + 4000;
      while (
        !(first.stats().ready && second.stats().ready) &&
        Date.now() < deadline
      )
        await wait(20);
      const { read, tx, clock } = fixture();
      const snapshot = await read(first);
      expect(first.stats().stored).toBe(1);
      expect(await read(second)).toEqual(snapshot);
      expect(second.stats().hits).toBe(1);
      clock.conversationRevision++;
      await read(second);
      expect(second.stats().misses).toBe(1);
      expect(tx.employeeMessage.findMany).toHaveBeenCalledTimes(2);
    } finally {
      process.env = env;
      first?.onModuleDestroy();
      second?.onModuleDestroy();
    }
  },
);
