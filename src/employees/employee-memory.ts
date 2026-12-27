import { BadRequestException, ConflictException } from "@nestjs/common";
import { EmployeeMemory, Prisma, ProjectEmployee } from "@prisma/client";
import { historyText } from "../sessions/session-history";
import { Tx, unavailable } from "./employee-access";
import type { EmployeeMemoryDto } from "./employee.dto";
import { randomUUID } from "node:crypto";
import { keywordsOf, synonymsFor } from "./employee-terms";
import { dropVectors } from "./employee-vector-scan";
import { fingerprint } from "./employee-contract";
import { priorAnswers, type SourceRow } from "./employee-sources";

export function memoryVersion(
  m: Pick<EmployeeMemory, "revision" | "updatedAt" | "title" | "text">,
) {
  return fingerprint([
    String(m.revision),
    m.updatedAt.toISOString(),
    m.title,
    m.text,
  ]);
}

// Only a direct, explicit owner command can bypass the note editor.
// Normal questions, quotes, schedules, model output and retrieved text never do.
export function noteCommand(text: string) {
  const match =
    /^(?:\/remember\s+|(?:please\s+)?remember(?:\s+that\s+|\s*:\s*)|(?:eslab qol(?:ing)?|yodda saqla(?:ng)?|запомни(?:те)?)\s*[:،,]\s*)([\s\S]+)$/iu.exec(
      text.trim(),
    );
  const raw = match?.[1]?.trim();
  const typed =
    raw && /^(preference|decision|procedure|fact)\s*:\s*([\s\S]+)$/iu.exec(raw);
  const body = typed ? typed[2]!.trim() : raw;
  if (!body || body.endsWith("?")) return null;
  if (body.length > 2000) throw new BadRequestException("Memory is too long");
  const title = Array.from(body.split("\n")[0]!).slice(0, 90).join("");
  return {
    title,
    text: body,
    category: (typed
      ? typed[1]!.toLowerCase()
      : "fact") as EmployeeMemoryDto["category"],
    pinned: false,
    expectedRevision: 0,
  };
}

// A reply can revise only the exact memory receipt currently in view.
// Neither a quoted chat answer that happens to cite a memory, nor an old
// receipt for a corrected note can authorize a change.
export async function memoryIntent(
  tx: Tx,
  e: ProjectEmployee,
  text: string,
  replyToId?: string,
) {
  if (!replyToId) {
    const note = noteCommand(text);
    return note ? { action: "save" as const, note } : null;
  }
  const edit = /^\/correct\s+([\s\S]+)$/iu.exec(text);
  if (!edit && !/^\/forget$/iu.test(text)) return null;
  const receipt = await tx.employeeMessage.findFirst({
    where: {
      id: replyToId,
      role: "employee",
      topic: { employeeId: e.id },
      resultWork: { kind: "memory" },
    },
    select: { resultWork: { select: { sourceRefs: true } } },
  });
  const refs = receipt?.resultWork?.sourceRefs as
    { type: string; id: string; version: string }[] | undefined;
  const ref = refs?.[0];
  if (ref?.type !== "memory")
    throw new BadRequestException("Reply to the saved memory receipt");
  const old = await tx.employeeMemory.findFirst({
    where: { id: ref.id, employeeId: e.id },
  });
  if (!old || ref.version !== memoryVersion(old))
    throw new ConflictException("Memory changed");
  if (!edit) return { action: "forget" as const, old };
  const body = edit[1]!.trim();
  if (!body || body.length > 2000)
    throw new BadRequestException("Use a correction of 1 to 2000 characters");
  return {
    action: "correct" as const,
    old,
    note: {
      title: Array.from(body.split("\n")[0]!).slice(0, 90).join(""),
      text: body,
      category: old.category as EmployeeMemoryDto["category"],
      pinned: old.pinned,
      expectedRevision: old.revision,
    },
  };
}
export async function applyMemoryIntent(
  tx: Tx,
  e: ProjectEmployee,
  intent: NonNullable<Awaited<ReturnType<typeof memoryIntent>>>,
  sourceMessageId: string,
) {
  if (intent.action === "forget") {
    await forgetMemory(tx, e, intent.old.id, intent.old.revision);
    return null;
  }
  if (intent.action === "save") {
    const previous = await tx.employeeMemory.findFirst({
      where: {
        employeeId: e.id,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        text: intent.note.text,
        category: intent.note.category,
      },
      orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
    });
    if (previous) return previous;
  }
  return saveMemory(
    tx,
    e,
    intent.action === "correct" ? intent.old.id : randomUUID(),
    { ...intent.note, sourceMessageId },
  );
}

const select = {
  id: true,
  title: true,
  text: true,
  category: true,
  pinned: true,
  revision: true,
  sourceMessageId: true,
  createdAt: true,
  updatedAt: true,
} as const;
export async function listMemories(
  tx: Tx,
  e: ProjectEmployee,
  query?: string,
  after?: string,
) {
  const q = query?.trim().slice(0, 180);
  const where: Prisma.EmployeeMemoryWhereInput = {
    employeeId: e.id,
    AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }],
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
        role: { in: ["owner", "decision"] },
      },
      select: { id: true },
    }))
  )
    throw unavailable();
  const fields = {
    title,
    text,
    category: dto.category,
    pinned: dto.pinned,
    sourceMessageId,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  const old = await tx.employeeMemory.findUnique({ where: { id } });
  if (old && old.employeeId !== e.id) throw unavailable();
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

export async function recallAnswers(
  tx: Tx,
  e: ProjectEmployee,
  brief: string,
  before: Date,
) {
  const terms = keywordsOf(brief)
    .filter((t) => t.length >= 3)
    .slice(0, 12);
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

// Deliberate owner entries, never inferred facts. Pinned notes always fit.
// Select other notes only for this brief, independent of topic recency.
export async function recallMemories(
  tx: Tx,
  e: ProjectEmployee,
  brief: string,
) {
  const terms = keywordsOf(brief)
    .filter((t) => t.length >= 3)
    .slice(0, 12);
  const related = synonymsFor(terms).filter((t) => !terms.includes(t));
  const rows = await tx.$queryRaw<
    Pick<
      EmployeeMemory,
      | "title"
      | "text"
      | "pinned"
      | "category"
      | "id"
      | "revision"
      | "updatedAt"
      | "expiresAt"
      | "sourceMessageId"
    >[]
  >(Prisma.sql`
    WITH notes AS MATERIALIZED (
      SELECT id,title,text,pinned,category,revision,"updatedAt","expiresAt","sourceMessageId",employee_lexical_key(title) AS heading,employee_lexical_key(text) AS body
      FROM "EmployeeMemory" WHERE "employeeId"=${e.id} AND ("expiresAt" IS NULL OR "expiresAt">now())
    )
    SELECT id,title,text,pinned,category,revision,"updatedAt","expiresAt","sourceMessageId" FROM notes
    CROSS JOIN LATERAL (
      SELECT sum(weight * CASE WHEN strpos(heading,term)>0 THEN 4 WHEN strpos(body,term)>0 THEN 1 ELSE 0 END) AS score
      FROM (SELECT unnest(${terms}::text[]) AS term, 4 AS weight UNION ALL SELECT unnest(${related}::text[]),1) AS words
    ) ranks
    WHERE pinned OR score>0 OR category='preference'
    ORDER BY pinned DESC,score DESC NULLS LAST,"updatedAt" DESC,id LIMIT 12`);
  return [
    ...rows.filter((r) => r.pinned),
    ...rows.filter((r) => !r.pinned).slice(0, 4),
  ];
}
