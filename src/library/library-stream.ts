import { BadRequestException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_BYTES } from "./library.dto";

export type MediaFile = { path: string; size: number; sha256: string };
export async function measure(source: Readable, destination?: Writable) {
  const sha = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      size += chunk.length;
      if (size > MAX_BYTES)
        return next(
          new BadRequestException("File exceeds the project file limit"),
        );
      sha.update(chunk);
      next(null, chunk);
    },
  });
  await pipeline(
    source,
    meter,
    destination ??
      new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
  );
  return { size, sha256: sha.digest("hex") };
}
export async function snapshot<T>(
  source: Readable,
  use: (file: MediaFile) => Promise<T>,
) {
  const dir = await mkdtemp(join(tmpdir(), "probox-media-"));
  const path = join(dir, "content");
  try {
    const measured = await measure(
      source,
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
    );
    return await use({ path, ...measured });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
export async function inspectUpload(path: string): Promise<MediaFile> {
  return { path, ...(await measure(createReadStream(path))) };
}
