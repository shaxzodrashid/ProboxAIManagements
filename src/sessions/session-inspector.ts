import type { Prisma, SessionEvent } from "@prisma/client";
import { record } from "./safe-session-event";
import { sessionDetailProjection } from "./session-detail";
import { historyRedactor } from "./session-history";

type FileStat = { path: string | null; added: number; deleted: number };

// Read hunk bodies using their declared lengths: a real added line can itself
// start with "+++". An incomplete capture must never produce a partial total.
export function capturedDiffStats(diff: string) {
  if (!diff.startsWith("diff --git ") || diff.length > 1048576) return null;
  const files: FileStat[] = [];
  let file: FileStat | undefined;
  let before = 0,
    after = 0,
    added = 0,
    deleted = 0,
    fileCount = 0;
  for (let start = 0; start < diff.length;) {
    const newline = diff.indexOf("\n", start);
    const line = diff.slice(start, newline < 0 ? diff.length : newline);
    start += line.length + 1;
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (before || after) {
      const prefix = line[0];
      if (!file || (prefix !== "+" && prefix !== "-" && prefix !== " "))
        return null;
      if (prefix !== "+" && --before < 0) return null;
      if (prefix !== "-" && --after < 0) return null;
      if (prefix === "+") {
        file.added++;
        added++;
      }
      if (prefix === "-") {
        file.deleted++;
        deleted++;
      }
    } else if (line.startsWith("diff --git ")) {
      file = { path: null, added: 0, deleted: 0 };
      if (++fileCount <= 100) files.push(file);
    } else if (line.startsWith("@@")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk || !file) return null;
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (file && /^(?:--- |\+\+\+ |rename to |copy to )/.test(line)) {
      const path = line
        .replace(/^(?:--- |\+\+\+ |rename to |copy to )/, "")
        .trimEnd();
      if (path !== "/dev/null")
        file.path = path.replace(/^[ab]\//, "").slice(0, 4096);
    } else if (/^(?:GIT binary patch|Binary files |[+\- ])/.test(line))
      return null;
  }
  if (before || after) return null;
  return { fileCount, added, deleted, files };
}

export async function readInspector(
  tx: Prisma.TransactionClient,
  sessionId: string,
) {
  type Capture = Pick<
    SessionEvent,
    | "type"
    | "archivePayload"
    | "archiveHash"
    | "archivePolicyVersion"
    | "createdAt"
  > & {
    turnId: string | null;
    steps: unknown;
    objective: unknown;
    mode: unknown;
  };
  // Older runner adapters stored the typed archive under a public runner.omitted event.
  // Select the latest attempt, including failures. Keep oversized patches in the database.
  const [capture] = await tx.$queryRaw<Capture[]>`
    SELECT latest."turnId", patch.*,
      (SELECT "rawPayload"->'plan' FROM "SessionEvent" WHERE "sessionId" = ${sessionId}
        AND type = 'plan.updated' AND NOT ("rawPayload" ? 'agentId')
        ORDER BY sequence DESC LIMIT 1) AS steps,
      (SELECT "rawPayload"#>'{goal,objective}' FROM "SessionEvent"
        WHERE "sessionId" = ${sessionId} AND type = 'goal.updated'
        ORDER BY sequence DESC LIMIT 1) AS objective,
      (SELECT "rawPayload"->'mode' FROM "SessionEvent" WHERE "sessionId" = ${sessionId}
        AND "turnId" = latest."turnId" AND type = 'session.turn-mode' LIMIT 1) AS mode
    FROM (SELECT (SELECT id FROM "ProboxAiTurn" WHERE "sessionId" = ${sessionId}
                  ORDER BY "startedAt" DESC, id DESC LIMIT 1) AS "turnId") latest
    LEFT JOIN (
      SELECT type, "archiveHash", "archivePolicyVersion", "createdAt",
        CASE WHEN octet_length("archivePayload"->'data'->>'diff') <= 1048576
             THEN "archivePayload" END AS "archivePayload"
      FROM "SessionEvent" WHERE "sessionId" = ${sessionId}
        AND type IN ('runner.omitted','workspace.diff','workspace.diff_failed')
        AND "archivePayload"->>'type' IN ('workspace.diff','workspace.diff_failed')
      ORDER BY sequence DESC LIMIT 1
    ) patch ON true`;
  const projection = capture && sessionDetailProjection(capture);
  const stats =
    projection?.kind === "WORKSPACE_DIFF" &&
    projection.availability === "AVAILABLE" &&
    projection.content
      ? capturedDiffStats(projection.content)
      : null;
  const { steps, objective, turnId, mode } = capture!;
  const redact = historyRedactor();
  return {
    sessionId,
    turnId,
    planMode: mode === "plan",
    git: capture && stats ? { ...stats, capturedAt: capture.createdAt } : null,
    checklist: Array.isArray(steps)
      ? steps.slice(0, 50).flatMap((entry: unknown) => {
          const { step, status } = record(entry);
          return typeof step === "string" &&
            step.trim() &&
            typeof status === "string"
            ? [{ step: redact(step), status }]
            : [];
        })
      : [],
    goalObjective:
      typeof objective === "string" && objective ? redact(objective) : null,
  };
}
