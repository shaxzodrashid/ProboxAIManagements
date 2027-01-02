import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import { ConflictException } from "@nestjs/common";
import type { Tx } from "./employee-access";
import { sourceRefs, resolveSources, type SourceRef } from "./employee-search";
import {
  allowedSources,
  type SourceRow,
  validatedRows,
} from "./employee-sources";
import { sessionTarget } from "./employee-session-policy";

// A metadata preflight and a normal read have the same identity/version.
// Once any input used the contents, no subsequent read can loosen that pin.
function mergedReceipt(preferred: SourceRef, other: SourceRef) {
  if (preferred.version !== other.version)
    throw new ConflictException("SOURCE_CHANGED");
  return preferred.type === "project_path" &&
    preferred.projectPath?.metadataOnly &&
    !other.projectPath?.metadataOnly
    ? other
    : preferred;
}

export function dependencyEvidence(requirements: SourceRef[]) {
  const unique = new Map<string, SourceRef>();
  for (const ref of requirements) {
    const key = ref.type + ":" + ref.id;
    const prior = unique.get(key);
    unique.set(key, prior ? mergedReceipt(ref, prior) : ref);
  }
  return [...unique.values()];
}

export function mergeEvidence(refs: SourceRef[], additions: SourceRef[]) {
  for (const next of additions) {
    const index = refs.findIndex(
      (r) => r.type === next.type && r.id === next.id,
    );
    if (index < 0) refs.push(next);
    else refs[index] = mergedReceipt(refs[index]!, next);
  }
}

export async function currentSessions(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  ids: string[],
  scopeType: "session_history" | "session_status" = "session_history",
) {
  const current = new Map<string, SourceRef>();
  if (
    !ids.length ||
    !e.capabilities.includes("search") ||
    !grants.has("sessions.read")
  )
    return current;
  const scope = await allowedSources(tx, e, grants, new Set([scopeType]));
  const rows = await tx.$queryRaw<
    SourceRow[]
  >`SELECT * FROM (${scope}) s WHERE s.id=ANY(${[...new Set(ids)]}::text[])`;
  for (const { id, version, type } of await validatedRows(tx, e, rows))
    current.set(id, { id, version, type });
  return current;
}

type ReferencedWork = {
  kind: string;
  sourceRefs: unknown;
  artifactId: string | null;
};

// Recheck each work record as a unit. Even an unfinished Session with no
// completion receipt must still be visible under the live manager and file ACL.
export async function readableWork(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  work: ReferencedWork[],
  scopeType: "session_history" | "session_status" = "session_history",
) {
  const search = e.capabilities.includes("search");
  const candidates = work.filter(
    (w) =>
      search ||
      (!["search", "session", "task_check"].includes(w.kind) &&
        sourceRefs(w.sourceRefs).every((r) =>
          ["message", "memory"].includes(r.type),
        )),
  );
  const resolve = await resolveSources(tx, e, grants, candidates);
  const eligible = new Set(candidates);
  const sessions = await currentSessions(
    tx,
    e,
    grants,
    candidates.flatMap((w) => [
      ...(w.kind === "session" && w.artifactId ? [w.artifactId] : []),
      ...sourceRefs(w.sourceRefs).flatMap((r) =>
        r.type === "session" ? [r.id] : [],
      ),
    ]),
    scopeType,
  );
  return (w: ReferencedWork) => {
    if (!eligible.has(w)) return;
    const evidence = sourceRefs(w.sourceRefs);
    const sources = resolve(evidence);
    if (sources.length !== evidence.length) return;
    const refs = evidence.map((r) =>
      r.type === "attachment" ? { ...r, type: "upload_handle" } : r,
    );
    for (const id of [
      ...(w.kind === "session" && w.artifactId ? [w.artifactId] : []),
      ...evidence.flatMap((r) => (r.type === "session" ? [r.id] : [])),
    ]) {
      const receipt = sessions.get(id);
      if (!receipt) return;
      mergeEvidence(refs, [receipt]);
    }
    return { sources, refs };
  };
}

// Expose only the model selection for work with verified source access.
export function sessionSummary(
  w: Pick<EmployeeWork, "kind" | "target" | "artifactId">,
  e: ProjectEmployee,
  grants: Set<string>,
) {
  if (
    w.kind !== "session" ||
    !e.capabilities.includes("session") ||
    !grants.has("sessions.read")
  )
    return {};
  const { providerId, model, reasoningEffort } = sessionTarget(w.target, true);
  if (!providerId || !model || !reasoningEffort) return {};
  return {
    session: { providerId, model, reasoningEffort, created: !!w.artifactId },
  };
}
