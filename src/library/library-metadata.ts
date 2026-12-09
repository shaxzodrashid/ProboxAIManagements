import { inspectionSummary } from "./library-inspection";
import { BadRequestException } from "@nestjs/common";
import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsString, IsUUID, MaxLength, Matches } from "class-validator";
import { LibraryCatalog } from "./library-catalog.service";
import {
  audit,
  availableRevision,
  conflict,
  entry,
  missing,
  Tx,
} from "./library-policy";
export class LayerNote {
  @ApiProperty() @IsString() @MaxLength(160) @Matches(/\S/) layerId!: string;
  @ApiProperty() @IsString() @MaxLength(500) @Matches(/\S/) note!: string;
}
export class JobReference {
  @ApiProperty() @IsIn(["task", "article"]) kind!: string;
  @ApiProperty() @IsUUID() resourceId!: string;
}
export const noteSelect = {
  id: true,
  layerId: true,
  note: true,
  actorId: true,
  createdAt: true,
} as const;
export function notesFor(tx: Tx, p: string, id: string) {
  return tx.libraryNote.findMany({
    where: { projectId: p, revisionId: id },
    select: noteSelect,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
  });
}
export async function snapshotNotes(tx: Tx, p: string, id: string) {
  return (await notesFor(tx, p, id)).map(({ layerId, note, id }) => ({
    id,
    layerId,
    note,
  }));
}
export function addNote(
  c: LibraryCatalog,
  a: string,
  p: string,
  id: string,
  d: LayerNote,
) {
  return c.scope(
    a,
    p,
    async (tx) => {
      const r = await availableRevision(tx, p, id);
      if (!/\.psd$/i.test(r.requestedName))
        throw new BadRequestException("Choose a PSD revision");
      if (
        (await tx.libraryNote.count({
          where: { projectId: p, revisionId: id },
        })) >= 100
      )
        throw conflict("Revision note limit reached");
      const bundle = await inspectionSummary(tx, p, id);
      if (
        bundle &&
        (!Array.isArray(bundle.layers) ||
          !bundle.layers.some(
            (l) =>
              l &&
              typeof l === "object" &&
              !Array.isArray(l) &&
              l.id === d.layerId.trim(),
          ))
      )
        throw new BadRequestException(
          "Choose a layer from this revision's inspection",
        );
      const item = await tx.libraryNote.create({
        data: {
          projectId: p,
          revisionId: id,
          layerId: d.layerId.trim(),
          note: d.note.trim(),
          actorId: a,
        },
        select: noteSelect,
      });
      await audit(tx, p, r.entryId, a, "revision.annotated", {
        revisionId: id,
        noteId: item.id,
      });
      return item;
    },
    "projects.files.write",
    true,
  );
}
export function linkRef(
  c: LibraryCatalog,
  a: string,
  p: string,
  id: string,
  d: JobReference,
) {
  return c.scope(
    a,
    p,
    async (tx) => {
      if ((await entry(tx, p, id)).kind !== "job") throw missing();
      if (d.kind === "task") {
        if (
          !(await tx.task.count({
            where: {
              id: d.resourceId,
              managerId: a,
              boardEntry: { status: { board: { projectId: p } } },
            },
          }))
        )
          throw missing();
      } else if (
        !(await tx.articleDocument.count({
          where: {
            id: d.resourceId,
            projectId: p,
            headVersionId: { not: null },
          },
        }))
      )
        throw missing();
      const key = {
        projectId: p,
        jobId: id,
        kind: d.kind,
        resourceId: d.resourceId,
      };
      const existent = await tx.libraryReference.findUnique({
        where: { projectId_jobId_kind_resourceId: key },
      });
      if (existent) return existent;
      const link = await tx.libraryReference.create({
        data: { ...key, actorId: a },
      });
      await audit(tx, p, id, a, "job.linked", {
        kind: d.kind,
        resourceId: d.resourceId,
      });
      return link;
    },
    "projects.files.write",
    true,
  );
}
export async function visibleRefs(tx: Tx, a: string, p: string, id: string) {
  const refs = await tx.libraryReference.findMany({
    where: { projectId: p, jobId: id },
    take: 100,
    orderBy: { createdAt: "desc" },
  });
  const tasks = await tx.task.findMany({
    where: {
      id: {
        in: refs.filter((r) => r.kind === "task").map((r) => r.resourceId),
      },
      managerId: a,
      boardEntry: { status: { board: { projectId: p } } },
    },
    select: { id: true, title: true },
  });
  const articles = await tx.articleDocument.findMany({
    where: {
      id: {
        in: refs.filter((r) => r.kind === "article").map((r) => r.resourceId),
      },
      projectId: p,
      headVersionId: { not: null },
    },
    select: { id: true },
  });
  const revisions = await tx.libraryRevision.findMany({
    where: {
      projectId: p,
      id: {
        in: refs.filter((r) => r.kind === "revision").map((r) => r.resourceId),
      },
      file: { trashDepth: 0 },
      OR: [{ jobId: null }, { job: { trashDepth: 0 } }],
    },
    select: { id: true, requestedName: true },
  });
  return [
    ...revisions.map((r) => ({
      kind: "revision",
      id: r.id,
      label: r.requestedName,
    })),
    ...tasks.map((t) => ({ kind: "task", id: t.id, label: t.title })),
    ...articles.map((t) => ({ kind: "article", id: t.id, label: t.id })),
  ];
}
