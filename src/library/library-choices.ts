import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { LibraryCatalog } from "./library-catalog.service";
import { hash } from "./library-policy";
export function choices(
  catalog: LibraryCatalog,
  a: string,
  p: string,
  kind: string,
  q = "",
  cursor = "",
) {
  if (
    !["task", "folder", "revision", "article"].includes(kind) ||
    typeof q !== "string" ||
    q.length > 160
  )
    throw new BadRequestException("Invalid library lookup");
  const scope = hash(JSON.stringify([p, a, kind, q])).slice(0, 16);
  let after = "";
  if (cursor) {
    try {
      const [s, id] = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (s !== scope || typeof id !== "string") throw Error();
      after = id;
    } catch {
      throw new BadRequestException("Invalid lookup cursor");
    }
  }
  return catalog.scope(a, p, async (tx) => {
    const more = 31,
      search = q.trim(),
      mode = Prisma.QueryMode.insensitive;
    const items =
      kind === "article"
        ? (
            await tx.articleDocument.findMany({
              where: {
                projectId: p,
                id: { gt: after, contains: search },
                headVersionId: { not: null },
              },
              orderBy: { id: "asc" },
              take: more,
              select: { id: true, head: { select: { comparison: true } } },
            })
          ).map((x) => {
            const v = x.head?.comparison;
            return {
              id: x.id,
              label:
                v &&
                typeof v === "object" &&
                !Array.isArray(v) &&
                typeof v.title === "string"
                  ? v.title
                  : x.id,
            };
          })
        : kind === "task"
          ? (
              await tx.task.findMany({
                where: {
                  id: { gt: after },
                  managerId: a,
                  title: { contains: search, mode },
                  boardEntry: { status: { board: { projectId: p } } },
                },
                orderBy: { id: "asc" },
                take: more,
                select: { id: true, title: true },
              })
            ).map((x) => ({ id: x.id, label: x.title }))
          : kind === "folder"
            ? (
                await tx.libraryEntry.findMany({
                  where: {
                    projectId: p,
                    id: { gt: after },
                    kind: { not: "file" },
                    trashDepth: 0,
                    name: { contains: search, mode },
                  },
                  orderBy: { id: "asc" },
                  take: more,
                  select: { id: true, name: true },
                })
              ).map((x) => ({ id: x.id, label: x.name }))
            : (
                await tx.libraryRevision.findMany({
                  where: {
                    projectId: p,
                    id: { gt: after },
                    file: { trashDepth: 0, name: { contains: search, mode } },
                    OR: [{ jobId: null }, { job: { trashDepth: 0 } }],
                  },
                  orderBy: { id: "asc" },
                  take: more,
                  select: { id: true, requestedName: true, sha256: true },
                })
              ).map((x) => ({
                id: x.id,
                label: x.requestedName + " · " + x.sha256.slice(0, 10),
              }));
    return {
      items: items.slice(0, 30),
      nextCursor:
        items.length > 30
          ? Buffer.from(JSON.stringify([scope, items[29]!.id])).toString(
              "base64url",
            )
          : null,
    };
  });
}
