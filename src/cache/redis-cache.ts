import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { createHash } from "node:crypto";
import Redis from "ioredis";

export interface CacheRead<T> {
  /** Versioned resource name. Never include client-controlled text here. */
  namespace: string;
  /** Include tenant, authorization scope, stable arguments, and durable revision. */
  key: readonly (string | number | boolean | null)[];
  ttlSeconds: number;
  accept: (value: unknown) => value is T;
}

const MAX_BYTES = 1024 * 1024;
const MAX_IN_FLIGHT = 512;

/** Cache immutable JSON projections only. Authorization belongs before remember().
 * Only a producer failure should fail a request. No offline queue or stale fallback.
 */
@Injectable()
export class RedisCache implements OnModuleDestroy {
  private readonly logger = new Logger(RedisCache.name);
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly prefix = process.env.REDIS_PREFIX || "proboxai";
  private readonly client?: Redis;
  private lastWarning = 0;
  private readonly counters = {
    hits: 0,
    misses: 0,
    joined: 0,
    bypass: 0,
    errors: 0,
    stored: 0,
  };

  constructor() {
    const url = process.env.REDIS_URL;
    if (!url) return;
    if (
      !/^rediss?:\/\//.test(url) ||
      !/^[a-zA-Z0-9:._-]{1,80}$/.test(this.prefix)
    )
      throw new Error("Invalid Redis cache configuration");
    this.client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 1500,
      commandTimeout: 100,
      autoResendUnfulfilledCommands: false,
      retryStrategy: (attempt) =>
        Math.min(15000, 250 * 2 ** Math.min(attempt, 6)) +
        Math.floor(Math.random() * 250),
    });
    this.client.on("error", () => this.failed());
    void this.client.connect().catch(() => this.failed());
  }

  stats() {
    return { ...this.counters, ready: this.client?.status === "ready" };
  }

  private failed() {
    this.counters.errors++;
    if (Date.now() - this.lastWarning > 60000) {
      this.lastWarning = Date.now();
      this.logger.warn(
        "Redis cache unavailable or invalid data received. Using the authoritative store.",
      );
    }
  }

  async remember<T>(spec: CacheRead<T>, load: () => Promise<T>): Promise<T> {
    if (
      !/^[a-zA-Z0-9._-]{1,80}$/.test(spec.namespace) ||
      !spec.key.length ||
      spec.key.some(
        (part) => typeof part === "number" && !Number.isFinite(part),
      ) ||
      !Number.isSafeInteger(spec.ttlSeconds) ||
      spec.ttlSeconds < 1 ||
      spec.ttlSeconds > 86400
    )
      throw new Error("Invalid cache namespace, key or TTL");
    const key = [
      this.prefix,
      spec.namespace,
      createHash("sha256").update(JSON.stringify(spec.key)).digest("hex"),
    ].join(":");
    const existing = this.pending.get(key);
    if (existing) {
      this.counters.joined++;
      return structuredClone((await existing) as T);
    }
    const result = this.readThrough(key, spec, load);
    if (this.pending.size >= MAX_IN_FLIGHT) return result;
    this.pending.set(key, result);
    try {
      return await result;
    } finally {
      this.pending.delete(key);
    }
  }

  private async readThrough<T>(
    key: string,
    spec: CacheRead<T>,
    load: () => Promise<T>,
  ): Promise<T> {
    const client = this.client;
    if (client?.status !== "ready") {
      this.counters.bypass++;
      return load();
    }
    let raw: string | null;
    try {
      raw = await client.get(key);
    } catch {
      this.failed();
      return load();
    }
    try {
      if (raw !== null && Buffer.byteLength(raw) <= MAX_BYTES) {
        const parsed: unknown = JSON.parse(raw);
        if (spec.accept(parsed)) {
          this.counters.hits++;
          return parsed;
        }
        this.failed();
      }
    } catch {
      // Repair a corrupt entry from the authorized producer.
      this.failed();
    }
    this.counters.misses++;
    const value = await load();
    try {
      const encoded = JSON.stringify(value);
      if (Buffer.byteLength(encoded) <= MAX_BYTES) {
        await client.set(key, encoded, "EX", spec.ttlSeconds);
        this.counters.stored++;
      } else this.counters.bypass++;
    } catch {
      this.failed();
    }
    return value;
  }

  onModuleDestroy() {
    this.client?.disconnect();
  }
}
