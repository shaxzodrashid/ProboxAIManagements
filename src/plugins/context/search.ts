import { Prisma } from "@prisma/client";
import { searchMode } from "../../employees/employee-encoder";
import { nearest } from "../../employees/employee-index";
import {
  validatedRows,
  type SourceRow,
} from "../../employees/employee-sources";
import {
  featureAlias,
  keywordsOf,
  lexicalKey,
  synonymsFor,
} from "../../employees/employee-terms";
import { shortKey } from "../../sessions/session-mention-queries";
import { historyText } from "../../sessions/session-history";
import { storedTaskDeadline } from "../../tasks/task-deadline-value";
import type { Access, Tx } from "./access";
import {
  ContextError,
  kinds,
  reference,
  unavailable,
  uuid,
  type Request,
} from "./contract";
import { sourceRows } from "./sources";
import { citation, excerpt } from "./presentation";

type Query = Extract<Request, { name: "search" }>["arguments"];
type Match = SourceRow & { match: string; start: number | null };
export type Vector = { employeeId: string; vector: number[] };
const threshold = () => Number(process.env.PROBOXAI_E5_MIN_SCORE);
export function semanticEnabled(a: Access) {
  return (
    a.employee &&
    !a.employee.paused &&
    a.employee.capabilities.includes("search") &&
    searchMode(a.projectId) === "canary" &&
    threshold() > 0 &&
    threshold() < 1
  );
}

function exact(
  project: string,
  input: string,
):
  { id?: string; key?: string; types?: string[]; within?: string } | undefined {
  if (uuid.test(input)) return { id: input.toLowerCase() };
  if (/^#?s-(?:[0-9]{1,5}|[a-f\d]{4})$/i.test(input))
    return {
      key: "#" + input.replace(/^#/, "").toUpperCase(),
      types: ["thread"],
    };
  if (/^task-(?:[0-9]{1,3}|[a-f\d]{4})$/i.test(input))
    return { key: input.toUpperCase(), types: ["task"] };
  if (/^(?:https?:\/\/[^/]+)?\/projects\//i.test(input)) {
    const url = new URL(input, "https://project.invalid");
    if (url.pathname.split("/")[2]?.toLowerCase() !== project)
      throw unavailable();
    const session = url.searchParams.get("sessionId");
    if (session && !uuid.test(session)) throw unavailable();
    for (const key of ["turn", "response", "entry", ...kinds, "sessionId"]) {
      const value = url.searchParams.get(key);
      if (value === null) continue;
      if (!uuid.test(value)) throw unavailable();
      const types =
        key === "sessionId"
          ? ["thread"]
          : key === "entry"
            ? ["file", "job"]
            : [key];
      return {
        id: value.toLowerCase(),
        types,
        ...(session && key !== "sessionId"
          ? { within: "thread:" + session }
          : {}),
      };
    }
    throw new ContextError(
      "Use a ProboxAI link to an individual record or search for its title.",
    );
  }
  if (
    input.includes(":") &&
    kinds.includes(input.split(":", 1)[0]!.toLowerCase())
  ) {
    const { id, type } = reference(input);
    return { id, types: [type] };
  }
  return undefined;
}
export function strategy(project: string, input: Query) {
  const text = input.query?.trim() ?? "";
  const direct = exact(project, text);
  const strict = /^"[^"]+"$/u.test(text);
  const q = lexicalKey(strict ? text.slice(1, -1) : text);
  if (text && !q)
    throw new ContextError("Supply a phrase or omit query to browse.");
  const terms = keywordsOf(q).slice(0, 12);
  const alias = featureAlias(q);
  const expanded = [
    ...new Set([...(alias ? [alias] : []), ...synonymsFor(terms)]),
  ].filter((t) => !terms.includes(t));
  return {
    direct,
    q,
    strict,
    terms,
    expanded,
    semantic: !!q && !strict && !direct,
  };
}

// Strict IDs and quoted text never fall through to fuzzy candidates. Rank
// complete phrases and matching words ahead of aliases and near spellings.
// A validated vector hit adds evidence without displacing exact title hits.
function rank(
  rows: Prisma.Sql,
  plan: ReturnType<typeof strategy>,
  dense: { type: string; id: string; start: number; score: number }[],
) {
  const { direct, q, strict, terms, expanded } = plan;
  if (direct || !q) {
    const key = direct?.key;
    const filter = key
      ? Prisma.sql`WHERE ${shortKey(Prisma.sql`d.id`, key.startsWith("#") ? "#S-" : "TASK-")}=${key}`
      : direct?.id
        ? Prisma.sql`WHERE d.id=${direct.id}`
        : Prisma.empty;
    return Prisma.sql`SELECT d.*,0 AS score,${direct ? "exact" : "recent"}::text AS match,NULL::int AS start FROM (${rows}) d ${filter}`;
  }
  const fuzzy = !strict && q.length >= 4 && q.length <= 64;
  return Prisma.sql`
    WITH normalized AS MATERIALIZED (
      SELECT d.*,CASE WHEN type IN ('turn','response','comment','message','group_message') THEN ''
        ELSE employee_lexical_key(title) END AS name,employee_lexical_key(body) AS content FROM (${rows}) d
    ), signals AS (
      SELECT n.*,v.start,v.score AS similarity,
        CASE WHEN name=${q} THEN 1200 WHEN strpos(name,${q})>0 THEN 680 WHEN strpos(content,${q})>0 THEN 560 ELSE 0 END AS phrase,
        ${
          strict || !terms.length
            ? Prisma.sql`0`
            : Prisma.sql`(SELECT sum(CASE WHEN strpos(name,w)>0 THEN 2 WHEN strpos(content,w)>0 THEN 1 ELSE 0 END)
          FROM unnest(${terms}::text[]) AS w) * 160 / ${terms.length}::int`
        } AS words,
        ${strict || !expanded.length ? Prisma.sql`false` : Prisma.sql`EXISTS(SELECT FROM unnest(${expanded}::text[]) AS w WHERE strpos(name,w)>0 OR strpos(content,w)>0)`} AS alias,
        ${fuzzy ? Prisma.sql`word_similarity(${q},left(name,300))` : Prisma.sql`0`} AS typo
      FROM normalized n LEFT JOIN jsonb_to_recordset(${JSON.stringify(dense)}::jsonb) AS v(type text,id text,start int,score float8)
        ON n.id=v.id AND n.type=v.type
    )
    SELECT type,id,title,body,at,revision,parent,role,start,
      phrase+words+(CASE WHEN alias THEN 75 ELSE 0 END)+coalesce(similarity*150,0)+typo*35+
        (CASE WHEN type='task' AND phrase=1200 THEN 200 ELSE 0 END)+
        (CASE WHEN role='decision' THEN 8 ELSE 0 END) AS score,
      CASE WHEN phrase=1200 THEN 'exact' WHEN phrase>0 THEN 'phrase' WHEN words>0 THEN 'keyword'
        WHEN similarity IS NOT NULL THEN 'semantic' WHEN alias THEN 'alias' ELSE 'fuzzy' END AS match
    FROM signals WHERE phrase>0 OR words>0 OR alias OR typo>=0.55 OR similarity IS NOT NULL`;
}

export async function search(
  tx: Tx,
  a: Access,
  input: Query,
  plan: ReturnType<typeof strategy>,
  vector?: Vector,
) {
  const { direct, q, terms, expanded } = plan;
  const tasksOnly = input.assignee || input.taskState || input.column;
  const types = (tasksOnly ? ["task"] : (input.sources ?? a.sources)).filter(
    (t) => !direct?.types || direct.types.includes(t),
  );
  if (direct?.within && input.within && direct.within !== input.within)
    throw unavailable();
  const sources = await sourceRows(
    tx,
    a,
    types,
    direct?.within ?? input.within,
    input,
  );
  const rows = Prisma.sql`SELECT * FROM (${sources}) live WHERE true
    ${input.since ? Prisma.sql`AND at>=${new Date(input.since)}` : Prisma.empty}
    ${input.until ? Prisma.sql`AND at<${new Date(input.until)}` : Prisma.empty}`;
  const limit = input.limit ?? 8,
    offset = input.offset ?? 0;
  const useDense =
    vector && a.employee?.id === vector.employeeId && semanticEnabled(a);
  const candidates = useDense
    ? await nearest(tx, a.employee!, rows, vector!.vector, 64)
    : [];
  const dense = candidates
    .filter((m) => m.score >= threshold())
    .map(({ id, type, start, score }) => ({ id, type, start, score }));
  const ranked = rank(rows, plan, dense);
  const results = await tx.$queryRaw<Match[]>(Prisma.sql`
    SELECT * FROM (${ranked}) ranked ORDER BY score DESC, at DESC, type, id LIMIT ${limit + 1} OFFSET ${offset}`);
  const page = await validatedRows(tx, a, results.slice(0, limit));
  const taskIds = page.filter((r) => r.type === "task").map((r) => r.id);
  const tasks = taskIds.length
    ? await tx.task.findMany({
        where: { id: { in: taskIds }, workspaceId: a.workspaceId },
        select: {
          id: true,
          humanState: {
            select: { priority: true, completed: true, archivedAt: true },
          },
          deadline: { select: { value: true } },
          boardEntry: {
            select: {
              boardId: true,
              status: {
                select: {
                  name: true,
                  board: {
                    select: { project: { select: { archivedAt: true } } },
                  },
                },
              },
            },
          },
          sharedEntries: {
            where: { boardId: a.boardId! },
            select: { status: { select: { name: true } } },
          },
        },
      })
    : [];
  const items = page.map((r, i) => {
    const { match, start } = results[i]!;
    const task =
      r.type === "task" ? tasks.find((t) => t.id === r.id) : undefined;
    const status =
      task?.boardEntry?.boardId === a.boardId
        ? task?.boardEntry?.status
        : task?.sharedEntries[0]?.status;
    return {
      ...citation(a.projectId, r),
      ...(task && status
        ? {
            column: historyText(status.name),
            archived: !!(
              task.humanState?.archivedAt ||
              task.boardEntry?.status.board.project.archivedAt
            ),
            completed: task.humanState?.completed ?? null,
            priority: task.humanState?.priority ?? null,
            deadline: storedTaskDeadline(task.deadline?.value ?? null),
          }
        : {}),
      match,
      ...excerpt(
        r,
        q && !direct ? [q, ...terms, ...expanded] : [],
        start ?? undefined,
      ),
    };
  });
  return {
    mode: direct
      ? "exact"
      : !q
        ? "recent"
        : plan.strict
          ? "literal"
          : candidates.length
            ? "hybrid"
            : "lexical",
    ...(plan.semantic && semanticEnabled(a) && !candidates.length
      ? {
          semantic:
            "Unavailable or no matching index. Showing live text matches.",
        }
      : {}),
    items,
    nextOffset: results.length > limit ? offset + limit : null,
    ...(!items.length
      ? {
          hint: "No visible matches on this page. Try fewer terms, remove filters or check overview for available sources.",
        }
      : {}),
  };
}
