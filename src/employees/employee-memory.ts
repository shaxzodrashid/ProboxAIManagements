import { BadRequestException, ConflictException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import {
  EmployeeMemory,
  EmployeeMessage,
  Prisma,
  ProjectEmployee,
} from "@prisma/client";
import { historyText } from "../sessions/session-history";
import { Tx, unavailable } from "./employee-access";
import type { EmployeeMemoryDto } from "./employee.dto";
import { mergeEvidence } from "./employee-context-summary";
import { keywordsOf, synonymsFor } from "./employee-terms";
import { dropVectors } from "./employee-vector-scan";
import {
  memoryVersion,
  memoryVisibility,
  priorAnswers,
  type SourceRow,
} from "./employee-sources";
import type { PersonalNote } from "./employee-note-contract";
import { sourceRefs, type SourceRef } from "./employee-search";
export { memoryVersion } from "./employee-sources";

const select = {
  id: true,
  title: true,
  text: true,
  category: true,
  agentAuthored: true,
  pinned: true,
  revision: true,
  sourceMessageId: true,
  createdAt: true,
  updatedAt: true,
} as const;
export async function listMemories(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  query?: string,
  after?: string,
  category?: EmployeeMemoryDto["category"],
) {
  const q = query?.trim().slice(0, 180);
  const where: Prisma.EmployeeMemoryWhereInput = {
    ...(await memoryVisibility(tx, e, grants)).where,
    category,
    ...(q
      ? {
          OR: [
            { id: q },
            { title: { contains: q, mode: "insensitive" } },
            { text: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  if (
    after &&
    !(await tx.employeeMemory.findFirst({
      where: { ...where, id: after },
      select: { id: true },
    }))
  )
    throw unavailable();
  const rows = await tx.employeeMemory.findMany({
    where,
    select,
    take: 51,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { id: "asc" }],
  });
  return {
    items: rows.slice(0, 50),
    next: rows.length > 50 ? rows[49]!.id : null,
  };
}
export async function saveMemory(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  id: string,
  dto: EmployeeMemoryDto,
  expiresAt?: Date | null,
) {
  const title = dto.title.trim(),
    text = dto.text.trim();
  if ([title, text].some((v) => v.includes("\0") || historyText(v) !== v))
    throw new BadRequestException("Remove sensitive values from this memory");
  const sourceMessageId = dto.sourceMessageId?.toLowerCase() ?? null;
  if (
    sourceMessageId &&
    !(await tx.employeeMessage.findFirst({
      where: {
        id: sourceMessageId,
        topic: { employeeId: e.id },
        role: { in: ["owner", "decision", "schedule"] },
      },
      select: { id: true },
    }))
  )
    throw unavailable();
  const fields = {
    title,
    text,
    category: dto.category,
    agentAuthored: false,
    pinned: dto.pinned,
    sourceMessageId,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  const old = await tx.employeeMemory.findUnique({ where: { id } });
  if (old && old.employeeId !== e.id) throw unavailable();
  if (
    old?.sourceRefs &&
    !(await tx.employeeMemory.findFirst({
      where: { ...(await memoryVisibility(tx, e, grants)).where, id },
      select: { id: true },
    }))
  )
    throw unavailable();
  if (
    old &&
    old.revision === dto.expectedRevision + 1 &&
    Object.entries(fields).every(([key, value]) =>
      value instanceof Date
        ? old.expiresAt?.getTime() === value.getTime()
        : old[key as keyof EmployeeMemory] === value,
    )
  )
    return tx.employeeMemory.findUniqueOrThrow({ where: { id }, select });
  if ((old?.revision ?? 0) !== dto.expectedRevision)
    throw new ConflictException("Memory changed");
  if (
    dto.pinned &&
    !old?.pinned &&
    (await tx.employeeMemory.count({
      where: {
        employeeId: e.id,
        pinned: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    })) >= 8
  )
    throw new ConflictException("Unpin a memory before pinning another");
  if (!old)
    return tx.employeeMemory.create({
      data: { ...fields, id, employeeId: e.id },
      select,
    });
  await clearMemoryIndex(tx, e, id);
  return tx.employeeMemory.update({
    where: { id },
    data: { ...fields, revision: { increment: 1 } },
    select,
  });
}

function clearMemoryIndex(tx: Tx, e: ProjectEmployee, id: string) {
  dropVectors(e.id, "memory", id);
  return tx.employeeSearchChunk.deleteMany({
    where: { employeeId: e.id, type: "memory", sourceId: id },
  });
}

// The workspace lock serializes writes from the owner, other assignments
// and progress reviews. Use the existing turn transaction and its verified
// receipts. Neither note text nor a copy of the request goes in work history.
export async function savePersonalNotes(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  message: EmployeeMessage,
  refs: SourceRef[],
  notes: PersonalNote[],
  finalAnswer: boolean,
) {
  const scope = await memoryVisibility(tx, e, grants);
  const created: string[] = [];
  // Apply one correction first. New notes can then depend on the new
  // version, and two corrections cannot depend on one another.
  let amended = false;
  for (const note of [...notes].sort(
    (a, b) => Number(!!b.id) - Number(!!a.id),
  )) {
    const { category, title, text, id, revision } = note;
    if (
      category === "rule" &&
      (message.role !== "owner" || !message.text.includes(text))
    )
      continue;
    const ref = id
      ? refs.find((r) => r.type === "memory" && r.id === id)
      : undefined;
    if (id && (amended || !finalAnswer || !ref)) continue;
    // Exact repeats across concurrent turns and spelling/space variants
    // need no new row. A matching title alone is not permission to amend.
    const duplicate = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "EmployeeMemory" WHERE ((${scope.sql}) OR id=ANY(${created}::text[]))
        AND (employee_lexical_key(text)=employee_lexical_key(${text})
          OR (category=${category} AND employee_lexical_key(title)=employee_lexical_key(${title})
            AND id<>${id ?? ""}))
      LIMIT 1`;
    if (duplicate.length) continue;
    const evidence = refs.filter((r) => r !== ref);
    const old = id
      ? await tx.employeeMemory.findFirst({
          where: {
            ...scope.where,
            id,
            agentAuthored: true,
            pinned: false,
            revision,
          },
        })
      : null;
    if (id && (!old || !ref || memoryVersion(old) !== ref.version)) continue;
    // A later scheduled run cannot turn a standing rule into a casual note.
    if (old?.category === "rule" && category !== "rule") continue;
    if (old) mergeEvidence(evidence, sourceRefs(old.sourceRefs));
    const fields = {
      category,
      title,
      text,
      sourceMessageId: message.id,
      agentAuthored: true,
      sourceRefs: evidence.length
        ? evidence.map(({ type, id, version }) => ({ type, id, version }))
        : Prisma.DbNull,
    };
    if (!old || !ref) {
      const saved = await tx.employeeMemory.create({
        data: { ...fields, id: randomUUID(), employeeId: e.id },
        select: { id: true },
      });
      created.push(saved.id);
      continue;
    }
    // Never invalidate another live assignment or create a dependency
    // cycle by basing an amendment on a derivative of the old version.
    const affected = scope.affectedBy(old.id);
    if (evidence.some((r) => r.type === "memory" && affected.has(r.id)))
      continue;
    const [busy] = await tx.$queryRaw<{ id: string }[]>`
      SELECT w.id FROM "EmployeeWork" w JOIN "EmployeeRun" r ON r.id=w."runId"
      JOIN "EmployeeTopic" t ON t.id=r."topicId"
      WHERE t."employeeId"=${e.id} AND r."messageId"<>${message.id}
        AND r.status IN ('queued','running','waiting','needs_verification')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(w."sourceRefs") dep
          WHERE dep->>'type'='memory' AND dep->>'id'=ANY(${[...affected]}::text[]))
      LIMIT 1`;
    if (busy) continue;
    await clearMemoryIndex(tx, e, old.id);
    const saved = await tx.employeeMemory.update({
      where: { id: old.id, employeeId: e.id, revision: old.revision },
      data: { ...fields, revision: { increment: 1 } },
    });
    ref.version = memoryVersion(saved);
    amended = true;
  }
}

export async function recallAnswers(
  tx: Tx,
  e: ProjectEmployee,
  brief: string,
  before: Date,
) {
  const terms = keywordsOf(brief)
    .filter((t) => t.length >= 3)
    .slice(0, 32);
  if (!e.capabilities.includes("search") || terms.length < 2) return [];
  const rows = await tx.$queryRaw<SourceRow[]>(Prisma.sql`
    SELECT a.* FROM (${priorAnswers(e.id, e.ownerId)}) a
    CROSS JOIN LATERAL (
      SELECT count(*) AS matches FROM unnest(${terms}::text[]) AS terms(term)
      WHERE strpos(employee_lexical_key(a.title),term)>0
    ) rank
    WHERE a.at<${before} AND rank.matches>=2
    ORDER BY rank.matches DESC,a.at DESC,a.id LIMIT 3`);
  return rows
    .filter(
      (r) => historyText(r.title) === r.title && historyText(r.body) === r.body,
    )
    .map((r) => ({
      type: "experience",
      id: r.id,
      version: r.revision,
      at: r.at.toISOString(),
      brief: r.title.slice(0, 400),
      exchange: r.body.slice(0, 1200),
      href: "/projects/" + e.projectId + "/employee?message=" + r.parent,
    }));
}
export async function forgetMemory(
  tx: Tx,
  e: ProjectEmployee,
  id: string,
  expectedRevision: number,
) {
  const old = await tx.employeeMemory.findFirst({
    where: { id, employeeId: e.id },
  });
  if (!old) throw unavailable();
  if (old.revision !== expectedRevision)
    throw new ConflictException("Memory changed");
  await clearMemoryIndex(tx, e, id);
  await tx.employeeMemory.delete({ where: { id } });
  return { id, forgotten: true };
}

// Pinned notes always fit. Prefer relevant notes and always consider rules
// and preferences, preserving the author's identity in the model context.
// Keep notes already used by the selected exchange and verified dependencies
// in reach when an elliptical follow-up no longer names the subject.
export async function recallMemories(
  tx: Tx,
  e: ProjectEmployee,
  brief: string,
  linked: string[] = [],
  grants: Set<string> = new Set(),
) {
  const terms = keywordsOf(brief)
    .filter((t) => t.length >= 3)
    .slice(0, 32);
  const related = synonymsFor(terms).filter((t) => !terms.includes(t));
  const rows = await tx.$queryRaw<
    Pick<
      EmployeeMemory,
      | "title"
      | "text"
      | "pinned"
      | "category"
      | "agentAuthored"
      | "id"
      | "revision"
      | "updatedAt"
      | "expiresAt"
      | "sourceMessageId"
    >[]
  >(Prisma.sql`
    WITH notes AS MATERIALIZED (
      SELECT id,title,text,pinned,category,"agentAuthored",revision,"updatedAt","expiresAt","sourceMessageId",employee_lexical_key(title) AS heading,employee_lexical_key(text) AS body
      FROM "EmployeeMemory" WHERE ${(await memoryVisibility(tx, e, grants)).sql}
    ), ranked AS (
    SELECT id,title,text,pinned,category,"agentAuthored",revision,"updatedAt","expiresAt","sourceMessageId",
      (category='rule' AND NOT "agentAuthored") AS standing,
      row_number() OVER (
        PARTITION BY pinned, (category='rule' AND NOT "agentAuthored")
        ORDER BY (id=ANY(${linked}::text[])) DESC, score DESC NULLS LAST,
          (category='rule') DESC, "agentAuthored", "updatedAt" DESC, id
      ) AS position
    FROM notes
    CROSS JOIN LATERAL (
      SELECT sum(weight * CASE WHEN strpos(heading,term)>0 THEN 4 WHEN strpos(body,term)>0 THEN 1 ELSE 0 END) AS score
      FROM (SELECT unnest(${terms}::text[]) AS term, 4 AS weight UNION ALL SELECT unnest(${related}::text[]),1) AS words
    ) ranks
    WHERE pinned OR score>0 OR category IN ('preference','rule') OR id=ANY(${linked}::text[])
    )
    SELECT id,title,text,pinned,category,"agentAuthored",revision,"updatedAt","expiresAt","sourceMessageId"
    FROM ranked WHERE pinned OR position <= CASE WHEN standing THEN 8 ELSE 4 END
    ORDER BY pinned DESC, standing DESC, position`);
  return rows;
}
