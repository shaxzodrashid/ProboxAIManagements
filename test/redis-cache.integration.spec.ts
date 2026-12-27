import { Logger } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import Redis from "ioredis";
import { CacheRead, RedisCache } from "../src/cache/redis-cache";

const url = process.env.TEST_REDIS_URL;
if (url && url !== "redis://127.0.0.1:56381/6")
  throw new Error("Requires an isolated localhost test Redis database");

(url ? describe : describe.skip)("RedisCache with isolated Redis", () => {
  const prefix = "test-cache:" + randomUUID();
  const keys = new Set<string>();
  let store: Redis, first: RedisCache, second: RedisCache;
  type Value = { label: string };
  function spec(
    revision: string,
    actor = "user",
    ttlSeconds = 30,
  ): CacheRead<Value> {
    const read = {
      namespace: "card-v1",
      key: ["project", actor, revision],
      ttlSeconds,
      accept: (v: unknown): v is Value =>
        !!v &&
        typeof v === "object" &&
        "label" in v &&
        typeof v.label === "string",
    };
    keys.add(redisKey(read));
    return read;
  }
  function redisKey(read: CacheRead<Value>) {
    return [
      prefix,
      read.namespace,
      createHash("sha256").update(JSON.stringify(read.key)).digest("hex"),
    ].join(":");
  }

  beforeAll(async () => {
    const env = process.env;
    process.env = { ...env, REDIS_URL: url, REDIS_PREFIX: prefix };
    try {
      first = new RedisCache();
      second = new RedisCache();
    } finally {
      process.env = env;
    }
    store = new Redis(url!, { lazyConnect: true, retryStrategy: () => null });
    await store.connect();
    const deadline = Date.now() + 4000;
    while (
      !(first.stats().ready && second.stats().ready) &&
      Date.now() < deadline
    )
      await wait(20);
    expect(first.stats().ready && second.stats().ready).toBe(true);
  });
  afterAll(async () => {
    first?.onModuleDestroy();
    second?.onModuleDestroy();
    try {
      if (keys.size && store?.status === "ready") await store.del(...keys);
    } finally {
      store?.disconnect();
    }
  });

  it("coalesces concurrent requests, shares hits across clients, isolates actors and revisions", async () => {
    const key = spec("1");
    const load = jest.fn(async () => ({ label: "first" }));
    const batch = await Promise.all(
      Array.from({ length: 8 }, () => first.remember(key, load)),
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(first.stats().joined).toBe(7);
    batch[0]!.label = "modified";
    expect(batch[1]!.label).toBe("first");
    const other = jest.fn(async () => ({ label: "other" }));
    await expect(second.remember(key, other)).resolves.toEqual({
      label: "first",
    });
    expect(other).not.toHaveBeenCalled();
    await expect(second.remember(spec("1", "someone"), other)).resolves.toEqual(
      { label: "other" },
    );
    await expect(second.remember(spec("2"), other)).resolves.toEqual({
      label: "other",
    });
    expect(other).toHaveBeenCalledTimes(2);
  });

  it("expires an entry and reloads from the source", async () => {
    const key = spec("short", "reader", 1);
    await first.remember(key, async () => ({ label: "temporary" }));
    const ttl = await store.pttl(redisKey(key));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1000);
    await wait(ttl + 50);
    expect(await store.exists(redisKey(key))).toBe(0);
    await expect(
      second.remember(key, async () => ({ label: "fresh" })),
    ).resolves.toEqual({ label: "fresh" });
  });

  it("falls back to the source for corrupted bytes and wrong response shapes", async () => {
    const warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    try {
      for (const [index, value] of [
        '{"label":false}',
        "invalid json",
      ].entries()) {
        const key = spec("invalid-" + index);
        await store.set(redisKey(key), value, "EX", 30);
        const load = jest.fn(async () => ({ label: "correct" }));
        await expect(first.remember(key, load)).resolves.toEqual({
          label: "correct",
        });
        await expect(second.remember(key, load)).resolves.toEqual({
          label: "correct",
        });
        expect(load).toHaveBeenCalledTimes(1);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
