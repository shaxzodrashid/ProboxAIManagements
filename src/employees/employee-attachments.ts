import {
  BadRequestException,
  ConflictException,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  Prisma,
  type EmployeeAttachment,
  type ProjectEmployee,
  type LibraryRevision,
} from "@prisma/client";
import { libraryAccess } from "../library/library-policy";
import { liveRevisions } from "./employee-sources";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import sharpModule = require("sharp");
import { SessionAttachmentInterceptor } from "../sessions/session-attachment.interceptor";
import type { IncomingAttachment } from "../sessions/session-attachments";
import { historyText } from "../sessions/session-history";
import { Tx, unavailable } from "./employee-access";
import { searchSources, sourceRefs, type SourceRef } from "./employee-search";
import { keywordsOf } from "./employee-terms";
import { tableProfile } from "./employee-documents";
import type { ModelRoute } from "./employee-model-catalog";

const sharp = sharpModule as unknown as typeof sharpModule.default;
const MiB = 1024 * 1024;
export const attachmentLimits = {
  count: 6,
  perFile: 12 * MiB,
  total: 24 * MiB,
};
const sizeError = () =>
  new PayloadTooLargeException(
    "Attach up to 6 files, 12 MiB each and 24 MiB in total.",
  );
@Injectable()
export class EmployeeAttachmentInterceptor extends SessionAttachmentInterceptor {
  protected override readonly limits = { ...attachmentLimits, sizeError };
}

export type PreparedFile = Omit<
  EmployeeAttachment,
  "id" | "messageId" | "position"
>;
export const attachmentFields = {
  id: true,
  messageId: true,
  name: true,
  size: true,
  mime: true,
  sha256: true,
  libraryRevisionId: true,
  truncated: true,
} as const;
export type AttachmentMeta = Pick<
  EmployeeAttachment,
  keyof typeof attachmentFields
>;
export const fileRef = (
  f: Pick<AttachmentMeta, "id" | "sha256">,
): SourceRef => ({ type: "attachment", id: f.id, version: f.sha256 });
export const attachmentPath = (projectId: string, id: string) =>
  "/projects/" + projectId + "/employee/attachments/" + id;
export const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const invalid = () =>
  new BadRequestException(
    "Attach readable UTF-8 text, a supported image, PDF, DOCX, XLSX, PPTX, MP3, WAV, OGG, FLAC, MP4, MOV or WebM.",
  );
const documents: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export const textMimes: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
};
let readers = 0;
const mediaTypes = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
} as const;
type MediaMime = (typeof mediaTypes)[keyof typeof mediaTypes];
function mediaMime(extension: string, bytes: Buffer) {
  if (!Object.hasOwn(mediaTypes, extension)) return;
  const header = bytes.subarray(0, 12).toString("latin1");
  const signature: Record<keyof typeof mediaTypes, boolean> = {
    mp3:
      header.startsWith("ID3") ||
      (bytes[0] === 255 && (bytes[1]! & 224) === 224),
    wav: header.startsWith("RIFF") && header.endsWith("WAVE"),
    ogg: header.startsWith("OggS"),
    flac: header.startsWith("fLaC"),
    mp4: header.slice(4, 8) === "ftyp",
    mov: header.slice(4, 8) === "ftyp",
    webm: bytes.subarray(0, 4).toString("hex") === "1a45dfa3",
  };
  const key = extension as keyof typeof mediaTypes;
  if (bytes.length < 12 || !signature[key]) throw invalid();
  return mediaTypes[key];
}
async function readDocument(
  format: string,
  bytes: Buffer,
): Promise<{ text: string; truncated: boolean }> {
  if (readers >= 3)
    throw new ServiceUnavailableException(
      "Document readers are busy. Retry this upload.",
    );
  readers++;
  try {
    return await new Promise((ok, fail) => {
      const script = resolve(__dirname, "../../scripts/employee-document.mjs");
      const child = execFile(
        process.execPath,
        [
          "--max-old-space-size=192",
          "--disallow-code-generation-from-strings",
          "--permission",
          "--allow-fs-read=" + script,
          "--allow-fs-read=" + resolve(__dirname, "../../package.json"),
          "--allow-fs-read=" + resolve(__dirname, "../../node_modules"),
          ...(format === "pdf" ? ["--allow-addons"] : []),
          script,
          format,
        ],
        {
          timeout: 15000,
          killSignal: "SIGKILL",
          windowsHide: true,
          maxBuffer: 2 * MiB,
          env: { SystemRoot: process.env.SystemRoot },
        },
        (err, out) => {
          if (err) return fail(invalid());
          try {
            ok(JSON.parse(out));
          } catch {
            fail(invalid());
          }
        },
      );
      child.stdin!.on("error", () => {}).end(bytes);
    });
  } finally {
    readers--;
  }
}
export async function prepareAttachment(
  name: string,
  bytes: Buffer<ArrayBuffer>,
): Promise<PreparedFile> {
  if (!bytes.length) throw invalid();
  if (bytes.length > attachmentLimits.perFile) throw sizeError();
  const extension = extname(name).toLowerCase().slice(1);
  const base = {
    name,
    libraryRevisionId: null,
    size: bytes.length,
    bytes,
    sha256: digest(bytes),
    truncated: false,
    preview: null,
    excerpt: null,
  };
  if (historyText(name) !== name) throw invalid();
  const media = mediaMime(extension, bytes);
  if (media) return { ...base, mime: media };
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(extension)) {
    try {
      const format = extension === "jpg" ? "jpeg" : extension;
      const signatures: Record<string, string> = {
        png: "89504e470d0a1a0a",
        jpeg: "ffd8ff",
        gif: "47494638",
        webp: "52494646",
      };
      if (
        !bytes.subarray(0, 12).toString("hex").startsWith(signatures[format]!)
      )
        throw invalid();
      const image = sharp(bytes, {
        limitInputPixels: 32000000,
        pages: 1,
        failOn: "error",
      });
      const info = await image.metadata();
      if (info.format !== format) throw invalid();
      const preview = await image
        .rotate()
        .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#fff" })
        .jpeg({ quality: 88 })
        .toBuffer();
      return {
        ...base,
        mime: "image/" + format,
        preview,
        truncated: (info.pages ?? 1) > 1,
      };
    } catch {
      throw invalid();
    }
  }
  let text: string,
    truncated = false,
    mime: string;
  if (Object.hasOwn(documents, extension)) {
    mime = documents[extension]!;
    if (
      extension === "pdf" &&
      !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
    )
      throw invalid();
    ({ text, truncated } = await readDocument(extension, bytes));
  } else {
    try {
      text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    } catch {
      throw invalid();
    }
    if (/(?![\t\r\n\f])\p{Cc}/u.test(text) || !text.trim()) throw invalid();
    mime = Object.hasOwn(textMimes, extension)
      ? textMimes[extension]!
      : "text/plain";
    truncated = text.length > 240000;
  }
  const excerpt = historyText(text.slice(0, 240000).replaceAll("\0", ""))
    .slice(0, 240000)
    .replace(/[\uD800-\uDBFF]$/u, "");
  return { ...base, mime, excerpt: excerpt || null, truncated };
}
export async function fileRevisions(tx: Tx, e: ProjectEmployee, ids: string[]) {
  if (!ids.length) return [];
  if (ids.length > attachmentLimits.count || new Set(ids).size !== ids.length)
    throw new BadRequestException("Choose up to six distinct revisions");
  await libraryAccess(tx, e.ownerId, e.projectId);
  const rows = await tx.$queryRaw<
    Pick<
      LibraryRevision,
      "id" | "requestedName" | "objectKey" | "size" | "sha256"
    >[]
  >(Prisma.sql`
    SELECT * FROM (${liveRevisions(e.projectId)}) d WHERE d.id=ANY(${ids}::text[])`);
  if (rows.length !== ids.length) throw unavailable();
  return ids.map((id) => rows.find((row) => row.id === id)!);
}
export async function prepareAttachments(
  files: IncomingAttachment[],
  revisions: Awaited<ReturnType<typeof fileRevisions>> = [],
  load?: (key: string, hash: string, size: number) => Promise<Buffer>,
) {
  if (
    files.length + revisions.length > attachmentLimits.count ||
    revisions.some((f) => f.size > attachmentLimits.perFile) ||
    [...files, ...revisions].reduce((n, f) => n + f.size, 0) >
      attachmentLimits.total
  )
    throw sizeError();
  const result: PreparedFile[] = [];
  for (const f of files) {
    const prepared = await prepareAttachment(f.name, await readFile(f.path));
    if (prepared.size !== f.size || prepared.sha256 !== f.sha256)
      throw invalid();
    result.push(prepared);
  }
  for (const r of revisions) {
    if (!load) throw new ServiceUnavailableException("Library unavailable");
    const bytes = await load(r.objectKey, r.sha256, r.size);
    if (bytes.length !== r.size || digest(bytes) !== r.sha256)
      throw new ConflictException("SOURCE_CHANGED");
    const parsed = await prepareAttachment(r.requestedName, Buffer.from(bytes));
    result.push({ ...parsed, libraryRevisionId: r.id, bytes: null });
  }
  return result;
}

export async function attach(
  tx: Tx,
  e: ProjectEmployee,
  messageId: string,
  files: PreparedFile[],
) {
  if (!files.length) return [];
  // Called under the workspace write lock, including document deliveries.
  const used = await tx.employeeAttachment.aggregate({
    where: { message: { topic: { employeeId: e.id } } },
    _sum: { size: true },
  });
  if ((used._sum.size ?? 0) + files.reduce((n, f) => n + f.size, 0) > 512 * MiB)
    throw new ConflictException("ATTACHMENT_STORAGE_FULL");
  const refs: SourceRef[] = [];
  for (const [position, file] of files.entries()) {
    const row = await tx.employeeAttachment.create({
      data: { ...file, messageId, position },
      select: attachmentFields,
    });
    refs.push(fileRef(row));
  }
  return refs;
}
// Check ownership and source visibility even for a cached thumbnail. Avoid
// fetching the original bytea column when only the immutable digest is needed.
export async function authorizedAttachment(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  id: string,
  includeBytes = false,
) {
  const row = await tx.employeeAttachment.findFirst({
    where: {
      id,
      bytes: { not: null },
      message: { topic: { employeeId: e.id } },
    },
    select: {
      name: true,
      size: true,
      bytes: includeBytes,
      sha256: true,
      message: { select: { resultWork: { select: { sourceRefs: true } } } },
    },
  });
  if (!row) throw unavailable();
  const refs = sourceRefs(row.message.resultWork?.sourceRefs);
  if (
    refs.length &&
    (await searchSources(tx, e, grants, { q: "" }, refs)).length !== refs.length
  )
    throw unavailable();
  return row;
}
export async function downloadAttachment(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  id: string,
) {
  const row = await authorizedAttachment(tx, e, grants, id, true);
  if (!row.bytes || digest(row.bytes) !== row.sha256) throw unavailable();
  return { name: row.name, bytes: Buffer.from(row.bytes) };
}

// Keep the header and end, then spend the remaining budget on matching
// passages. Offsets refer to the redacted extraction, never filesystem paths.
export function filePassages(text: string, query: string, budget: number) {
  if (text.length <= budget) return [{ offset: 0, text }];
  const terms = keywordsOf(query)
    .filter((t) => t.length > 2)
    .slice(0, 12);
  const width = Math.floor(budget / 5);
  const windows = [];
  for (let offset = width; offset < text.length - width; offset += width) {
    const chunk = text
      .slice(offset, Math.min(offset + width, text.length - width))
      .toLowerCase();
    windows.push({
      offset,
      score: terms.filter((t) => chunk.includes(t)).length,
    });
  }
  return [
    0,
    ...windows
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((w) => w.offset),
    text.length - width,
  ]
    .sort((a, b) => a - b)
    .map((offset, i, a) => ({
      offset,
      text: text.slice(
        offset,
        Math.min(offset + width, a[i + 1] ?? text.length),
      ),
    }));
}
export type FilePart = {
  name: string;
  mime: "image/jpeg" | "application/pdf" | MediaMime;
  data: string;
};
export async function attachmentContext(
  tx: Tx,
  e: ProjectEmployee,
  refs: SourceRef[],
  query: string,
  provider: ModelRoute["providerId"] | null,
) {
  const ids = refs.filter((r) => r.type === "attachment").map((r) => r.id);
  const parts: FilePart[] = [];
  if (!ids.length) return { parts, files: [] };
  const rows = await tx.employeeAttachment.findMany({
    where: {
      id: { in: ids.slice(0, 12) },
      message: { topic: { employeeId: e.id } },
    },
    select: { ...attachmentFields, excerpt: true, preview: true },
  });
  let room = provider ? 14 * MiB : 0;
  const files = [];
  for (const [i, id] of ids.entries()) {
    const f = rows.find((row) => row.id === id);
    if (!f) {
      if (i < 12) throw new ConflictException("SOURCE_CHANGED");
      files.push({
        id,
        omitted:
          "Too many prior attachments. Ask the owner to select the relevant file.",
      });
      continue;
    }
    const { excerpt, preview, ...meta } = f;
    let visual = false;
    const inline =
      provider === "deepmind"
        ? Object.values(mediaTypes).find((mime) => mime === f.mime)
        : undefined;
    if (preview && preview.byteLength <= room) {
      parts.push({
        name: f.name,
        mime: "image/jpeg",
        data: Buffer.from(preview).toString("base64"),
      });
      room -= preview.byteLength;
      visual = true;
    } else if (
      !f.libraryRevisionId &&
      f.size <= room &&
      (inline ||
        (f.mime === "application/pdf" &&
          provider !== "gateway" &&
          (!excerpt ||
            (excerpt.includes("[No text layer]") &&
              !excerpt.includes("[REDACTED")))))
    ) {
      const { bytes } = await tx.employeeAttachment.findUniqueOrThrow({
        where: { id },
        select: { bytes: true },
      });
      if (!bytes || digest(bytes) !== f.sha256)
        throw new ConflictException("SOURCE_CHANGED");
      parts.push({
        name: f.name,
        mime: inline ?? "application/pdf",
        data: Buffer.from(bytes).toString("base64"),
      });
      room -= bytes.byteLength;
      visual = true;
    }
    const budget = Math.floor(36000 / rows.length);
    files.push({
      ...meta,
      visual,
      characters: excerpt?.length ?? 0,
      ...(excerpt
        ? {
            passages: filePassages(excerpt, query, budget),
            ...(!f.truncated
              ? { verifiedTable: tableProfile(excerpt, f.mime) }
              : {}),
            partial: excerpt.length > budget || f.truncated,
          }
        : !visual
          ? {
              unavailable:
                "No readable content for this file on this model. Explain the limitation. Ask for a transcript, readable export or smaller image. Do not guess.",
            }
          : {}),
    });
  }
  return { files, parts };
}
