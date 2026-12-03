import {
  BadRequestException,
  Logger,
  PayloadTooLargeException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, posix, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharpModule = require("sharp");
import { operationError } from "../openapi/operation-errors";

export const SESSION_ATTACHMENT_COUNT = 10;
export const SESSION_ATTACHMENT_BYTES = 512 * 1024 * 1024;
export const SESSION_ATTACHMENT_TIMEOUT_MS = 15 * 60_000;
const directoryPrefix = ".proboxai-attachments-";
const logger = new Logger("SessionAttachments");
// Sharp's CommonJS entry exports the callable directly.
const sharp = sharpModule as unknown as typeof sharpModule.default;

export interface IncomingAttachment {
  path: string;
  name: string;
  sha256: string;
  size: number;
}

export interface CodexAttachments {
  paths: readonly string[];
  images: readonly string[];
}

export const attachmentSizeError = () =>
  new PayloadTooLargeException("Session attachments may total up to 512 MiB.");

export async function withAttachmentTemp<T>(
  action: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "proboxai-upload-"));
  try {
    return await action(directory);
  } finally {
    await removeAttachmentDirectory(directory);
  }
}

async function removeAttachmentDirectory(directory: string) {
  await rm(directory, { recursive: true, force: true }).catch(() => {
    logger.warn("Could not clean up temporary session attachments");
  });
}

export async function receiveAttachment(
  directory: string,
  name: string,
  source: Readable,
  countBytes: (bytes: number) => void,
): Promise<IncomingAttachment> {
  const path = join(directory, randomUUID());
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          countBytes(chunk.length);
          size += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    }),
    createWriteStream(path, { flags: "wx", mode: 0o600 }),
  );
  return {
    path,
    name: safeAttachmentName(name),
    sha256: hash.digest("hex"),
    size,
  };
}

function safeAttachmentName(original: string) {
  let name = posix
    .basename(original.replaceAll("\\", "/"))
    .normalize("NFC")
    .replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!name) return "attachment";
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))
    name = "_" + name;
  const extension = [...extname(name)].slice(0, 20).join("");
  if (Buffer.byteLength(name) <= 180) return name;
  let stem = "";
  for (const character of name.slice(0, name.length - extname(name).length)) {
    if (Buffer.byteLength(stem + character + extension) > 180) break;
    stem += character;
  }
  return (stem.trimEnd() || "attachment") + extension;
}

export class WorkspaceAttachments {
  private directory?: string;
  readonly fingerprint: string | undefined;

  get count() {
    return this.incoming.length;
  }

  constructor(private readonly incoming: readonly IncomingAttachment[] = []) {
    if (incoming.length > SESSION_ATTACHMENT_COUNT)
      throw new BadRequestException("Attach up to 10 files per message.");
    if (
      incoming.reduce((sum, file) => sum + file.size, 0) >
      SESSION_ATTACHMENT_BYTES
    )
      throw attachmentSizeError();
    if (incoming.length) {
      this.fingerprint = createHash("sha256")
        .update(
          JSON.stringify(incoming.map(({ name, sha256 }) => [name, sha256])),
        )
        .digest("hex");
    }
  }

  async save(cwd: string): Promise<string[]> {
    if (!this.incoming.length) return [];
    try {
      if ((await realpath(cwd)) !== cwd)
        throw new Error("Workspace moved before attachment write");
      // A fresh directory keeps originals together and keeps uploaded names away
      // from existing files, executable paths, and Git configuration.
      const directory = await mkdtemp(join(cwd, directoryPrefix));
      this.directory = directory;
      const paths: string[] = [];
      const names = new Set<string>();
      for (const file of this.incoming) {
        let name = file.name;
        const extension = extname(name);
        const stem = name.slice(0, name.length - extension.length);
        for (let suffix = 2; names.has(name.toLowerCase()); suffix++)
          name = `${stem} (${suffix})${extension}`;
        names.add(name.toLowerCase());
        const destination = join(directory, name);
        await copyFile(file.path, destination, constants.COPYFILE_EXCL);
        await chmod(destination, 0o644);
        paths.push(posix.join(basename(directory), name));
      }
      // The project mount can be read by a non-root container UID.
      await chmod(directory, 0o755);
      return paths;
    } catch {
      await this.discard();
      throw operationError(
        400,
        "SESSION_ATTACHMENT_WRITE_FAILED",
        "Could not save attachments in the session working directory.",
        "saveSessionAttachments",
        "files",
      );
    }
  }

  async discard() {
    if (this.directory) {
      const directory = this.directory;
      this.directory = undefined;
      // Avoid following a different workspace path if it was moved externally.
      if ((await realpath(directory).catch(() => null)) === directory)
        await removeAttachmentDirectory(directory);
    }
  }
}

export function attachmentPrompt(
  prompt: string,
  paths: readonly string[] = [],
) {
  if (!paths.length) return prompt;
  const tags = paths.map((path) => {
    const relative = `./${path}`;
    return "@" + (/\s/u.test(relative) ? JSON.stringify(relative) : relative);
  });
  return prompt ? tags.join("\n") + "\n\n" + prompt : tags.join("\n");
}

export async function nativeAttachmentImages(
  cwd: string,
  paths: readonly string[] = [],
): Promise<string[]> {
  const images: string[] = [];
  for (const path of paths) {
    const file = resolve(cwd, path);
    const [directory, name, ...other] = path.split("/");
    if (
      !directory?.startsWith(directoryPrefix) ||
      !name ||
      other.length ||
      (await realpath(file)) !== file
    )
      throw new Error("A session attachment is unavailable");
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("A session attachment is unavailable");
    if (
      info.size > 20 * 1024 * 1024 ||
      !/\.(?:png|jpe?g|gif|webp)$/i.test(name)
    )
      continue;
    const image = await sharp(file, { limitInputPixels: 40_000_000 })
      .metadata()
      .catch(() => null);
    if (
      image &&
      ["jpeg", "png", "gif", "webp"].includes(image.format) &&
      image.width * image.height <= 40_000_000
    )
      images.push(path);
  }
  return images;
}

export function attachmentNames(paths: readonly string[]) {
  return paths.map((path) => posix.basename(path));
}
