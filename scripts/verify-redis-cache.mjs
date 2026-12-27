// Exercise the built API cache without reading task data or exposing connection details.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { RedisCache } from "../dist/cache/redis-cache.js";

const cache = new RedisCache();
try {
  const deadline = Date.now() + 10000;
  while (!cache.stats().ready && Date.now() < deadline) await wait(100);
  if (!cache.stats().ready) throw Error("Redis client is not ready");
  const marker = randomUUID();
  const spec = {
    namespace: "release.probe.v1",
    key: [marker],
    ttlSeconds: 30,
    accept: (value) => value === marker,
  };
  await cache.remember(spec, async () => marker);
  const result = await cache.remember(spec, async () => {
    throw Error("Expected a Redis cache hit");
  });
  const { stored, hits } = cache.stats();
  if (result !== marker || stored !== 1 || hits !== 1)
    throw Error("Unexpected Redis cache probe result");
  console.log("Verified Redis cache write and hit using the API client");
} finally {
  cache.onModuleDestroy();
}
