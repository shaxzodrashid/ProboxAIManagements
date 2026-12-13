import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { visibleRefs } from "./library-metadata";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  ChangeEntry,
  LibraryAppearance,
  EntryQuery,
  NewEntry,
  RETENTION_DAYS,
} from "./library.dto";
import {
  audit,
  availableRevision,
  conflict,
  canSelectOutput,
  entry,
  hash,
  label,
  libraryAccess,
  nameKey,
  publicRevision,
  Tx,
} from "./library-policy";

@Injectable()
export class LibraryCatalog {
  constructor(readonly db: PrismaService) {}
  async scope<T>(
    a: string,
    p: string,
    fn: (
      tx: Tx,
      rights: Awaited<ReturnType<typeof libraryAccess>>,
    ) => Promise<T>,
    permission = "projects.files.read",
    write = false,
  ) {
    try {
      return await this.db.$transaction(
        async (tx) => fn(tx, await libraryAccess(tx, a, p, permission, write)),
        {
          isolationLevel: write ? "ReadCommitted" : "RepeatableRead",
          timeout: 15000,
        },
      );
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        (e.code === "P2002" || (e.code === "P2010" && e.meta?.code === "23505"))
      )
        throw conflict(
          "A file or folder with this name already exists. Choose another name or destination.",
        );
      throw e;
    }
  }
  root(a: string, p: string) {
    return this.scope(a, p, async (tx, rights) => ({
      root: await tx.libraryEntry.findFirst({ where: { id: p, projectId: p } }),
      ...rights,
      retentionDays: RETENTION_DAYS,
    }));
  }
  enable(a: string, p: string) {
    return this.scope(
      a,
      p,
      async (tx) => {
        const old = await tx.libraryEntry.findUnique({ where: { id: p } });
        if (old) return old;
        const root = await tx.libraryEntry.create({
          data: {
            id: p,
            projectId: p,
            kind: "root",
            name: "Library",
            nameKey: "library",
            icon: "library",
            ownerId: a,
          },
        });
        await audit(tx, p, p, a, "library.created");
        return root;
      },
      "projects.files.write",
      true,
    );
  }
  customize(a: string, p: string, d: LibraryAppearance) {
    return this.scope(
      a,
      p,
      async (tx, rights) => {
        if (!rights.canCustomize)
          throw new ForbiddenException("Project management access required");
        const root = await entry(tx, p, p);
        if (root.kind !== "root") throw conflict("Library unavailable");
        const name = label(d.name);
        if (root.name === name && root.icon === d.icon) return root;
        if (root.updatedAt.toISOString() !== d.expectedUpdatedAt)
          throw conflict("Library appearance changed");
        const updated = await tx.libraryEntry.update({
          where: { id: p },
          data: {
            name,
            nameKey: nameKey(name),
            icon: d.icon,
            updatedAt: new Date(Math.max(Date.now(), +root.updatedAt + 1)),
          },
        });
        await audit(tx, p, p, a, "library.customized", {
          previousName: root.name,
          previousIcon: root.icon,
          name,
          icon: d.icon,
        });
        return updated;
      },
      "projects.files.write",
      true,
    );
  }
  create(a: string, p: string, d: NewEntry) {
    return this.scope(
      a,
      p,
      async (tx) => {
        const parent = await entry(tx, p, d.parentId);
        if (parent.kind === "file") throw conflict("Choose a folder");
        const name = label(d.name);
        if (d.originalPath) {
          const prior = await tx.libraryEntry.findFirst({
            where: { projectId: p, originalPath: d.originalPath },
          });
          if (prior) {
            if (
              prior.parentId !== parent.id ||
              prior.name !== name ||
              prior.kind !== d.kind ||
              prior.trashDepth
            )
              throw conflict("Legacy path mapping changed");
            return prior;
          }
        }
        const e = await tx.libraryEntry.create({
          data: {
            projectId: p,
            parentId: parent.id,
            ancestors: [...parent.ancestors, parent.id],
            kind: d.kind,
            name,
            nameKey: nameKey(name),
            ownerId: a,
            language: d.language?.trim(),
            channel: d.channel?.trim(),
            assetType: d.assetType?.trim(),
            tags: d.tags,
            originalPath: d.originalPath,
            brief: d.brief,
          },
        });
        if (d.sourceRevisionId) {
          if (e.kind !== "job")
            throw conflict("Only a job may be created from a source revision");
          await availableRevision(tx, p, d.sourceRevisionId);
          await tx.libraryReference.create({
            data: {
              projectId: p,
              jobId: e.id,
              kind: "revision",
              resourceId: d.sourceRevisionId,
              actorId: a,
            },
          });
        }
        await audit(tx, p, e.id, a, "entry.created", { parentId: parent.id });
        return e;
      },
      "projects.files.write",
      true,
    );
  }
  change(a: string, p: string, id: string, d: ChangeEntry) {
    return this.scope(
      a,
      p,
      async (tx) => {
        const e = await entry(tx, p, id, d.action === "restore");
        if (e.kind === "root") throw conflict("The library root is fixed");
        if (d.action === "trash") {
          await tx.libraryEntry.update({
            where: { id },
            data: { trashedAt: new Date() },
          });
          await tx.libraryEntry.updateMany({
            where: { projectId: p, OR: [{ id }, { ancestors: { has: id } }] },
            data: { trashDepth: { increment: 1 } },
          });
        } else if (d.action === "archive" || d.action === "unarchive") {
          await tx.libraryEntry.update({
            where: { id },
            data: { archived: d.action === "archive" },
          });
        } else {
          if (d.action === "restore" && !e.trashedAt)
            throw conflict("Restore the trashed ancestor first");
          if (d.action === "move" && !d.parentId)
            throw new BadRequestException("Choose a destination");
          if (d.action === "edit" && d.parentId)
            throw new BadRequestException("Use Move to change a parent");
          const parent = await entry(tx, p, d.parentId ?? e.parentId!, true);
          if (
            parent.trashDepth ||
            parent.kind === "file" ||
            parent.id === id ||
            parent.ancestors.includes(id)
          )
            throw conflict(
              "Choose an available destination outside this folder",
            );
          const name = d.name === undefined ? e.name : label(d.name);
          const lineage = [...parent.ancestors, parent.id];
          // Candidate files retain their job provenance. Moving the entire job is always supported.
          if (parent.id !== e.parentId) {
            const detached = e.ancestors.filter((x) => !lineage.includes(x));
            if (
              detached.length &&
              (await tx.libraryRevision.findFirst({
                where: {
                  projectId: p,
                  jobId: { in: detached },
                  file: { OR: [{ id }, { ancestors: { has: id } }] },
                },
                select: { id: true },
              }))
            )
              throw conflict("Move the job together with its draft files");
          }
          await tx.libraryEntry.update({
            where: { id },
            data: {
              parentId: parent.id,
              name,
              nameKey: nameKey(name),
              ancestors: lineage,
              trashDepth: 0,
              trashedAt: null,
              ...(d.action === "edit" && e.kind === "job"
                ? { status: d.status, brief: d.brief }
                : {}),
            },
          });
          if (parent.id !== e.parentId || e.trashDepth) {
            await tx.$executeRaw`UPDATE "LibraryEntry" SET ancestors=${lineage}::text[] || ancestors[${e.ancestors.length + 1}:cardinality(ancestors)],"trashDepth"="trashDepth"-${e.trashDepth} WHERE "projectId"=${p} AND ancestors @> ARRAY[${id}]::text[]`;
          }
        }
        await audit(tx, p, id, a, "entry." + d.action, {
          previousParent: e.parentId,
          previousName: e.name,
          ...(d.parentId ? { parentId: d.parentId } : {}),
          ...(d.name ? { name: d.name } : {}),
        });
        return entry(tx, p, id, true);
      },
      ["trash", "restore"].includes(d.action)
        ? "projects.files.delete"
        : "projects.files.write",
      true,
    );
  }
  list(a: string, p: string, d: EntryQuery) {
    return this.scope(a, p, async (tx) => {
      const view = d.view ?? "children",
        limit = d.limit ?? 40,
        parentId = d.parentId ?? p;
      if (view === "children") await entry(tx, p, parentId);
      const sig = hash(
        JSON.stringify([
          p,
          view,
          parentId,
          d.q ?? "",
          d.language ?? "",
          d.channel ?? "",
          d.assetType ?? "",
          d.status ?? "",
          d.since ?? "",
          d.approved ?? "",
        ]),
      ).slice(0, 16);
      let after = Prisma.empty;
      if (d.cursor) {
        try {
          const [s, n, id] = JSON.parse(
            Buffer.from(d.cursor, "base64url").toString(),
          ) as unknown[];
          if (s !== sig || typeof n !== "string" || typeof id !== "string")
            throw Error();
          if (view === "approved") {
            const stamp = new Date(n);
            if (!Number.isFinite(+stamp)) throw Error();
            after = Prisma.sql`AND (pin.stamp<${stamp} OR (pin.stamp=${stamp} AND e.id>${id}))`;
          } else after = Prisma.sql`AND (e."nameKey",e.id)>(${n},${id})`;
        } catch {
          throw new BadRequestException("Invalid cursor for this collection");
        }
      }
      const conditions: Prisma.Sql[] = [
        Prisma.sql`e."projectId"=${p}`,
        Prisma.sql`e.kind<>'root'`,
      ];
      if (view === "trash")
        conditions.push(
          Prisma.sql`e."trashedAt" IS NOT NULL AND e."trashDepth"=1`,
        );
      else conditions.push(Prisma.sql`e."trashDepth"=0`);
      if (view === "children")
        conditions.push(Prisma.sql`e."parentId"=${parentId}`);
      if (view === "jobs" || view === "review")
        conditions.push(
          Prisma.sql`e.kind='job' AND NOT(e.archived OR EXISTS(SELECT 1 FROM "LibraryEntry" ar WHERE ar.id=ANY(e.ancestors) AND ar.archived))`,
        );
      if (view === "jobs") conditions.push(Prisma.sql`e.status='active'`);
      if (view === "archive") conditions.push(Prisma.sql`e.archived`);
      if (view === "review") conditions.push(Prisma.sql`e.status='review'`);
      if (view === "approved" || d.approved === "true")
        conditions.push(
          Prisma.sql`EXISTS(SELECT 1 FROM "LibrarySlot" s JOIN "LibraryRevision" r ON r.id=s."revisionId" WHERE s."projectId"=${p} AND r."entryId"=e.id)`,
        );
      const words = (d.q ?? "").normalize("NFC").trim();
      if (words)
        conditions.push(
          Prisma.sql`(to_tsvector('simple',e.name || ' ' || e.language || ' ' || e.channel || ' ' || e."assetType") @@ plainto_tsquery('simple',${words}) OR EXISTS (SELECT 1 FROM "LibraryEntry" a WHERE a.id=ANY(e.ancestors) AND a.kind IN ('campaign','job') AND to_tsvector('simple',a.name || ' ' || a.language || ' ' || a.channel || ' ' || a."assetType") @@ plainto_tsquery('simple',${words})))`,
        );
      for (const [field, value] of [
        ["language", d.language],
        ["channel", d.channel],
        ["assetType", d.assetType],
        ["status", d.status],
      ] as const) {
        if (value) {
          const f = Prisma.raw('"' + field + '"');
          conditions.push(
            Prisma.sql`(e.${f}=${value} OR (e.kind='file' AND EXISTS(SELECT 1 FROM "LibraryEntry" j WHERE j.id=ANY(e.ancestors) AND j.kind='job' AND j.${f}=${value})))`,
          );
        }
      }
      if (d.since) {
        const date = new Date(d.since + "T00:00:00Z");
        if (!Number.isFinite(+date))
          throw new BadRequestException("Invalid date");
        conditions.push(Prisma.sql`e."updatedAt">=${date}`);
      }
      const pin =
        view === "approved"
          ? Prisma.sql`JOIN LATERAL (SELECT max(s."approvedAt") AS stamp FROM "LibrarySlot" s JOIN "LibraryRevision" r ON r.id=s."revisionId" WHERE s."projectId"=${p} AND r."entryId"=e.id) pin ON pin.stamp IS NOT NULL`
          : Prisma.empty;
      const order =
        view === "approved"
          ? Prisma.sql`pin.stamp DESC,e.id`
          : Prisma.sql`e."nameKey",e.id`;
      const stamp = view === "approved" ? Prisma.sql`,pin.stamp` : Prisma.empty;
      const rows = await tx.$queryRaw<
        { id: string; nameKey: string; stamp?: Date }[]
      >`SELECT e.id,e."nameKey" ${stamp} FROM "LibraryEntry" e ${pin} WHERE ${Prisma.join(conditions, " AND ")} ${after} ORDER BY ${order} LIMIT ${limit + 1}`;
      const ids = rows.slice(0, limit).map((r) => r.id);
      const items = await tx.libraryEntry.findMany({
        where: { projectId: p, id: { in: ids } },
        include: {
          parent: { select: { name: true, trashDepth: true } },
          revisions: {
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 1,
            select: publicRevision,
          },
        },
      });
      // A later upload must never stand in for an approved deliverable.
      // Fetch just the visible page and keep storage keys inside the service.
      const pinned = view === "approved" || d.approved === "true";
      const covers =
        ids.length && view !== "trash"
          ? await tx.$queryRaw<
              { id: string; revisionId: string; ready: boolean }[]
            >`
        SELECT DISTINCT ON (e.id) e.id,r.id AS "revisionId",(v."objectKey" IS NOT NULL) AS ready
        FROM "LibraryEntry" e JOIN "LibraryRevision" r ON r."projectId"=e."projectId" AND
          ((e.kind='file' AND r."entryId"=e.id) OR (e.kind='job' AND r."jobId"=e.id))
        JOIN "LibraryEntry" f ON f.id=r."entryId" AND f."trashDepth"=0
        LEFT JOIN "LibraryEntry" j ON j.id=r."jobId"
        LEFT JOIN "LibraryPreview" v ON v."revisionId"=r.id
        LEFT JOIN "LibrarySlot" s ON s."projectId"=e."projectId" AND s."revisionId"=r.id
        WHERE e."projectId"=${p} AND e.id=ANY(${ids}::text[])
          AND (r."jobId" IS NULL OR j."trashDepth"=0)
          AND (NOT ${pinned} OR s."revisionId" IS NOT NULL)
          AND (e.kind='file' OR v."objectKey" IS NOT NULL)
        ORDER BY e.id,CASE WHEN ${pinned} THEN s."approvedAt" END DESC NULLS LAST,r."createdAt" DESC,r.id DESC`
          : [];
      const index = new Map(
        items.map(({ parent, ...i }) => {
          const cover = covers.find((c) => c.id === i.id);
          return [
            i.id,
            {
              ...i,
              parentName:
                parent?.trashDepth === 0 && i.parentId !== p
                  ? parent.name
                  : null,
              coverRevisionId: cover?.ready ? cover.revisionId : null,
              approvedRevisionId: pinned ? (cover?.revisionId ?? null) : null,
            },
          ];
        }),
      );
      const last = rows[limit - 1]!;
      return {
        items: ids.map((id) => index.get(id)!),
        nextCursor:
          rows.length > limit
            ? Buffer.from(
                JSON.stringify([
                  sig,
                  last.stamp?.toISOString() ?? last.nameKey,
                  last.id,
                ]),
              ).toString("base64url")
            : null,
      };
    });
  }
  recovery(a: string, p: string, cursor?: string) {
    return this.scope(a, p, async (tx, rights) => {
      if (!rights.canWrite || !rights.canReadSessions)
        return { sessions: [], pending: [], nextCursor: null };
      const sessions = await tx.libraryBinding.findMany({
        where: {
          projectId: p,
          sessionId: cursor ? { gt: cursor } : undefined,
          job: { trashDepth: { gt: 0 } },
          session: {
            creatorId: a,
            task: {
              managerId: a,
              boardEntry: { status: { board: { projectId: p } } },
            },
          },
          expiresAt: { gt: new Date() },
        },
        select: {
          sessionId: true,
          generation: true,
          expiresAt: true,
          job: { select: { name: true } },
          session: {
            select: {
              taskId: true,
              status: true,
              recoveryReason: true,
              stopConfirmation: true,
            },
          },
        },
        orderBy: { sessionId: "asc" },
        take: 41,
      });
      const pending = await tx.libraryIntent.findMany({
        where: {
          projectId: p,
          actorId: a,
          state: "held",
          expiresAt: { gt: new Date() },
        },
        select: {
          id: true,
          name: true,
          expiresAt: true,
          folder: { select: { trashDepth: true } },
        },
        orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
        take: 100,
      });
      return {
        sessions: sessions.slice(0, 40).map((s) => ({
          ...s,
          inputs: [],
          canSelectOutput: rights.canManageSessions && canSelectOutput(s),
        })),
        pending: pending.map(({ folder, ...v }) => ({
          ...v,
          canSave: folder.trashDepth === 0,
        })),
        nextCursor: sessions.length > 40 ? sessions[39]!.sessionId : null,
      };
    });
  }
  details(a: string, p: string, id: string) {
    return this.scope(a, p, async (tx, rights) => {
      const e = await entry(tx, p, id);
      const trail = await tx.libraryEntry.findMany({
        where: { projectId: p, id: { in: e.ancestors }, trashDepth: 0 },
        select: { id: true, name: true },
      });
      const slots = await tx.librarySlot.findMany({
        where: {
          projectId: p,
          ...(e.kind === "job" ? { jobId: id } : { revision: { entryId: id } }),
        },
        take: 100,
        orderBy: { slot: "asc" },
        include: {
          revision: {
            select: {
              ...publicRevision,
              file: { select: { trashDepth: true } },
            },
          },
        },
      });
      const revisions = await tx.libraryRevision.findMany({
        where: {
          projectId: p,
          ...(e.kind === "job" ? { jobId: id } : { entryId: id }),
          file: { trashDepth: 0 },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        select: publicRevision,
      });
      const sessions =
        e.kind === "job" && rights.canReadSessions
          ? await tx.libraryBinding.findMany({
              where: {
                projectId: p,
                jobId: id,
                session: { task: { managerId: a } },
              },
              take: 50,
              orderBy: { session: { createdAt: "desc" } },
              select: {
                sessionId: true,
                generation: true,
                expiresAt: true,
                session: {
                  select: {
                    taskId: true,
                    status: true,
                    recoveryReason: true,
                    stopConfirmation: true,
                  },
                },
                inputs: {
                  where: { revision: { file: { trashDepth: 0 } } },
                  select: { revisionId: true },
                },
              },
            })
          : [];
      const pending = await tx.libraryIntent.findMany({
        where: {
          projectId: p,
          folderId: id,
          actorId: a,
          state: { in: ["held", "verified"] },
          expiresAt: { gt: new Date() },
        },
        select: { id: true, name: true, state: true, expiresAt: true },
        orderBy: { expiresAt: "asc" },
        take: 100,
      });
      return {
        references: e.kind === "job" ? await visibleRefs(tx, a, p, id) : [],
        entry: e,
        breadcrumb: e.ancestors.map((key) => trail.find((t) => t.id === key)!),
        revisions,
        slots: slots.map(({ revision, ...s }) => ({
          ...s,
          revision: revision.file.trashDepth
            ? null
            : { id: revision.id, sha256: revision.sha256 },
        })),
        sessions: sessions.map((s) => ({
          ...s,
          canSelectOutput: rights.canManageSessions && canSelectOutput(s),
        })),
        pending,
        ...rights,
      };
    });
  }
}
