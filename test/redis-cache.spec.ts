import { Logger } from "@nestjs/common";
import Redis from "ioredis";
import { CacheRead, RedisCache } from "../src/cache/redis-cache";

jest.mock("ioredis", () => ({ __esModule: true, default: jest.fn() }));

type Card = { labels: string[] };
const spec: CacheRead<Card> = {
  namespace: "cards-v1",
  key: ["workspace", "actor", "board", "revision"],
  ttlSeconds: 30,
  accept: (value): value is Card =>
    !!value &&
    typeof value === "object" &&
    "labels" in value &&
    Array.isArray(value.labels) &&
    value.labels.every((v) => typeof v === "string"),
};

describe("RedisCache", () => {
  const env = process.env;
  const client = {
    status: "ready",
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    on: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
  };
  const load = jest.fn(async (): Promise<Card> => ({ labels: ["actual"] }));
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    process.env = {
      ...env,
      REDIS_URL: "redis://localhost",
      REDIS_PREFIX: "tests",
    };
    client.status = "ready";
    client.get.mockResolvedValue(null);
    client.set.mockResolvedValue("OK");
    jest.mocked(Redis).mockImplementation(() => client as unknown as Redis);
  });
  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });

  it("coalesces simultaneous loads without Redis and isolates returned objects", async () => {
    delete process.env.REDIS_URL;
    const cache = new RedisCache();
    const [first, second] = await Promise.all([
      cache.remember(spec, load),
      cache.remember(spec, load),
    ]);
    first.labels.push("changed");
    expect(second.labels).toEqual(["actual"]);
    expect(Redis).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ ready: false, bypass: 1, joined: 1 });
    await cache.remember(spec, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps authorization scope, resource revision and namespace separate in flight", async () => {
    const cache = new RedisCache();
    const keys = [
      spec,
      { ...spec, key: ["other", "actor", "board", "revision"] },
      { ...spec, key: ["workspace", "other", "board", "revision"] },
      { ...spec, key: ["workspace", "actor", "board", "newer"] },
      { ...spec, namespace: "cards-v2" },
    ];
    await Promise.all(keys.map((key) => cache.remember(key, load)));
    const names = client.get.mock.calls.map(([key]) => key);
    expect(new Set(names).size).toBe(keys.length);
    expect(
      names.every((key) => /^tests:cards-v[12]:[0-9a-f]{64}$/.test(key)),
    ).toBe(true);
    expect(load).toHaveBeenCalledTimes(keys.length);
  });

  it("does not warm from producer failures or retain a failed in-flight read", async () => {
    const cache = new RedisCache();
    const error = new Error("store unavailable");
    load.mockRejectedValueOnce(error);
    const results = await Promise.allSettled([
      cache.remember(spec, load),
      cache.remember(spec, load),
    ]);
    expect(results).toEqual(
      Array(2).fill({ status: "rejected", reason: error }),
    );
    expect(client.set).not.toHaveBeenCalled();
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["actual"],
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(client.set).toHaveBeenCalledTimes(1);
    expect(client.set).toHaveBeenCalledWith(
      expect.any(String),
      JSON.stringify({ labels: ["actual"] }),
      "EX",
      30,
    );
  });

  it("uses the loader during reconnects and on read and write failures", async () => {
    client.status = "reconnecting";
    const cache = new RedisCache();
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["actual"],
    });
    expect(client.get).not.toHaveBeenCalled();
    client.status = "ready";
    client.get.mockRejectedValueOnce(new Error("timeout"));
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["actual"],
    });
    client.set.mockRejectedValueOnce(new Error("write failed"));
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["actual"],
    });
    expect(cache.stats()).toMatchObject({ errors: 2, hits: 0, stored: 0 });
    expect(load).toHaveBeenCalledTimes(3);
    cache.onModuleDestroy();
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    "{broken",
    '{"labels":[1]}',
    JSON.stringify({ labels: ["🚗".repeat(262144)] }),
  ])("ignores malformed, invalid or oversize data (case %#)", async (raw) => {
    const cache = new RedisCache();
    client.get.mockResolvedValueOnce(raw);
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["actual"],
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats().hits).toBe(0);
  });

  it("bypasses oversized writes and does not call the loader on valid hits", async () => {
    const cache = new RedisCache();
    const large = { labels: ["🚗".repeat(262144)] };
    load.mockResolvedValueOnce(large);
    await expect(cache.remember(spec, load)).resolves.toBe(large);
    expect(client.set).not.toHaveBeenCalled();
    client.get.mockResolvedValueOnce('{"labels":["cached"]}');
    await expect(cache.remember(spec, load)).resolves.toEqual({
      labels: ["cached"],
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ bypass: 1, hits: 1 });
  });

  it("rejects invalid configuration, namespace and TTL before touching the store", async () => {
    const cache = new RedisCache();
    for (const overrides of [
      { namespace: "bad/name" },
      { key: [] },
      { key: [NaN] },
      { ttlSeconds: 0 },
      { ttlSeconds: 86401 },
      { ttlSeconds: 1.5 },
    ])
      await expect(
        cache.remember({ ...spec, ...overrides }, load),
      ).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
    expect(client.get).not.toHaveBeenCalled();
    process.env.REDIS_PREFIX = "bad prefix";
    expect(() => new RedisCache()).toThrow();
    process.env.REDIS_PREFIX = "ok";
    process.env.REDIS_URL = "https://localhost";
    expect(() => new RedisCache()).toThrow();
  });
});
