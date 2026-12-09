import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  hasPermission,
  Permissions,
} from "../authorization/permission.catalog";
import { projectReadAccess } from "../authorization/project-read-access";
import {
  normalizeProjectRelativePath,
  WorkspacePathPolicy,
} from "./workspace-path-policy.service";

export const inspectionRevisionPattern = /^[a-f0-9]{64}$/;
export const inspectionLayerPattern = /^lyr_[a-f0-9-]{36}$/;
const MAX_PREVIEW_EDGE = 1536;
const MAX_PSD_BYTES = 1024 ** 3;
const MAX_MAP_BYTES = 2 * MAX_PREVIEW_EDGE ** 2 + 16_384;
const inflate = promisify(gunzip);

type Actor = {
  id: string;
  workspaceId: string;
  permissions: readonly string[];
};
export type InspectionAsset = "preview" | "pick-map";
export type InspectionLayer = {
  id: string;
  ordinal: number;
  name: string;
  bounds: [number, number, number, number];
};
export type InspectionManifest = {
  schema_version: 1;
  document_id: string;
  source_revision: number;
  export_id: string;
  psd_sha256: string;
  width: number;
  height: number;
  alpha_threshold: 16;
  preview: { sha256: string };
  pick_map: {
    encoding: "gzip-u16le-row-major";
    sha256: string;
    decoded_sha256: string;
  };
  layers: InspectionLayer[];
};
export type InspectionLookup =
  | {
      status: "ready";
      revisionId: string;
      fileName: string;
      manifest: InspectionManifest;
    }
  | { status: "unsupported" | "unavailable" };

/** Authorize the original file before touching its companion or exposing metadata. */
export async function inspectionFile(
  db: Pick<Prisma.TransactionClient, "project">,
  paths: WorkspacePathPolicy,
  actor: Actor,
  projectId: string,
  inputPath: string,
) {
  if (!hasPermission(actor, Permissions.PROJECT_FILES_READ))
    throw new ForbiddenException("Project file access is required");
  const project = await db.project.findFirst({
    where: { id: projectId, workspaceId: actor.workspaceId },
    select: {
      directoryName: true,
      readAccessEnabled: true,
      status: true,
      members: { select: { userId: true } },
      department: { select: { homePath: true } },
    },
  });
  if (!project) throw new NotFoundException("Project not found");
  if (!projectReadAccess(actor, project).allowed)
    throw new ForbiddenException("You do not have access to this project");
  if (project.status !== "READY")
    throw new ConflictException("Project files are unavailable");
  const relative = normalizeProjectRelativePath(inputPath);
  if (
    extname(relative).toLowerCase() !== ".psd" ||
    relative
      .split("/")
      .some((part) => part.includes(":") || /[ .]$/.test(part)) ||
    relative.startsWith(".proboxai-trash/")
  )
    throw new BadRequestException(
      "A project-relative PSD file path is required",
    );
  const home = paths.validateDepartmentHome(project.department.homePath);
  const target = paths.resolveProjectRelative(
    join(home, project.directoryName),
    relative,
    false,
  ).target;
  try {
    await paths.assertExistingAncestorsSafe(dirname(target));
    if (!(await lstat(target)).isFile()) throw new Error();
  } catch {
    throw new NotFoundException("PSD file not found");
  }
  return target;
}

export async function readInspection(
  paths: WorkspacePathPolicy,
  psd: string,
  revisionId?: string,
): Promise<InspectionLookup> {
  if (revisionId !== undefined && !isRevision(revisionId))
    throw new BadRequestException("Invalid layer inspection revision");
  const directory = psd + ".layers";
  let revision = revisionId;
  try {
    if (!revision) {
      const pointer = asObject(
        JSON.parse(
          (
            await readBounded(paths, join(directory, "current.json"), 512)
          ).toString("utf8"),
        ),
      );
      if (!isRevision(pointer.revision_id)) return { status: "unavailable" };
      revision = pointer.revision_id;
    }
    const bytes = await readBounded(
      paths,
      join(directory, revision, "manifest.json"),
      512 * 1024,
    );
    if (sha256(bytes) !== revision) return { status: "unavailable" };
    const json = asObject(JSON.parse(bytes.toString("utf8")));
    if (json.schema_version !== 1) return { status: "unsupported" };
    const manifest = parseInspectionManifest(json);
    if (!manifest) return { status: "unavailable" };
    if (
      !revisionId &&
      (await hashCurrentPsd(paths, psd)) !== manifest.psd_sha256
    )
      return { status: "unavailable" };
    return {
      status: "ready",
      fileName: basename(psd),
      revisionId: revision,
      manifest,
    };
  } catch (error) {
    if (!revision && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { status: "unsupported" };
    return { status: "unavailable" };
  }
}

export async function readInspectionAsset(
  paths: WorkspacePathPolicy,
  psd: string,
  ready: Extract<InspectionLookup, { status: "ready" }>,
  asset: InspectionAsset,
) {
  const { manifest, revisionId } = ready;
  const directory = join(psd + ".layers", revisionId);
  const { width, height } = manifest;
  try {
    if (asset === "preview") {
      const bytes = await readBounded(
        paths,
        join(directory, "preview.png"),
        12 * 1024 ** 2,
      );
      if (
        bytes.length < 33 ||
        !bytes
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        bytes.toString("ascii", 12, 16) !== "IHDR" ||
        bytes.readUInt32BE(16) !== width ||
        bytes.readUInt32BE(20) !== height ||
        sha256(bytes) !== manifest.preview.sha256
      )
        throw new Error();
      return bytes;
    }
    const compressed = await readBounded(
      paths,
      join(directory, "pick-map.u16.gz"),
      MAX_MAP_BYTES,
    );
    if (sha256(compressed) !== manifest.pick_map.sha256) throw new Error();
    const expectedLength = 2 * width * height;
    const map = await inflate(compressed, { maxOutputLength: expectedLength });
    if (
      map.length !== expectedLength ||
      sha256(map) !== manifest.pick_map.decoded_sha256
    )
      throw new Error();
    for (let offset = 0; offset < map.length; offset += 2) {
      if (map.readUInt16LE(offset) > manifest.layers.length) throw new Error();
    }
    return compressed;
  } catch {
    throw new NotFoundException("Layer inspection asset unavailable");
  }
}

export function parseInspectionManifest(
  input: Record<string, unknown>,
): InspectionManifest | null {
  const width = natural(input.width);
  const height = natural(input.height);
  const sourceRevision = natural(input.source_revision);
  const preview = asObject(input.preview);
  const map = asObject(input.pick_map);
  if (
    !width ||
    !height ||
    width > MAX_PREVIEW_EDGE ||
    height > MAX_PREVIEW_EDGE ||
    sourceRevision === null ||
    input.alpha_threshold !== 16 ||
    !matches(input.document_id, /^prj_[a-f0-9-]{36}$/) ||
    !matches(input.export_id, /^exp_[a-f0-9-]{36}$/) ||
    !isRevision(input.psd_sha256) ||
    !isRevision(preview.sha256) ||
    map.encoding !== "gzip-u16le-row-major" ||
    !isRevision(map.sha256) ||
    !isRevision(map.decoded_sha256) ||
    !Array.isArray(input.layers) ||
    input.layers.length > 256
  )
    return null;
  const layers: InspectionLayer[] = [];
  const ids = new Set<string>();
  for (const value of input.layers as unknown[]) {
    const item = asObject(value);
    if (
      !matches(item.id, inspectionLayerPattern) ||
      ids.has(item.id) ||
      item.ordinal !== layers.length + 1 ||
      typeof item.name !== "string" ||
      !item.name ||
      item.name.length > 256 ||
      !Array.isArray(item.bounds) ||
      item.bounds.length !== 4
    )
      return null;
    const [left, top, w, h] = (item.bounds as unknown[]).map(natural);
    if (
      left == null ||
      top == null ||
      !w ||
      !h ||
      left + w > width ||
      top + h > height
    )
      return null;
    ids.add(item.id);
    layers.push({
      id: item.id,
      name: item.name,
      ordinal: item.ordinal,
      bounds: [left, top, w, h],
    });
  }
  return {
    schema_version: 1,
    document_id: input.document_id,
    source_revision: sourceRevision,
    export_id: input.export_id,
    psd_sha256: input.psd_sha256,
    width,
    height,
    alpha_threshold: 16,
    preview: { sha256: preview.sha256 },
    pick_map: {
      encoding: map.encoding,
      sha256: map.sha256,
      decoded_sha256: map.decoded_sha256,
    },
    layers,
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function natural(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function isRevision(value: unknown): value is string {
  return matches(value, inspectionRevisionPattern);
}
function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function openInspectionFile(paths: WorkspacePathPolicy, file: string) {
  await paths.assertExistingAncestorsSafe(dirname(file));
  if (!(await lstat(file)).isFile()) throw new Error("Expected a regular file");
  return open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
}

async function readBounded(
  paths: WorkspacePathPolicy,
  file: string,
  max: number,
) {
  const handle = await openInspectionFile(paths, file);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) throw new Error("Invalid file size");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error("File changed while reading");
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function hashCurrentPsd(paths: WorkspacePathPolicy, file: string) {
  const handle = await openInspectionFile(paths, file);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size < 26 || before.size > MAX_PSD_BYTES)
      throw new Error("PSD size unavailable");
    const header = Buffer.alloc(6);
    await handle.read(header, 0, header.length, 0);
    if (
      header.toString("ascii", 0, 4) !== "8BPS" ||
      header.readUInt16BE(4) !== 1
    )
      throw new Error("Unsupported PSD header");
    const digest = createHash("sha256");
    for await (const chunk of handle.createReadStream({
      start: 0,
      end: before.size - 1,
      autoClose: false,
    }))
      digest.update(chunk as Buffer);
    const after = await lstat(file);
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    )
      throw new Error("PSD revision changed while reading");
    return digest.digest("hex");
  } finally {
    await handle.close();
  }
}
