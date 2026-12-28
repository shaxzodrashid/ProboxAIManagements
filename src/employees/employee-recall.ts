import { Prisma } from "@prisma/client";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import type { InboxItem } from "./employee-conversation";
import { keywordsOf, lexicalKey, synonymsFor } from "./employee-terms";

type Match = {
  id: string;
  role: string;
  at: Date;
  replyToId: string | null;
  text: string;
};

// The original private transcript is the long-term record. Don't copy it
// into inferred profile facts, or allow a more recent topic to shadow it.
// Exclude derived replies with private sources, which require message.read.
export async function relatedMessages(
  tx: Tx,
  employeeId: string,
  s: InboxItem,
  query: string,
  offset = 0,
  automatic = false,
) {
  const terms = keywordsOf(query).slice(0, 32);
  const related = synonymsFor(terms).filter((t) => !terms.includes(t));
  if (!terms.length) return { items: [], nextOffset: null };
  const page = automatic ? 5 : 12;
  const phrase = lexicalKey(query);
  const rows = await tx.$queryRaw<Match[]>(Prisma.sql`
    WITH history AS MATERIALIZED (
      SELECT m.id, m.role, m."createdAt" AS at, m."replyToId", m.text, employee_lexical_key(m.text) AS body
      FROM "EmployeeTopic" t JOIN "EmployeeMessage" m ON m."topicId"=t.id
      LEFT JOIN "EmployeeWork" w ON w.id=m."resultWorkId"
      LEFT JOIN "EmployeeRun" original ON original."messageId"=m.id
      LEFT JOIN "EmployeeRun" r ON r.id=coalesce(w."runId",original.id)
      WHERE t."employeeId"=${employeeId} AND m.sequence<${s.run.message.sequence}
        AND m.role IN ('owner','decision','employee') AND m.text<>''
        AND m.text NOT LIKE 'Memory · %'
        AND (m.role<>'employee' OR (r.pro AND w.state='done' AND w.kind IN ('chat','plan','route')))
        AND (w.id IS NULL OR w."sourceRefs" IS NULL OR w."sourceRefs"='[]'::jsonb)
        AND (r.id IS NULL OR r.status NOT IN ('superseded','cancelled'))
    )
    SELECT id,role,at,"replyToId",text FROM history
    CROSS JOIN LATERAL (
      SELECT sum(weight) AS score FROM
       (SELECT unnest(${terms}::text[]) term, 4 AS weight UNION ALL SELECT unnest(${related}::text[]), 1) words
      WHERE strpos(body,term)>0
    ) ranks
    WHERE score>0
    ORDER BY (strpos(body,${phrase})>0) DESC, score DESC, at DESC,id
    LIMIT ${page + 1} OFFSET ${offset}`);
  return {
    items: rows.slice(0, page).map((row) => {
      const text = historyText(row.text);
      const normalized = lexicalKey(text);
      const positions = [...terms, ...related]
        .map((t) => normalized.indexOf(t))
        .filter((i) => i >= 0);
      const start = positions.length
        ? Math.max(0, Math.min(...positions) - 140)
        : 0;
      return {
        ...row,
        text: text.slice(start, start + 800),
        partial: start > 0 || text.length > 800,
      };
    }),
    nextOffset: rows.length > page ? offset + page : null,
  };
}
