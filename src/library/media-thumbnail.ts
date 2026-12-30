import {
  NotFoundException,
  ServiceUnavailableException,
  StreamableFile,
} from "@nestjs/common";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import type { AuthenticatedUser } from "../auth/auth.types";
import type { RedisCache } from "../cache/redis-cache";
import { MAX_BYTES } from "./library.dto";
import { hash } from "./library-policy";
import { thumbnail } from "./library-preview";
import { snapshot } from "./library-stream";

type Source = {
  name: string;
  size: number;
  sha256: string;
  open: () => Promise<Readable>;
  raster?: () => Promise<Buffer | undefined>;
};
type CachedThumbnail = { digest: string; data: string };

const unavailable = () => new NotFoundException("Thumbnail unavailable");
const maxOutput = 384 * 1024;
const execute = promisify(execFile);

async function poster(path: string, webm: boolean) {
  // The private, verified snapshot is seekable even for MOV files with a
  // trailing index. Never let the input select a playlist or remote protocol.
  const { stdout } = await execute(
    process.env.PROBOXAI_THUMBNAIL_FFMPEG || "ffmpeg",
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-max_alloc",
      "134217728",
      "-max_pixels",
      "32000000",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-protocol_whitelist",
      "file",
      ...(webm
        ? ["-f", "matroska"]
        : ["-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"]),
      "-i",
      path,
      "-map",
      "0:V:0",
      "-an",
      "-sn",
      "-dn",
      "-frames:v",
      "1",
      "-vf",
      "scale=w='min(512,iw)':h='min(512,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-c:v",
      "libwebp",
      "-quality",
      "76",
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    {
      encoding: "buffer",
      timeout: 10000,
      killSignal: "SIGKILL",
      maxBuffer: maxOutput,
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    },
  );
  return stdout;
}

function webp(bytes: Buffer) {
  return (
    bytes.length >= 20 &&
    bytes.length <= maxOutput &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString("latin1", 8, 15) === "WEBPVP8"
  );
}

// Bound concurrent private snapshots and decoder processes across both routes.
// Reserve a small queue for galleries without accumulating unbounded work.
let running = 0;
const waiting = new Set<() => void>();
async function limited<T>(work: () => Promise<T>) {
  const busy = () => new ServiceUnavailableException("Thumbnail workers busy");
  if (waiting.size >= 12) throw busy();
  if (running >= 2) {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.delete(start);
        reject(busy());
      }, 5000);
      waiting.add(start);
    });
  } else running++;
  try {
    return await work();
  } finally {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else running--;
  }
}

export async function mediaThumbnail(
  cache: RedisCache | undefined,
  actor: AuthenticatedUser,
  kind: "attachment" | "revision",
  project: string,
  id: string,
  authorize: () => Promise<Source>,
) {
  // Authorize before consulting Redis, even if a concurrent request is already
  // rendering the same immutable source. Never cache a permission decision.
  const source = await authorize();
  const ext = extname(source.name).toLowerCase();
  const video = [".mp4", ".mov", ".webm"].includes(ext);
  if (
    (!video && ![".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) ||
    source.size < 1 ||
    source.size > (video ? MAX_BYTES : 64 * 1024 ** 2)
  )
    throw unavailable();

  const key = [
    actor.workspaceId,
    actor.id,
    project,
    kind,
    id,
    source.sha256,
    source.size,
    ext,
  ];
  const checksum = (data: string) => hash(JSON.stringify(key) + data);
  const encode = async (output: Promise<Buffer | null>) => {
    const bytes = await output.catch(() => null);
    if (!bytes || !webp(bytes)) throw unavailable();
    const data = bytes.toString("base64");
    return { digest: checksum(data), data };
  };
  const load = () =>
    limited(async () => {
      const raster = !video && (await source.raster?.());
      if (raster) return encode(thumbnail(raster, "webp"));
      const stream = await source.open();
      return snapshot(stream, async (file) => {
        if (file.sha256 !== source.sha256 || file.size !== source.size)
          throw unavailable();
        return encode(
          video
            ? poster(file.path, ext === ".webm")
            : thumbnail(await readFile(file.path), "webp"),
        );
      });
    });
  const { data } = cache
    ? await cache.remember(
        {
          namespace: "media-thumbnail-v1",
          key,
          ttlSeconds: 3600,
          accept: (value): value is CachedThumbnail => {
            const item = value as CachedThumbnail | null;
            return (
              typeof item?.data === "string" &&
              item.data.length <= (maxOutput * 4) / 3 &&
              item.digest === checksum(item.data) &&
              webp(Buffer.from(item.data, "base64"))
            );
          },
        },
        load,
      )
    : await load();
  // Access may have changed while queued, rendering, or joining another read.
  const current = await authorize();
  if (current.sha256 !== source.sha256 || current.size !== source.size)
    throw unavailable();
  const bytes = Buffer.from(data, "base64");
  return new StreamableFile(bytes, {
    type: "image/webp",
    length: bytes.length,
  });
}
