import { BadRequestException } from "@nestjs/common";
import { ApiProperty } from "@nestjs/swagger";
import { IsUUID } from "class-validator";
import type { Prisma } from "@prisma/client";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { parseInspectionManifest } from "../storage/layer-inspection";
import type { LibraryCatalog } from "./library-catalog.service";
import type { LibraryStorage } from "./library-storage";
import {
  audit,
  availableRevision,
  conflict,
  hash,
  type Tx,
} from "./library-policy";
export class AttachInspection {
  @ApiProperty() @IsUUID() manifestId!: string;
  @ApiProperty() @IsUUID() previewId!: string;
  @ApiProperty() @IsUUID() mapId!: string;
}
export async function inspectionParts(tx: Tx, p: string, d: AttachInspection) {
  return Promise.all(
    [d.manifestId, d.previewId, d.mapId].map((id) =>
      availableRevision(tx, p, id),
    ),
  ) as Promise<
    [
      Awaited<ReturnType<typeof availableRevision>>,
      Awaited<ReturnType<typeof availableRevision>>,
      Awaited<ReturnType<typeof availableRevision>>,
    ]
  >;
}
export async function inspectionSummary(tx: Tx, p: string, id: string) {
  await availableRevision(tx, p, id);
  const bundle = await tx.libraryInspection.findUnique({
    where: { revisionId: id },
  });
  if (!bundle) return null;
  await inspectionParts(tx, p, bundle);
  return bundle;
}
export async function attachInspection(
  c: LibraryCatalog,
  store: LibraryStorage,
  a: string,
  p: string,
  id: string,
  d: AttachInspection,
) {
  const load = async (tx: Tx) => ({
    psd: await availableRevision(tx, p, id),
    parts: await inspectionParts(tx, p, d),
  });
  const {
    psd,
    parts: [manifest, preview, map],
  } = await c.scope(a, p, load, "projects.files.write", true);
  const invalid = () =>
    new BadRequestException(
      "Inspection bundle does not match this PSD revision",
    );
  if (
    !/\.psd$/i.test(psd.requestedName) ||
    manifest.size > 512 * 1024 ||
    preview.size > 12 * 1024 * 1024 ||
    map.size > 2 * 1536 ** 2 + 16384
  )
    throw invalid();
  const [json, png, gz] = await Promise.all(
    [manifest, preview, map].map((r) =>
      store.verified(r.objectKey, r.sha256, r.size),
    ),
  );
  let parsed: ReturnType<typeof parseInspectionManifest>;
  try {
    const v = JSON.parse(json!.toString("utf8"));
    if (v?.schema_version !== 1) throw invalid();
    parsed = parseInspectionManifest(v);
  } catch {
    throw invalid();
  }
  if (
    !parsed ||
    parsed.psd_sha256 !== psd.sha256 ||
    parsed.preview.sha256 !== preview.sha256 ||
    parsed.pick_map.sha256 !== map.sha256 ||
    png!.length < 24 ||
    !png!.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    png!.readUInt32BE(16) !== parsed.width ||
    png!.readUInt32BE(20) !== parsed.height
  )
    throw invalid();
  const expected = 2 * parsed.width * parsed.height;
  const decoded = await promisify(gunzip)(gz!, {
    maxOutputLength: expected,
  }).catch(() => {
    throw invalid();
  });
  if (
    decoded.length !== expected ||
    hash(decoded) !== parsed.pick_map.decoded_sha256
  )
    throw invalid();
  const layers = parsed.layers.map((l) => ({ id: l.id, name: l.name }));
  return c.scope(
    a,
    p,
    async (tx) => {
      await load(tx);
      const old = await tx.libraryInspection.findUnique({
        where: { revisionId: id },
      });
      if (old) {
        if (
          old.manifestId !== manifest.id ||
          old.previewId !== preview.id ||
          old.mapId !== map.id
        )
          throw conflict("This PSD revision already has a pinned inspection");
        return old;
      }
      const row = await tx.libraryInspection.create({
        data: {
          revisionId: id,
          projectId: p,
          manifestId: manifest.id,
          previewId: preview.id,
          mapId: map.id,
          manifestSha: manifest.sha256,
          layers: layers as Prisma.InputJsonArray,
        },
      });
      await audit(tx, p, psd.entryId, a, "revision.inspection-linked", {
        revisionId: id,
        manifestSha: manifest.sha256,
      });
      return row;
    },
    "projects.files.write",
    true,
  );
}
