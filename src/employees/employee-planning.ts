import { isDeepStrictEqual } from "node:util";
import type { EmployeeWork, Prisma, ProjectEmployee } from "@prisma/client";
import {
  delegatedStep,
  type PlanStep,
  type Plan,
  fingerprint,
} from "./employee-contract";
import type { Output } from "./employee-routing";
import type { Outcome } from "./employee-outcomes";
import { lexicalKey } from "./employee-terms";
import {
  refsJson,
  sourceRefs,
  type SourceRef,
  type SearchHit,
} from "./employee-search";
import { readTarget } from "./employee-documents";
import { waitTarget } from "./employee-calendar";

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

type PriorStep = Pick<EmployeeWork, "key" | "instruction" | "kind"> & {
  target?: unknown;
};
function sameEvidence(a: PriorStep, b: PlanStep) {
  if (a.kind !== b.kind) return false;
  switch (b.kind) {
    case "search":
      // This is exactly the text sent to searchProject.
      return (
        lexicalKey(a.instruction.slice(0, 180)) ===
        lexicalKey(b.instruction.slice(0, 180))
      );
    case "question":
      return lexicalKey(a.instruction) === lexicalKey(b.instruction);
    case "read_file":
      return sameRead(a.target, b.target);
    case "task_check":
    case "browser":
      return isDeepStrictEqual(a.target, b.target);
    default:
      return false;
  }
}

const passageKey = (v: SourceRef) =>
  JSON.stringify([v.type, v.id, v.version, v.start ?? 0]);
function emptyRounds(step: EmployeeWork, refs: SourceRef[]) {
  const target = step.target as {
    searchOnly?: boolean;
    emptySearches?: number;
  } | null;
  if (!target?.searchOnly) return 0;
  const previous = new Set(sourceRefs(step.sourceRefs).map(passageKey));
  return refs.some(
    (r) =>
      r.type !== "memory" &&
      r.type !== "experience" &&
      !previous.has(passageKey(r)),
  )
    ? 0
    : (target.emptySearches ?? 0) + 1;
}

// Preserve the bounded model input without permanently crowding out later
// discoveries. Every reference (including omitted ones) is still revalidated.
export function contextSources(step: EmployeeWork, hits: SearchHit[]) {
  if (hits.length <= 16) return hits;
  const previous = new Set(sourceRefs(step.sourceRefs).map(passageKey));
  const media = requiredOutputs(step).some(
    (o) => o === "video" || o === "image",
  );
  const score = (hit: SearchHit) =>
    (hit.type === "attachment" ? 16 : 0) +
    (hit.match === "exact" ? 8 : 0) +
    (media && (hit.type === "file" || hit.type === "job") ? 4 : 0) +
    (!previous.has(passageKey(hit)) ? 2 : 0);
  return [...hits].sort((a, b) => score(b) - score(a)).slice(0, 16);
}

// Each round is append-only. Previous evidence and answers remain prerequisites
// for the next round, including when the new graph uses a key for a second time.
export function planningRows(
  step: EmployeeWork,
  e: ProjectEmployee,
  plan: Extract<Plan, { steps: PlanStep[] }>,
  refs: SourceRef[],
  earlier: PriorStep[],
  verification?: {
    acceptance: string;
    readOnly: boolean;
    requiredOutcomes?: Outcome[];
    requiredFiles?: import("./employee-deliverable-request").FileRequirement[];
  },
) {
  const required = requiredOutputs(step);
  const gatherOnly = plan.steps.every((s) =>
    ["search", "browser", "question", "read_file", "task_check"].includes(
      s.kind,
    ),
  );
  const resume =
    !!verification ||
    plan.resume ||
    (gatherOnly &&
      (required.length > 0 ||
        plan.steps.some(
          (s) => s.kind === "question" || s.kind === "read_file",
        )));
  const occupied = new Set(earlier.map((p) => p.key));
  const map = new Map<string, string>();
  const rows: Prisma.EmployeeWorkCreateManyInput[] = [];
  const reusable = earlier.filter((s) => step.dependencies.includes(s.key));
  for (const p of plan.steps) {
    // Reuse a completed prerequisite even when a mixed plan has new work.
    // A later dependency on its proposed alias still points to the real key.
    const prior = reusable.find((w) => sameEvidence(w, p));
    if (prior) {
      map.set(p.key, prior.key);
      continue;
    }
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
    reusable.push({ ...p, key });
    const denied = !delegatedStep(p.kind, e.capabilities);
    rows.push({
      runId: step.runId,
      ...p,
      key,
      dependencies,
      ...(p.kind === "session" || p.kind === "task"
        ? { contextMessageIds: step.contextMessageIds }
        : {}),
      sourceRefs: refsJson(refs),
      ...(p.kind === "wait"
        ? { dueAt: new Date(waitTarget(p.target).until) }
        : {}),
      target: p.target ? { ...p.target } : undefined,
      state: denied ? "denied" : "queued",
      result: denied ? "CAPABILITY_NOT_DELEGATED" : null,
    });
  }
  if (!rows.length) return null;
  const keys = rows.map((r) => r.key);
  if (resume) {
    const searchOnly = rows.every((row) => row.kind === "search");
    const emptySearches = emptyRounds(step, refs);
    // A new query can still be useful after one miss. After two fruitless
    // rounds, ask the planner for another approach before spending more.
    if (!verification && searchOnly && emptySearches >= 2) return null;
    rows.push({
      runId: step.runId,
      key: "_continue_" + earlier.length,
      kind: "plan",
      title: "Continue with the evidence",
      instruction:
        "Finish the original assignment. Use the prior results and owner answers. Do not repeat them.",
      dependencies: [...step.dependencies, ...keys],
      sourceRefs: refsJson(refs),
      target: {
        deliverables: required,
        ...verification,
        ...(searchOnly ? { searchOnly, emptySearches } : {}),
      },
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
