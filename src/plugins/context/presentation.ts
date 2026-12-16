import type { SourceRow } from "../../employees/employee-sources";
import { sourceHref, sourcePaths } from "../../employees/employee-sources";
import { fingerprint } from "../../employees/employee-contract";
import { lexicalKey } from "../../employees/employee-terms";
import { historyText } from "../../sessions/session-history";
import { parents } from "./sources";

export function citation(projectId: string, r: SourceRow) {
  const parentType = parents[r.type];
  let href: string | undefined;
  if (
    Object.hasOwn(sourcePaths, r.type) ||
    ["turn", "response"].includes(r.type)
  )
    href = sourceHref(projectId, r);
  if (r.type === "thread")
    href = sourceHref(projectId, { ...r, type: "session" });
  if (parentType === "task" && r.type !== "thread" && r.parent)
    href = sourceHref(projectId, { ...r, type: "task", id: r.parent });
  if (r.type === "topic") href = "/projects/" + projectId + "/employee";
  const party =
    r.type === "comment" || r.type === "group_message"
      ? { authorId: r.role }
      : r.type === "checklist"
        ? { assigneeId: r.role }
        : r.role
          ? { role: historyText(r.role).slice(0, 80) }
          : {};
  return {
    ref: r.type + ":" + r.id,
    title: r.title.slice(0, 200),
    at: r.at.toISOString(),
    version: fingerprint([
      r.type,
      r.id,
      r.title,
      r.body,
      r.revision,
      r.parent,
      r.role,
    ]).slice(0, 24),
    ...(href ? { href } : {}),
    ...(r.parent && parentType ? { parent: parentType + ":" + r.parent } : {}),
    ...party,
    ...(["draft", "message", "topic", "memory"].includes(r.type)
      ? { visibility: "private" }
      : {}),
  };
}

// Count Unicode code points, as the embedding service does. Start excerpts
// near evidence even when a document is several pages long.
export function excerpt(r: SourceRow, terms: string[], denseStart?: number) {
  const body = Array.from(r.body);
  let start = 0;
  if (body.length > 360) {
    const normalized = lexicalKey(r.body);
    const found = terms.find((t) => normalized.includes(t));
    if (found) {
      const index = normalized.indexOf(found);
      start = Math.max(0, Array.from(normalized.slice(0, index)).length - 95);
      // Folded whitespace and compatibility characters can shift the match
      // far from that estimate. Locate it in the original, redacted text.
      if (
        !lexicalKey(body.slice(start, start + 360).join("")).includes(found)
      ) {
        let low = 0,
          high = body.length;
        while (low < high) {
          const end = Math.floor((low + high) / 2);
          if (lexicalKey(body.slice(0, end).join("")).includes(found))
            high = end;
          else low = end + 1;
        }
        start = Math.max(0, low - Array.from(found).length - 50);
      }
    } else if (denseStart !== undefined)
      start = Math.max(0, denseStart - Array.from(r.title).length - 1);
  }
  return {
    excerpt: body.slice(start, start + 360).join(""),
    ...(start ? { offset: start } : {}),
    truncated: start > 0 || body.length > 360,
  };
}
