import type { EmployeeWork, Prisma, ProjectEmployee } from "@prisma/client";
import type { PlanStep, Plan } from "./employee-contract";
import type { Output } from "./employee-routing";
import { refsJson, type SourceRef } from "./employee-search";

export function requiredOutputs(work: EmployeeWork): Output[] {
  const values = (work.target as { deliverables?: Output[] } | null)
    ?.deliverables;
  return Array.isArray(values) ? values : [];
}
function satisfies(step: PlanStep, kind: Output) {
  if (kind === "task" || kind === "draft") return step.kind === kind;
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
    plan.steps.every((s) => ["question", "search", "browser"].includes(s.kind))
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
  earlier: Pick<EmployeeWork, "key" | "instruction" | "kind">[],
) {
  const required = requiredOutputs(step);
  const gatherOnly = plan.steps.every((s) =>
    ["search", "browser", "question"].includes(s.kind),
  );
  const resume =
    plan.resume ||
    (gatherOnly &&
      (required.length > 0 || plan.steps.some((s) => s.kind === "question")));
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
    const denied = p.kind !== "question" && !e.capabilities.includes(p.kind);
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
          (w) => w.kind === p.kind && w.instruction === p.instruction,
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
        ["analysis", "search", "browser", "question"].includes(p.kind),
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
