import { BadRequestException, ConflictException } from "@nestjs/common";
import { EmployeeMemory, Prisma, ProjectEmployee } from "@prisma/client";
import { historyText } from "../sessions/session-history";
import { Tx, unavailable } from "./employee-access";
import { EmployeeMemoryDto } from "./employee.dto";
import { keywordsOf } from "./employee-terms";
import { dropVectors } from "./employee-vector-scan";
import { fingerprint } from "./employee-contract";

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
  const body = match?.[1]?.trim();
  if (!body || body.endsWith("?")) return null;
  if (body.length > 2000) throw new BadRequestException("Memory is too long");
  const title = Array.from(body.split("\n")[0]!).slice(0, 90).join("");
  return {
    title,
    text: body,
    category: "fact" as const,
    pinned: false,
    expectedRevision: 0,
  };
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
  };
  const old = await tx.employeeMemory.findUnique({ where: { id } });
  if (old && old.employeeId !== e.id) throw unavailable();
  if (
    old &&
    old.revision === dto.expectedRevision + 1 &&
    Object.entries(fields).every(
      ([key, value]) => old[key as keyof EmployeeMemory] === value,
    )
  )
    return tx.employeeMemory.findUniqueOrThrow({ where: { id }, select });
  if ((old?.revision ?? 0) !== dto.expectedRevision)
    throw new ConflictException("Memory changed");
  if (
    dto.pinned &&
    !old?.pinned &&
    (await tx.employeeMemory.count({
      where: { employeeId: e.id, pinned: true },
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
  const rows = await tx.$queryRaw<
    Pick<
      EmployeeMemory,
      "title" | "text" | "pinned" | "category" | "id" | "revision" | "updatedAt"
    >[]
  >(Prisma.sql`
    WITH notes AS MATERIALIZED (
      SELECT id,title,text,pinned,category,revision,"updatedAt",employee_lexical_key(title) AS heading,employee_lexical_key(text) AS body
      FROM "EmployeeMemory" WHERE "employeeId"=${e.id}
    )
    SELECT id,title,text,pinned,category,revision,"updatedAt" FROM notes
    CROSS JOIN LATERAL (
      SELECT sum(CASE WHEN strpos(heading,term)>0 THEN 4 WHEN strpos(body,term)>0 THEN 1 ELSE 0 END) AS score
      FROM unnest(${terms}::text[]) AS word(term)
    ) ranks
    WHERE pinned OR score>0
    ORDER BY pinned DESC,score DESC,"updatedAt" DESC,id LIMIT 12`);
  return [
    ...rows.filter((r) => r.pinned),
    ...rows.filter((r) => !r.pinned).slice(0, 4),
  ];
}
