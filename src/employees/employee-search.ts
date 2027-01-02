import { Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ProjectEmployee, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { historyText } from "../sessions/session-history";
import { Tx, ownedEmployee, Scope } from "./employee-access";
import { EmployeeSearchDto } from "./employee.dto";
import {
  fingerprint,
  recallsLastNight,
  validTimezone,
} from "./employee-contract";
import {
  type InboxSessions,
  sessionEvidence,
  sessionReceipt,
} from "./employee-session-policy";
import {
  allowedSources,
  sourceHref,
  validatedRows,
  SourceRow,
} from "./employee-sources";
import {
  featureAlias,
  lexicalKey,
  keywordsOf,
  synonymsFor,
} from "./employee-terms";
import { nearest, withHash, passage } from "./employee-index";
import { encode, searchMode } from "./employee-encoder";
import { projectPathSources } from "./employee-project-sources";

export interface SourceRef {
  type: string;
  id: string;
  version: string;
  /** Private project-relative lookup key, omitted from hydrated SearchHit objects. */
  projectPath?: { employeeId: string; path: string; metadataOnly?: true };
  start?: number;
  match?: "exact" | "lexical" | "semantic";
}
export interface SearchHit extends SourceRef {
  title: string;
  excerpt: string;
  at: string;
  href: string;
  topicId?: string;
  location?: string;
}

const logger = new Logger("EmployeeSearch");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const uuidIn = /\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/i;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");
const referenceKey = (r: SourceRef) =>
  JSON.stringify([r.type, r.id, r.version, r.start, r.match]);
const kinds: Record<string, string> = {
  message: "message",
  memory: "memory",
  task: "task",
  article: "article",
  draft: "draft",
  entry: "library",
  file: "file",
  job: "job",
  sessionId: "session",
  turn: "turn",
  response: "response",
};
export function lookup(input: EmployeeSearchDto, e: ProjectEmployee) {
  const raw = input.q.trim(),
    q = lexicalKey(raw);
  const typed =
    /^(message|memory|task|article|draft|file|job|turn|response|session):\s*(.+)$/iu.exec(
      raw,
    );
  let id = raw.match(uuidIn)?.[0]?.toLowerCase();
  let type = typed?.[1]?.toLowerCase();
  let sessionId = input.sessionId?.toLowerCase();
  let invalid = !!typed && !uuid.test(typed[2]!);
  if (/^(?:https?:\/\/[^/]+)?\/projects\//iu.test(raw)) {
    try {
      const url = new URL(raw, "https://project.invalid");
      const path = url.pathname.split("/");
      invalid = path[2]?.toLowerCase() !== e.projectId;
      const params = [...url.searchParams].filter(([field]) =>
        Object.hasOwn(kinds, field),
      );
      const param =
        params.find(([field]) => field === "turn" || field === "response") ??
        params[0];
      if (!param || !uuid.test(param[1])) invalid = true;
      else {
        type = kinds[param[0]];
        id = param[1].toLowerCase();
        const session = url.searchParams.get("sessionId")?.toLowerCase();
        if (
          session &&
          (!uuid.test(session) || (sessionId && sessionId !== session))
        )
          invalid = true;
        sessionId ??= session;
      }
    } catch {
      invalid = true;
    }
  }
  if (type === "session") {
    if (sessionId && id !== sessionId) invalid = true;
    sessionId = id;
    id = undefined;
  }
  const alias = featureAlias(q);
  const exact = !!id || !!type;
  let types =
    input.type === "session"
      ? new Set(["turn", "response"])
      : input.type
        ? new Set([input.type])
        : undefined;
  const constrain = (allowed: string[]) => {
    types = new Set(allowed.filter((v) => !types || types.has(v)));
    if (!types.size) invalid = true;
  };
  if (type && type !== "session")
    constrain(
      type === "library"
        ? ["file", "job"]
        : type === "message" && input.type === "decision"
          ? ["decision"]
          : [type],
    );
  if (sessionId) constrain(["turn", "response"]);
  const words = keywordsOf(q).slice(0, 16);
  const synonyms = synonymsFor(words);
  const terms = [
    ...new Set([q, ...(alias ? [alias] : []), ...words, ...synonyms]),
  ].filter(Boolean);
  return { q, id, invalid, exact, alias, terms, types, sessionId };
}

async function scoped(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  input: EmployeeSearchDto,
  route: ReturnType<typeof lookup>,
) {
  let since = input.since ? new Date(input.since) : null,
    until = input.until ? new Date(input.until) : null;
  const recall =
    !route.exact &&
    recallsLastNight(route.q) &&
    (!input.type || ["message", "decision"].includes(input.type)) &&
    !route.sessionId;
  if (recall) {
    const zone = input.timezone ?? "UTC";
    validTimezone(zone);
    const [night] = await tx.$queryRaw<
      { start: Date; finish: Date }[]
    >`SELECT ((day-1+time '18:00') AT TIME ZONE ${zone}) AS start,LEAST(clock_timestamp(),((day+time '06:00') AT TIME ZONE ${zone})) AS finish FROM (SELECT (clock_timestamp() AT TIME ZONE ${zone})::date AS day) n`;
    since ??= night!.start;
    until ??= night!.finish;
  }
  const rows = await allowedSources(
    tx,
    e,
    grants,
    recall ? new Set(["decision"]) : route.types,
    route.sessionId,
  );
  return {
    recall,
    rows: Prisma.sql`SELECT * FROM (${rows}) d WHERE true
    ${since ? Prisma.sql`AND d.at>=${since}` : Prisma.empty}
    ${until ? Prisma.sql`AND d.at<${until}` : Prisma.empty}
    ${input.excludeMessageId ? Prisma.sql`AND (d.type<>'message' OR d.id<>${input.excludeMessageId})` : Prisma.empty}`,
  };
}

function rowHit(
  e: ProjectEmployee,
  r: SourceRow & { version: string },
  ref: Partial<SourceRef>,
): SearchHit {
  const start = ref.start ?? Array.from(r.title).length + 1;
  const excerpt =
    Array.from(passage(r))
      .slice(start, start + 480)
      .join("")
      .trim() || r.title.slice(0, 480);
  const location =
    r.type === "message"
      ? r.parent
      : r.type === "memory"
        ? r.role
        : r.type === "file" ||
            r.type === "job" ||
            r.type === "turn" ||
            r.type === "response"
          ? r.parent
          : undefined;
  return {
    type: r.type,
    id: r.id,
    version: r.version,
    title: r.title.slice(0, 160),
    excerpt,
    at: r.at.toISOString(),
    href: sourceHref(e.projectId, r),
    ...(ref.start !== undefined ? { start: ref.start } : {}),
    ...(ref.match ? { match: ref.match } : {}),
    ...(location ? { location } : {}),
    ...(r.type === "message" && r.parent ? { topicId: r.parent } : {}),
  };
}
async function paths(tx: Tx, e: ProjectEmployee, hits: SearchHit[]) {
  const ids = hits
    .filter((h) => ["file", "job"].includes(h.type))
    .map((h) => h.id);
  if (ids.length) {
    const rows = await tx.$queryRaw<
      { id: string; path: string }[]
    >`SELECT f.id,string_agg(a.name,' / ' ORDER BY u.pos) AS path FROM "LibraryEntry" f
      JOIN LATERAL unnest(f.ancestors) WITH ORDINALITY AS u(id,pos) ON true
      JOIN "LibraryEntry" a ON a.id=u.id AND a."projectId"=f."projectId" AND a."trashDepth"=0 AND a."trashedAt" IS NULL
      WHERE f."projectId"=${e.projectId} AND f.id=ANY(${ids}::text[]) GROUP BY f.id`;
    for (const hit of hits)
      if (ids.includes(hit.id))
        hit.location = rows.find((r) => r.id === hit.id)?.path ?? hit.location;
  }
  return hits;
}

async function hydrate(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  refs: SourceRef[],
  sessions?: InboxSessions,
) {
  const direct = refs.filter(
    (r) => r.type !== "session" && r.type !== "project_path",
  );
  const byKey = new Map<string, SearchHit>();
  for (const hit of await projectPathSources(tx, e, grants, refs))
    byKey.set(referenceKey(hit), hit);
  if (direct.length) {
    const sources = await allowedSources(
      tx,
      e,
      grants,
      new Set(direct.map((r) => r.type)),
    );
    const rows = await tx.$queryRaw<SourceRow[]>(
      Prisma.sql`SELECT * FROM (${sources}) d WHERE d.id=ANY(${direct.map((r) => r.id)}::text[])`,
    );
    for (const r of await validatedRows(tx, e, rows)) {
      for (const ref of direct.filter(
        (v) => v.id === r.id && v.type === r.type && v.version === r.version,
      ))
        byKey.set(referenceKey(ref), rowHit(e, r, ref));
    }
  }
  for (const ref of refs.filter((r) => r.type === "session")) {
    const s = sessions
      ? sessions.get(ref.id)
      : await sessionEvidence(tx, e, ref.id);
    if (!s || ref.version !== sessionReceipt(s)) continue;
    let excerpt = "Managed workspace checkpoint";
    if (!s.libraryBinding) {
      // Use the same authorized, completed assistant snapshots as Session
      // search and bind the reply to the exact turn this agent delegated.
      const visible = await allowedSources(
        tx,
        e,
        grants,
        new Set(["response"]),
        s.id,
      );
      const [last] = await tx.$queryRaw<{ body: string }[]>`
        SELECT r.body FROM (${visible}) r JOIN "SessionEvent" v ON r.id = v.id
        WHERE v."turnId" = ${s.creationInitialTurnId} ORDER BY v.sequence DESC LIMIT 1`;
      excerpt = last?.body
        ? historyText(last.body).slice(0, 1600)
        : "Project Session completed. Runner exit observed.";
    }
    byKey.set(referenceKey(ref), {
      ...ref,
      title: s.libraryBinding ? "Managed Session" : "Project Session",
      excerpt,
      at: s.updatedAt.toISOString(),
      href: "/projects/" + e.projectId + "/sessions?sessionId=" + s.id,
    });
  }
  return paths(
    tx,
    e,
    refs.flatMap((r) => byKey.get(referenceKey(r)) ?? []),
  );
}

// Share evidence only inside one authorized, repeatable-read snapshot.
// Two revisions of the same source must never validate one another.
export async function resolveSources(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  work: { sourceRefs: unknown }[],
  sessions?: InboxSessions,
) {
  const all = [
    ...new Map(
      work
        .flatMap((w) => sourceRefs(w.sourceRefs))
        .map((ref) => [referenceKey(ref), ref]),
    ).values(),
  ];
  const live = new Map<string, SearchHit>();
  for (let i = 0; i < all.length; i += 40) {
    const hits = await hydrate(tx, e, grants, all.slice(i, i + 40), sessions);
    for (const hit of hits) live.set(referenceKey(hit), hit);
  }
  return (refs: SourceRef[]) =>
    refs.flatMap((ref) => {
      const hit = live.get(referenceKey(ref));
      return hit ? [hit] : [];
    });
}

export async function searchSources(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  input: EmployeeSearchDto,
  refs?: SourceRef[],
): Promise<SearchHit[]> {
  if (refs) return hydrate(tx, e, grants, refs);
  return (await searchSourcePage(tx, e, grants, input)).items;
}

// Rank a stable block at a time so a broad query can reach the entire
// authorized project without materializing all source text on every read.
export async function searchSourcePage(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  input: EmployeeSearchDto,
  page = 0,
  markCompleteText = false,
): Promise<{ items: SearchHit[]; nextOffset: number | null }> {
  const blockSize = 64;
  const base = Math.floor(page / blockSize) * blockSize;
  const within = page - base;
  const route = lookup(input, e);
  if (route.invalid || !route.q) return { items: [], nextOffset: null };
  const { q, id, alias, terms } = route;
  const { rows, recall } = await scoped(tx, e, grants, input, route);
  const candidates =
    route.exact || recall
      ? Prisma.sql`SELECT * FROM (${rows}) d
    ${id ? Prisma.sql`WHERE d.id=${id}` : Prisma.empty} ORDER BY d.at DESC,d.id,d.type LIMIT ${blockSize + 1} OFFSET ${base}`
      : Prisma.sql`WITH normalized AS MATERIALIZED (SELECT d.*,employee_lexical_key(d.title) AS name,employee_lexical_key(d.body) AS content FROM (${rows}) d)
    SELECT type,id,title,body,at,revision,parent,role FROM normalized
    WHERE name LIKE ANY(${terms.map((t) => "%" + escapeLike(t) + "%")}::text[]) OR content LIKE ANY(${terms.map((t) => "%" + escapeLike(t) + "%")}::text[])
    ORDER BY (name=${q} OR name=${alias ?? q}) DESC,(strpos(name,${q})>0) DESC,(strpos(content,${q})>0) DESC,
      ts_rank_cd(to_tsvector('simple',left(name||' '||content,60000)),plainto_tsquery('simple',${q})) DESC,at DESC,id,type LIMIT ${blockSize + 1} OFFSET ${base}`;
  const ranked = [];
  const matches = await tx.$queryRaw<SourceRow[]>(candidates);
  for (const row of await validatedRows(tx, e, matches.slice(0, blockSize))) {
    const title = lexicalKey(row.title),
      body = lexicalKey(row.body);
    const exact = route.exact || recall || title === q || title === alias;
    const found = terms.find((t) => body.includes(t));
    const score = exact
      ? 10000
      : (title.includes(q) ? 300 : body.includes(q) ? 180 : 0) +
        terms.reduce(
          (n, t) => n + (title.includes(t) ? 4 : body.includes(t) ? 1 : 0),
          0,
        );
    if (!score) continue;
    const offset = found
      ? Math.max(0, Array.from(body.slice(0, body.indexOf(found))).length - 90)
      : 0;
    const hit = rowHit(e, row, {
      match: exact ? "exact" : "lexical",
      ...(offset ? { start: Array.from(row.title).length + 1 + offset } : {}),
    });
    // Only the model needs to know whether a second read would supply
    // additional text. Keep the public search response backward compatible.
    if (markCompleteText && ["task", "article", "draft"].includes(row.type))
      Object.assign(hit, {
        complete:
          hit.title === row.title && !offset && hit.excerpt === row.body.trim(),
      });
    ranked.push({ hit, score: score + (row.role === "decision" ? 8 : 0) });
  }
  const end = within + (input.limit ?? 10);
  const items = await paths(
    tx,
    e,
    ranked
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.hit.at.localeCompare(a.hit.at) ||
          a.hit.id.localeCompare(b.hit.id) ||
          a.hit.type.localeCompare(b.hit.type),
      )
      .slice(within, end)
      .map((r) => r.hit),
  );
  const nextOffset =
    end < ranked.length
      ? base + end
      : matches.length > blockSize
        ? base + blockSize
        : null;
  return { items, nextOffset };
}

export async function readProjectText(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  type: string,
  id: string,
  offset: number,
) {
  if (
    !e.capabilities.includes("search") ||
    !["task", "article", "draft"].includes(type)
  )
    return;
  const sources = await allowedSources(tx, e, grants, new Set([type]));
  const rows = await tx.$queryRaw<SourceRow[]>(
    Prisma.sql`SELECT * FROM (${sources}) r WHERE r.type=${type} AND r.id=${id}`,
  );
  const [row] = await validatedRows(tx, e, rows);
  if (!row) return;
  const chars = Array.from(row.body);
  const next = offset + 6000;
  return {
    result: {
      type,
      id,
      title: row.title,
      at: row.at,
      text: chars.slice(offset, next).join(""),
      nextOffset: next < chars.length ? next : null,
    },
    refs: [{ type, id, version: row.version }],
  };
}

async function semantic(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  input: EmployeeSearchDto,
  query: number[],
) {
  const { rows } = await scoped(tx, e, grants, input, lookup(input, e));
  const matches = await nearest(tx, e, rows, query, input.limit ?? 10);
  if (!matches.length) return { items: [], count: 0 };
  const threshold = Number(process.env.PROBOXAI_E5_MIN_SCORE);
  // A canary requires an explicit calibrated threshold. Shadow is diagnostic only.
  const candidates = matches.filter(
    (m) =>
      m.score >=
      (Number.isFinite(threshold) && threshold > 0 && threshold < 1
        ? threshold
        : 1),
  );
  const hydrated = await tx.$queryRaw<(SourceRow & { hash: string })[]>(
    Prisma.sql`SELECT * FROM (${withHash(rows)}) d WHERE d.id=ANY(${candidates.map((m) => m.id)}::text[])`,
  );
  const valid = await validatedRows(tx, e, hydrated);
  const items = candidates.flatMap((m) => {
    const i = hydrated.findIndex(
      (r) =>
        r.type === m.type &&
        r.id === m.id &&
        r.hash === m.hash &&
        r.revision === m.revision,
    );
    return i < 0
      ? []
      : [rowHit(e, valid[i]!, { match: "semantic", start: m.start })];
  });
  return { items, count: matches.length };
}

// No network calls while holding a DB transaction, workspace lock or lease fence.
export async function searchProject(
  db: PrismaService,
  actor: Scope,
  project: string,
  input: EmployeeSearchDto,
  signal?: AbortSignal,
) {
  const traceId = randomUUID();
  const start = Date.now();
  const read = <T>(
    op: (tx: Tx, e: ProjectEmployee, g: Set<string>) => Promise<T>,
  ) =>
    db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(tx, actor, project);
        return op(tx, employee, grants);
      },
      { isolationLevel: "RepeatableRead", timeout: 12000 },
    );
  const baseline = await read(async (tx, e, g) => ({
    employeeId: e.id,
    mode: e.capabilities.includes("search")
      ? searchMode(project)
      : ("lexical" as const),
    route: lookup(input, e),
    items: await searchSources(tx, e, g, input),
  }));
  let selected = baseline.items,
    degraded = false,
    denseCount = 0;
  const mode = baseline.mode;
  if (
    mode !== "lexical" &&
    !baseline.route.exact &&
    !baseline.route.invalid &&
    baseline.route.q &&
    !recallsLastNight(input.q) &&
    selected[0]?.match !== "exact"
  ) {
    try {
      const [query] = await encode(
        "query",
        [input.q.trim()],
        signal,
        fingerprint([project, baseline.employeeId]),
      );
      const dense = await read((tx, e, g) =>
        e.id === baseline.employeeId && e.capabilities.includes("search")
          ? semantic(tx, e, g, input, query!.vector)
          : Promise.reject(new Error("Scope changed")),
      );
      denseCount = dense.count;
      if (mode === "canary") {
        const threshold = Number(process.env.PROBOXAI_E5_MIN_SCORE);
        degraded = !dense.count || !(threshold > 0 && threshold < 1);
        if (!degraded && dense.items.length) selected = dense.items;
      }
    } catch {
      degraded = true;
    }
  }
  const items = await read((tx, e, g) =>
    e.id === baseline.employeeId
      ? hydrate(tx, e, g, selected)
      : Promise.resolve([]),
  );
  const status =
    items.length !== selected.length
      ? "unavailable"
      : degraded
        ? "degraded"
        : items.length
          ? "ok"
          : "no_match";
  if (mode !== "lexical")
    logger.log(
      JSON.stringify({
        event: "employee_search",
        traceId,
        mode,
        status,
        elapsedMs: Date.now() - start,
        baselineCount: baseline.items.length,
        denseCount,
        returned: items.length,
      }),
    );
  return { traceId, status, items };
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

export const sourceReceipt = ({
  type,
  id,
  version,
  projectPath,
}: SourceRef) => ({
  type,
  id,
  version,
  ...(type === "project_path" && projectPath
    ? {
        projectPath: {
          employeeId: projectPath.employeeId,
          path: projectPath.path,
          ...(projectPath.metadataOnly === true
            ? { metadataOnly: true as const }
            : {}),
        },
      }
    : {}),
});

export const refsJson = (refs: SourceRef[]) =>
  refs.map((ref) => ({
    ...sourceReceipt(ref),
    ...(ref.start !== undefined ? { start: ref.start } : {}),
    ...(ref.match ? { match: ref.match } : {}),
  }));
