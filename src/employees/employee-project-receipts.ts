import { ConflictException } from "@nestjs/common";
import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { projectPathReader } from "./employee-project-lookup";
import { refsJson, sourceRefs, type SourceRef } from "./employee-search";
import { validateEvidence } from "./employee-turn-context";

export type ProjectMutation = {
  operation: "mkdir" | "create" | "edit" | "trash";
  path: string;
};
type Assignment = {
  step: Pick<
    EmployeeWork,
    "id" | "runId" | "key" | "sourceRefs" | "dependencies"
  >;
  e: ProjectEmployee;
  grants: Set<string>;
};

const changed = () => new ConflictException("SOURCE_CHANGED");
const receiptKey = (ref: SourceRef) =>
  JSON.stringify([
    ref.type,
    ref.id,
    ref.version,
    ref.projectPath?.employeeId,
    ref.projectPath?.path,
    ref.projectPath?.metadataOnly,
  ]);

// Called only after the normal Session authority and source checks, under
// the same workspace lock as the actual mutation. Never advance a file
// that supplied content to the planner, or an earlier result or note.
export async function prepareProjectReceipts(
  tx: Tx,
  root: string,
  { step, e, grants }: Assignment,
  { operation, path }: ProjectMutation,
) {
  const split = path.lastIndexOf("/");
  const parent = split < 0 ? "" : path.slice(0, split);
  const changing = path.slice(split + 1);
  const creating = operation === "create" || operation === "mkdir";
  const touches = (ref: SourceRef) => {
    if (ref.type !== "project_path" || ref.projectPath?.employeeId !== e.id)
      return false;
    const name = ref.projectPath.path;
    return (
      name === parent ||
      name === path ||
      (operation === "mkdir" && name.startsWith(path + "/"))
    );
  };
  const affected = sourceRefs(step.sourceRefs).filter(touches);
  // Failing after an edit or a Trash move would leave the project
  // changed while the planner's original content proof is invalid.
  if (
    !creating &&
    affected.some(
      ({ projectPath }) =>
        projectPath?.path === path && projectPath.metadataOnly !== true,
    )
  )
    throw changed();
  // Never refresh a historical dependency. A prior content read in a
  // different step must also stop an edit before publication.
  if (step.dependencies.length) {
    const dependencies = await tx.employeeWork.findMany({
      where: { runId: step.runId, key: { in: step.dependencies } },
      select: { sourceRefs: true },
    });
    if (dependencies.some((row) => sourceRefs(row.sourceRefs).some(touches)))
      throw changed();
  }
  if (!affected.length) return;
  const continuations = await tx.employeeWork.findMany({
    where: {
      runId: step.runId,
      kind: "plan",
      state: "queued",
      dependencies: { has: step.key },
      OR: [{ key: { startsWith: "_continue_" } }, { key: "_verify" }],
    },
    select: { id: true, sourceRefs: true },
  });
  const allowed = new Set(affected.map(receiptKey));
  if (
    continuations.some((row) =>
      sourceRefs(row.sourceRefs).some(
        (ref) => touches(ref) && !allowed.has(receiptKey(ref)),
      ),
    )
  )
    throw changed();
  const compare = {
    changing,
    listed: affected.some((ref) => ref.projectPath?.path === parent),
    movingToTrash: operation === "trash" && !parent,
  };
  const read = await projectPathReader(root);
  if (!read) throw changed();
  const before = await read(parent, compare);
  if (
    !before?.comparison ||
    before.comparison.target !== (creating ? undefined : "file")
  )
    throw changed();
  for (const ref of affected) {
    const name = ref.projectPath!.path;
    const old = name === parent ? before : await read(name);
    if (
      old?.version !== ref.version ||
      (name !== parent && old.kind !== (creating ? "missing" : "file"))
    )
      throw changed();
  }
  const original = before.comparison.fingerprint;
  return async (published?: string) => {
    const after = await read(parent, compare);
    const expected =
      operation === "trash"
        ? undefined
        : operation === "mkdir"
          ? "directory"
          : "file";
    if (
      !after?.comparison ||
      after.comparison.fingerprint !== original ||
      after.comparison.target !== expected ||
      after.comparison.published !== published
    )
      throw changed();
    const updates = new Map<string, SourceRef>();
    for (const ref of affected) {
      const name = ref.projectPath!.path;
      const next = name === parent ? after : await read(name);
      if (
        !next ||
        (name === path &&
          (next.kind !== (expected ?? "missing") ||
            next.published !== published)) ||
        (name !== path && name !== parent && next.kind !== "missing")
      )
        throw changed();
      // A missing target that became a file supplied no bytes either.
      // Only the writer's verified publication can advance that pin again.
      updates.set(receiptKey(ref), {
        ...ref,
        version: next.version,
        projectPath: {
          employeeId: e.id,
          path: name,
          ...(next.kind === "file" ? { metadataOnly: true as const } : {}),
        },
      });
    }
    // Verification plans share the exact assignment receipts. Restrict
    // updates to direct, unstarted continuations of this Session.
    const pending = [];
    for (const row of [step, ...continuations]) {
      const previous = sourceRefs(row.sourceRefs);
      const next = previous.map((ref) => updates.get(receiptKey(ref)) ?? ref);
      if (!next.some((ref, i) => ref !== previous[i])) continue;
      await validateEvidence(tx, e, grants, next);
      pending.push({ id: row.id, previous, next });
    }
    for (const { id, previous, next } of pending) {
      const result = await tx.employeeWork.updateMany({
        where: {
          id,
          runId: step.runId,
          sourceRefs: { equals: refsJson(previous) },
        },
        data: { sourceRefs: refsJson(next) },
      });
      if (result.count !== 1) throw changed();
    }
  };
}
