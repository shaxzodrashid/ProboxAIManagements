import { ProjectEmployee, Prisma } from "@prisma/client";
import { Tx } from "./employee-access";
import { EmployeeSearchDto } from "./employee.dto";
import { decodePublishedForest } from "../articles/article-comparison";
import { validatePublishedVersion } from "../articles/article-version-validation";
import {
  fingerprint,
  recallsLastNight,
  validTimezone,
} from "./employee-contract";
import { HttpException } from "@nestjs/common";
import { libraryAccess } from "../library/library-policy";
import { decodeForest } from "../articles/article-forest";
import { sessionEvidence } from "./employee-session-policy";

export interface SourceRef {
  type: string;
  id: string;
  version: string;
}
export interface SearchHit extends SourceRef {
  title: string;
  excerpt: string;
  at: string;
  href: string;
  topicId?: string;
}
const vocabulary = [
  ["price", "pricing", "narx", "narxi", "narxlar", "цена", "цены", "стоимость"],
  ["quote", "quotes", "quotation", "taklif", "kotirovka", "смета", "сметы"],
  ["customer", "client", "mijoz", "клиент"],
  ["approved", "confirmed", "tasdiqlangan", "утвержден", "подтвержден"],
  ["decision", "decide", "decided", "qaror", "решение", "решили"],
  ["partner", "hamkor", "партнер", "партнёр"],
];
function keywords(q: string) {
  const words: string[] =
    q
      .toLocaleLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return [
    ...new Set([
      ...words,
      ...vocabulary.filter((row) => row.some((w) => words.includes(w))).flat(),
    ]),
  ].slice(0, 25);
}
const uuidIn = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");
type Row = {
  id: string;
  title: string;
  body: string;
  version: string;
  at: Date;
  topicId?: string;
  role?: string;
};
function rank(row: Row, query: string, words: string[]) {
  const id = query.match(uuidIn)?.[0]?.toLowerCase(),
    title = row.title.toLowerCase(),
    body = row.body.toLowerCase();
  if (id === row.id.toLowerCase()) return 10000;
  const exact =
    title === query
      ? 1000
      : title.includes(query)
        ? 300
        : body.includes(query)
          ? 180
          : 0;
  const terms = words.reduce(
    (n, w) => n + (title.includes(w) ? 4 : body.includes(w) ? 1 : 0),
    0,
  );
  return exact + terms + (terms && row.role === "decision" ? 8 : 0);
}
export async function searchSources(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  input: EmployeeSearchDto,
  refs?: SourceRef[],
): Promise<SearchHit[]> {
  const q = input.q.trim().toLowerCase(),
    words = keywords(q),
    look = q.match(uuidIn)?.[0]?.toLowerCase();
  if (!refs && !q) return [];
  const range = {
    gte: input.since ? new Date(input.since) : undefined,
    lt: input.until ? new Date(input.until) : undefined,
  };
  const recall = !refs && recallsLastNight(q);
  if (recall) {
    const zone = input.timezone ?? "UTC";
    validTimezone(zone);
    const [night] = await tx.$queryRaw<
      { start: Date; finish: Date }[]
    >`SELECT ((day-1+time '18:00') AT TIME ZONE ${zone}) AS start, LEAST(clock_timestamp(),((day+time '06:00') AT TIME ZONE ${zone})) AS finish FROM (SELECT (clock_timestamp() AT TIME ZONE ${zone})::date AS day) t`;
    range.gte ??= night!.start;
    range.lt ??= night!.finish;
  }
  const types = refs ? new Set(refs.map((r) => r.type)) : null;
  const want = (type: string) =>
    (!input.type || type === input.type) && (!types || types.has(type));
  const ids = (type: string) =>
    refs?.filter((r) => r.type === type).map((r) => r.id);
  const needle = [...new Set([q, ...words])].filter(Boolean).map(escapeLike);
  const match = (fields: string[]) =>
    needle.flatMap((term) =>
      fields.map((f) => ({
        [f]: { contains: term, mode: "insensitive" as const },
      })),
    );
  const root = "/projects/" + e.projectId;
  // Rank before the limit so that a recent burst cannot displace an exact older source.
  const candidates = async (rows: Prisma.Sql) => {
    const patterns = Prisma.join(needle.map((term) => "%" + term + "%"));
    const result = await tx.$queryRaw<
      { id: string }[]
    >(Prisma.sql`SELECT d.id FROM (${rows}) d
      CROSS JOIN plainto_tsquery('simple',${q}) query
      WHERE (${range.gte ?? null}::timestamptz IS NULL OR d.at>=${range.gte ?? null}) AND (${range.lt ?? null}::timestamptz IS NULL OR d.at<${range.lt ?? null})
      AND (d.id=${look ?? ""} OR to_tsvector('simple',d.title||' '||d.body) @@ query OR lower(d.title||' '||d.body) LIKE ANY(ARRAY[${patterns}]))
      ORDER BY (d.id=${look ?? ""}) DESC,(lower(d.title)=${q}) DESC,(strpos(lower(d.title),${q})>0) DESC,(strpos(lower(d.body),${q})>0) DESC,
      ts_rank_cd(to_tsvector('simple',d.title||' '||d.body),query) DESC,d.at DESC,d.id LIMIT 80`);
    return result.map((r) => r.id);
  };
  const hits: Array<{ score: number; hit: SearchHit }> = [];
  const include = (type: string, row: Row, href: string) => {
    if (
      refs &&
      !refs.some(
        (r) => r.type === type && r.id === row.id && r.version === row.version,
      )
    )
      return;
    const score =
      refs || (recall && row.role === "decision") ? 1 : rank(row, q, words);
    if (
      !score ||
      (range.gte && row.at < range.gte) ||
      (range.lt && row.at >= range.lt)
    )
      return;
    const pos = Math.max(0, row.body.toLowerCase().indexOf(q) - 60);
    hits.push({
      score,
      hit: {
        type,
        id: row.id,
        version: row.version,
        title: row.title.slice(0, 150),
        excerpt: row.body.slice(pos, pos + 300),
        at: row.at.toISOString(),
        href,
        ...(row.topicId ? { topicId: row.topicId } : {}),
      },
    });
  };
  if (want("message") || input.type === "decision") {
    const eligible = refs
      ? ids("message")
      : recall
        ? undefined
        : await candidates(
            Prisma.sql`SELECT m.id,t.title,m.text AS body,m."createdAt" AS at FROM "EmployeeMessage" m JOIN "EmployeeTopic" t ON t.id=m."topicId" WHERE t."employeeId"=${e.id} AND (${input.type !== "decision"} OR m.role='decision')`,
          );
    // Generated messages contain only private answers or receipt notices. Decisions are explicit owner statements.
    const rows = await tx.employeeMessage.findMany({
      where: {
        topic: { employeeId: e.id },
        createdAt: range,
        ...(recall || input.type === "decision" ? { role: "decision" } : {}),
        ...(eligible ? { id: { in: eligible } } : {}),
      },
      take: 80,
      orderBy: { sequence: "desc" },
      include: { topic: { select: { title: true } } },
    });
    for (const r of rows)
      include(
        "message",
        {
          id: r.id,
          title: r.topic.title,
          body: r.text,
          version: String(r.sequence),
          at: r.createdAt,
          topicId: r.topicId,
          role: r.role,
        },
        root + "/employee?message=" + r.id,
      );
  }
  if (want("task") && !recall) {
    const base: Prisma.TaskWhereInput = {
      workspaceId: e.workspaceId,
      boardEntry: { status: { board: { projectId: e.projectId } } },
      humanState: { deletedAt: null, archivedAt: null },
    };
    const eligible = refs
      ? ids("task")
      : await candidates(
          Prisma.sql`SELECT t.id,t.title,t.description AS body,h."updatedAt" AS at FROM "Task" t JOIN "TaskHumanState" h ON h."taskId"=t.id JOIN "TaskBoardEntry" b ON b."taskId"=t.id JOIN "TaskBoard" p ON p.id=b."boardId" WHERE p."projectId"=${e.projectId} AND t."workspaceId"=${e.workspaceId} AND h."deletedAt" IS NULL AND h."archivedAt" IS NULL`,
        );
    const rows = await tx.task.findMany({
      where: {
        ...base,
        id: { in: eligible },
      },
      take: 80,
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        title: true,
        description: true,
        updatedAt: true,
        humanState: { select: { revision: true, updatedAt: true } },
      },
    });
    for (const r of rows)
      include(
        "task",
        {
          id: r.id,
          title: r.title,
          body: r.description,
          version: fingerprint([
            r.title,
            r.description,
            r.humanState?.revision,
          ]),
          at: r.humanState?.updatedAt ?? r.updatedAt,
        },
        root + "/tasks?task=" + r.id,
      );
  }
  let filesAllowed = false;
  if (want("file") && !recall && grants.has("projects.files.read")) {
    try {
      await libraryAccess(tx, e.ownerId, e.projectId);
      filesAllowed = true;
    } catch (err) {
      if (
        !(err instanceof HttpException) ||
        ![403, 404, 409].includes(err.getStatus())
      )
        throw err;
    }
  }
  if (filesAllowed) {
    const rows = await tx.libraryEntry.findMany({
      where: {
        projectId: e.projectId,
        kind: "file",
        trashDepth: 0,
        trashedAt: null,
        archived: false,
        ...(refs
          ? { id: { in: ids("file") } }
          : { OR: [{ id: look ?? "" }, ...match(["name"])] }),
      },
      take: 60,
      orderBy: { updatedAt: "desc" },
      select: { id: true, name: true, updatedAt: true, parentId: true },
    });
    for (const r of rows)
      include(
        "file",
        {
          id: r.id,
          title: r.name,
          body: r.name,
          version: r.updatedAt.toISOString(),
          at: r.updatedAt,
        },
        root + "/marketing?entry=" + r.id,
      );
  }
  if (want("draft") && !recall) {
    const space = await tx.articleDraftSpace.findUnique({
      where: {
        projectId_ownerId: { projectId: e.projectId, ownerId: e.ownerId },
      },
      include: {
        versions: {
          select: { createdAt: true },
          orderBy: { revision: "desc" },
          take: 1,
        },
      },
    });
    if (space)
      for (const d of decodeForest(space.forest).articles)
        include(
          "draft",
          {
            id: d.id,
            title: d.title,
            body: d.text,
            version: fingerprint([d.title, d.text]),
            at: space.versions[0]?.createdAt ?? new Date(0),
          },
          root + "/spaces?draft=" + d.id,
        );
  }
  if (refs && want("session")) {
    for (const id of ids("session") ?? []) {
      const s = await sessionEvidence(tx, e, id);
      if (s?.status === "COMPLETED" && s.libraryBinding?.checkpoint)
        include(
          "session",
          {
            id: s.id,
            title: "Managed Session",
            body: "Reviewed workspace checkpoint",
            version: fingerprint([s.id, s.libraryBinding.checkpoint]),
            at: s.updatedAt,
          },
          root + "/sessions?sessionId=" + s.id,
        );
    }
  }
  if (want("article") && !recall) {
    const space = await tx.articlePublicationSpace.findUnique({
      where: { projectId: e.projectId },
    });
    const visible = space
      ? decodePublishedForest(space.forest).readingOrder
      : [];
    if (visible.length) {
      const documents = await tx.articleDocument.findMany({
        where: {
          projectId: e.projectId,
          id: {
            in: refs
              ? visible.filter((id) => ids("article")!.includes(id))
              : visible,
          },
        },
        include: { head: true },
      });
      for (const doc of documents) {
        if (!doc.head) continue;
        const data = (await validatePublishedVersion(tx, doc.head, e.projectId))
          .after.article;
        if (data)
          include(
            "article",
            {
              id: doc.id,
              title: data.title,
              body: data.text,
              version: doc.head.id,
              at: doc.head.createdAt,
            },
            root + "/spaces?article=" + doc.id,
          );
      }
    }
  }
  return hits
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.hit.at.localeCompare(a.hit.at) ||
        a.hit.id.localeCompare(b.hit.id),
    )
    .slice(0, refs ? refs.length : 8)
    .map((x) => x.hit);
}
export function sourceRefs(data: unknown): SourceRef[] {
  return Array.isArray(data)
    ? data.filter(
        (v): v is SourceRef =>
          !!v &&
          typeof v.id === "string" &&
          typeof v.type === "string" &&
          typeof v.version === "string",
      )
    : [];
}
export const refsJson = (refs: SourceRef[]) =>
  refs.map(({ type, id, version }) => ({ type, id, version }));
