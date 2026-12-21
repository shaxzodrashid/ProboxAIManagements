import type { EmployeeWork, Prisma, ProjectEmployee } from "@prisma/client";
import {
  delegatedStep,
  type PlanStep,
  type Plan,
  fingerprint,
} from "./employee-contract";
import type { Output } from "./employee-routing";
import { refsJson, type SourceRef } from "./employee-search";
import { readTarget } from "./employee-documents";

function sameRead(a: unknown, b: unknown) {
  const canonical = (target: unknown) => {
    const t = readTarget(target);
    return fingerprint([t.attachmentId, t.offset ?? 0, t.column, t.groupBy]);
  };
  return canonical(a) === canonical(b);
}

export function requiredOutputs(work: EmployeeWork): Output[] {
  const values = (work.target as { deliverables?: Output[] } | null)
    ?.deliverables;
  return Array.isArray(values) ? values : [];
}
function satisfies(step: PlanStep, kind: Output) {
  if (
    kind === "task" ||
    kind === "draft" ||
    kind === "document" ||
    kind === "schedule"
  )
    return step.kind === kind;
  if (step.kind !== "session") return false;
  const plugin =
    step.target && "plugin" in step.target ? step.target.plugin : undefined;
  return kind === "session"
    ? !plugin
    : plugin === (kind === "image" ? "image-editor" : "video");
}
export function missingOutputs(plan: Plan, required: Output[]) {
  if (!("steps" in plan)) return required;
  if (
    plan.resume ||
    plan.steps.every((s) =>
      ["question", "search", "browser", "read_file", "task_check"].includes(
        s.kind,
      ),
    )
  )
    return [];
  return required.filter(
    (kind) => !plan.steps.some((step) => satisfies(step, kind)),
  );
}

// Each round is append-only. Previous evidence and answers remain prerequisites
// for the next round, including when the new graph uses a key for a second time.
export function planningRows(
  step: EmployeeWork,
  e: ProjectEmployee,
  plan: Extract<Plan, { steps: PlanStep[] }>,
  refs: SourceRef[],
  earlier: (Pick<EmployeeWork, "key" | "instruction" | "kind"> & {
    target?: unknown;
  })[],
) {
  const required = requiredOutputs(step);
  const gatherOnly = plan.steps.every((s) =>
    ["search", "browser", "question", "read_file", "task_check"].includes(
      s.kind,
    ),
  );
  const resume =
    plan.resume ||
    (gatherOnly &&
      (required.length > 0 ||
        plan.steps.some(
          (s) => s.kind === "question" || s.kind === "read_file",
        )));
  const occupied = new Set(earlier.map((p) => p.key));
  const map = new Map<string, string>();
  const rows: Prisma.EmployeeWorkCreateManyInput[] = [];
  for (const p of plan.steps) {
    let key = p.key;
    for (let i = 2; occupied.has(key); i++) key = p.key.slice(0, 30) + "_" + i;
    occupied.add(key);
    map.set(p.key, key);
    const dependencies = [
      ...new Set([
        ...step.dependencies,
        ...p.dependencies.map((k) => map.get(k)!),
      ]),
    ];
    const denied = !delegatedStep(p.kind, e.capabilities);
    rows.push({
      runId: step.runId,
      ...p,
      key,
      dependencies,
      sourceRefs: refsJson(refs),
      target: p.target ? { ...p.target } : undefined,
      state: denied ? "denied" : "queued",
      result: denied ? "CAPABILITY_NOT_DELEGATED" : null,
    });
  }
  const keys = rows.map((r) => r.key);
  if (resume) {
    if (
      plan.steps.every((p) =>
        earlier.some(
          (w) =>
            w.kind === p.kind &&
            (p.kind === "read_file"
              ? sameRead(w.target, p.target)
              : p.kind === "task_check"
                ? JSON.stringify(w.target) === JSON.stringify(p.target)
                : w.instruction === p.instruction),
        ),
      )
    )
      return null;
    rows.push({
      runId: step.runId,
      key: "_continue_" + earlier.length,
      kind: "plan",
      title: "Continue with the evidence",
      instruction:
        "Finish the original assignment. Use the prior results and owner answers. Do not repeat them.",
      dependencies: [...step.dependencies, ...keys],
      target: { deliverables: required },
    });
  } else {
    const consumed = new Set(plan.steps.flatMap((p) => p.dependencies));
    const sinks = plan.steps.filter((p) => !consumed.has(p.key));
    // One final writer already integrates the entire chain. A second pass can
    // discard detail and adds a full model round trip without another result.
    const finalWriter =
      sinks.length === 1 &&
      sinks[0]!.kind === "analysis" &&
      plan.steps.every((p) =>
        [
          "analysis",
          "search",
          "browser",
          "question",
          "read_file",
          "task_check",
        ].includes(p.kind),
      );
    if (
      !finalWriter &&
      (rows.length > 1 || ["search", "browser"].includes(rows[0]!.kind))
    ) {
      rows.push({
        runId: step.runId,
        key: "_delivery",
        kind: "summary",
        title: "Integrated result",
        instruction:
          "Synthesize the deliverables and decisions. Identify what was actually verified and any remaining limitations.",
        dependencies: keys,
      });
    }
  }
  return rows;
}
