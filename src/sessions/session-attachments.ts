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
  open,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, posix, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharpModule = require("sharp");
import { operationError } from "../openapi/operation-errors";
import { LEGACY_INPUTS, type InputModality } from "./model-input";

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
  audio?: readonly string[];
  video?: readonly string[];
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

async function recordingKind(
  file: string,
  name: string,
  size: number,
  gemini: boolean,
) {
  if (
    size < 12 ||
    !/\.(?:wav|mp3|m4a|webm|ogg|flac|aac|aiff?|opus|mp4|m4v|mov|avi|mpe?g|3gpp?|wmv|flv)$/i.test(
      name,
    )
  )
    return;
  // The Responses API measures the entire data URL, including base64.
  if (
    !gemini &&
    4 * Math.ceil(size / 3) + "data:audio/mpeg;base64,".length >
      50 * 1024 * 1024
  )
    return;
  // Only read a bounded header. The multipart MIME type and extension are
  // untrusted, and both WebM and Ogg can carry video.
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = buffer.toString("latin1", 0, bytesRead);
    switch (extname(name).toLowerCase()) {
      case ".wav":
        return (
          header.startsWith("RIFF") && header.slice(8, 12) === "WAVE" && "audio"
        );
      case ".mp3":
        return (
          (header.startsWith("ID3") ||
            (buffer[0] === 0xff && (buffer[1]! & 0xe6) === 0xe2)) &&
          "audio"
        );
      case ".m4a":
        return (
          header.slice(4, 8) === "ftyp" &&
          (header.slice(8, 12) === "M4A " || header.includes("soun")) &&
          !header.includes("vide") &&
          "audio"
        );
      case ".opus":
        return (
          gemini &&
          header.startsWith("OggS") &&
          header.includes("OpusHead") &&
          !header.includes("theora") &&
          "audio"
        );
      case ".flac":
        return gemini && header.startsWith("fLaC") && "audio";
      case ".aac":
        return (
          gemini && buffer[0] === 255 && (buffer[1]! & 0xf6) === 0xf0 && "audio"
        );
      case ".aif":
      case ".aiff":
        return (
          gemini &&
          header.startsWith("FORM") &&
          /^AIF[FC]$/.test(header.slice(8, 12)) &&
          "audio"
        );
      case ".ogg":
        return (
          header.startsWith("OggS") &&
          (header.includes("OpusHead") || header.includes("\x01vorbis")) &&
          !header.includes("theora") &&
          "audio"
        );
      case ".webm":
        if (!header.startsWith("\x1a\x45\xdf\xa3") || !header.includes("webm"))
          return;
        if (/V_(VP8|VP9|AV1|MPEG)/.test(header)) return "video";
        return /A_(OPUS|VORBIS)/.test(header) && "audio";
      case ".mov":
      case ".mp4":
      case ".m4v":
      case ".3gp":
      case ".3gpp":
        return (
          header.slice(4, 8) === "ftyp" &&
          !/^(M4A |M4B |avif|heic|mif1)/.test(header.slice(8, 12)) &&
          "video"
        );
      case ".avi":
        return (
          header.startsWith("RIFF") && header.slice(8, 12) === "AVI " && "video"
        );
      case ".mpg":
      case ".mpeg":
        return (
          (header.startsWith("\x00\x00\x01\xba") ||
            header.startsWith("\x00\x00\x01\xb3")) &&
          "video"
        );
      case ".flv":
        return header.startsWith("FLV") && (buffer[4]! & 1) === 1 && "video";
      case ".wmv":
        return header.startsWith("\x30\x26\xb2\x75\x8e\x66\xcf\x11") && "video";
      default:
        return false;
    }
  } finally {
    await handle.close();
  }
}

export async function nativeAttachments(
  cwd: string,
  paths: readonly string[] = [],
  inputs: readonly InputModality[] = LEGACY_INPUTS,
  providerId?: string,
): Promise<CodexAttachments> {
  const images: string[] = [];
  const audio: string[] = [];
  const video: string[] = [];
  for (const path of paths) {
    const file = resolve(cwd, path);
    const [directory, name, ...other] = path.split("/");
    if (
      !directory?.startsWith(directoryPrefix) ||
      path.includes("\\") ||
      !name ||
      name === ".." ||
      other.length ||
      (await realpath(file)) !== file
    )
      throw new Error("A session attachment is unavailable");
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("A session attachment is unavailable");
    if (inputs.includes("audio") || inputs.includes("video")) {
      const kind = await recordingKind(
        file,
        name,
        info.size,
        providerId === "deepmind",
      );
      if (kind && inputs.includes(kind)) {
        if (info.size > 50 * 1024 * 1024) continue;
        if (kind === "audio") audio.push(path);
        else video.push(path);
      }
    }
    if (
      !inputs.includes("image") ||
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
  return {
    paths,
    images,
    ...(audio.length ? { audio } : {}),
    ...(video.length ? { video } : {}),
  };
}

export function attachmentNames(paths: readonly string[]) {
  return paths.map((path) => posix.basename(path));
}
