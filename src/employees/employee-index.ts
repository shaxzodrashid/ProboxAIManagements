import { Prisma, ProjectEmployee } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { employeeAccess, ownedEmployee, ownerOf, Tx } from "./employee-access";
import { allowedSources, SourceRow, validatedRows } from "./employee-sources";
import { portableScan, type Score } from "./employee-vector-scan";
import { encode, generation, searchMode } from "./employee-encoder";

// Bind even legacy rows without immutable revisions to their current payload.
// The worker stores only offsets, a digest and vectors. No copied snippet cache.
export function withHash(rows: Prisma.Sql) {
  return Prisma.sql`SELECT d.*, encode(sha256(convert_to(jsonb_build_array(d.title,d.body,d.parent,d.role)::text,'UTF8')),'hex') AS hash FROM (${rows}) d
    WHERE (length(trim(d.title))>0 OR length(trim(d.body))>0)`;
}
export const identity = Prisma.sql`c.type=d.type AND c."sourceId"=d.id AND c.version=d.revision AND c."contentHash"=d.hash`;
type IndexOwner = Pick<ProjectEmployee, "id" | "projectId" | "workspaceId">;
export const indexScope = (e: IndexOwner) =>
  Prisma.sql`c."employeeId"=${e.id} AND c."workspaceId"=${e.workspaceId} AND c."projectId"=${e.projectId} AND c.generation=${generation}`;
export const passage = (row: Pick<SourceRow, "title" | "body">) =>
  row.title + "\n" + row.body;

export async function indexBatch(
  db: PrismaService,
  employeeId: string,
  signal?: AbortSignal,
) {
  const employee = await db.projectEmployee.findUnique({
    where: { id: employeeId },
  });
  if (
    !employee ||
    employee.paused ||
    !employee.capabilities.includes("search") ||
    searchMode(employee.projectId) === "lexical"
  )
    return 0;
  const owner = ownerOf(employee);
  const batch = await db.$transaction(
    async (tx) => {
      const grants = await employeeAccess(tx, owner, employee.projectId);
      const scope = withHash(await allowedSources(tx, employee, grants));
      // A newer revision remains available through lexical search during embedding.
      // Never delete an old generation or publish half of one source.
      const pending = await tx.$queryRaw<
        (SourceRow & { hash: string })[]
      >(Prisma.sql`
      SELECT d.* FROM (${scope}) d WHERE NOT EXISTS (SELECT 1 FROM "EmployeeSearchChunk" c
        WHERE ${indexScope(employee)} AND ${identity} AND c.ordinal=0)
      ORDER BY d.at DESC,d.type,d.id LIMIT 24`);
      if (!pending.length) {
        await tx.$executeRaw(Prisma.sql`DELETE FROM "EmployeeSearchChunk" c WHERE ${indexScope(employee)}
        AND NOT EXISTS(SELECT 1 FROM (${scope}) d WHERE ${identity})`);
        return [];
      }
      const valid = await validatedRows(tx, employee, pending);
      let size = 0;
      return valid
        .map((r, i) => ({ ...r, hash: pending[i]!.hash }))
        .filter((r) => (size += passage(r).length) <= 240000);
    },
    { isolationLevel: "RepeatableRead", timeout: 20000 },
  );
  if (!batch.length) return 0;
  const chunks = await encode("passage", batch.map(passage), signal);
  return db.$transaction(
    async (tx) => {
      const { employee: e, grants } = await ownedEmployee(
        tx,
        owner,
        employee.projectId,
        true,
      );
      if (
        e.id !== employee.id ||
        e.paused ||
        !e.capabilities.includes("search") ||
        searchMode(e.projectId) === "lexical"
      )
        return 0;
      const scope = withHash(
        await allowedSources(tx, e, grants, new Set(batch.map((d) => d.type))),
      );
      const live = await tx.$queryRaw<
        { type: string; id: string; hash: string; revision: string }[]
      >(
        Prisma.sql`SELECT d.type,d.id,d.hash,d.revision FROM (${scope}) d WHERE d.id=ANY(${batch.map((r) => r.id)}::text[])`,
      );
      let published = 0;
      for (const [index, row] of batch.entries()) {
        if (
          !live.some(
            (r) =>
              r.type === row.type &&
              r.id === row.id &&
              r.revision === row.revision &&
              r.hash === row.hash,
          )
        )
          continue;
        const key = {
          employeeId: e.id,
          generation,
          type: row.type,
          sourceId: row.id,
        };
        const encoded = chunks.filter((c) => c.index === index);
        if (!encoded.length) continue;
        await tx.employeeSearchChunk.deleteMany({ where: key });
        await tx.employeeSearchChunk.createMany({
          data: encoded.map((c, ordinal) => ({
            ...key,
            workspaceId: e.workspaceId,
            projectId: e.projectId,
            parentId: row.parent,
            version: row.revision,
            contentHash: row.hash,
            ordinal,
            start: c.start,
            end: c.end,
            embedding: c.vector,
          })),
        });
        published++;
      }
      return published;
    },
    { timeout: 15000 },
  );
}

export async function nearest(
  tx: Tx,
  e: IndexOwner,
  allowed: Prisma.Sql,
  query: number[],
  limit: number,
) {
  const rows = withHash(allowed);
  const candidates = Prisma.sql`SELECT c.type,c."sourceId" AS id,c.version AS revision,c."contentHash" AS hash,c.ordinal,c.start,c."end",c.embedding
    FROM "EmployeeSearchChunk" c JOIN (${rows}) d ON ${identity} WHERE ${indexScope(e)}`;
  const [ext] = await tx.$queryRaw<
    { enabled: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace) AS enabled`;
  if (ext?.enabled && process.env.PROBOXAI_SEARCH_PGVECTOR !== "off") {
    // This is an exact scan over already authorized rows. No approximate filtering.
    return tx.$queryRaw<
      Score[]
    >(Prisma.sql`WITH authorized AS MATERIALIZED (${candidates}),
      ranked AS (SELECT type,id,revision,hash,ordinal,start,"end",1-(embedding::public.vector <=> ${JSON.stringify(query)}::public.vector) AS score FROM authorized),
      grouped AS (SELECT DISTINCT ON(type,id) * FROM ranked ORDER BY type,id,score DESC,ordinal)
      SELECT * FROM grouped ORDER BY score DESC,type,id LIMIT ${limit}`);
  }
  return portableScan(tx, e.id, indexScope(e), candidates, query, limit);
}
