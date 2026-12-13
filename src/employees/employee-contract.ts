import { BadRequestException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { sessionTarget, type SessionTarget } from "./employee-session-policy";
import { designTarget, type DesignTarget } from "./employee-design-review";
import { browserTarget, type BrowserTarget } from "./employee-browser";

export const capabilities = [
  "search",
  "analysis",
  "draft",
  "task",
  "session",
  "design_review",
  "browser",
] as const;
export type Capability = (typeof capabilities)[number];
export type StepKind = Capability | "question";
export interface PlanStep {
  key: string;
  kind: StepKind;
  title: string;
  instruction: string;
  dependencies: string[];
  target?: SessionTarget | DesignTarget | BrowserTarget;
}
export type Plan = { answer: string } | { steps: PlanStep[]; resume?: true };
export const fingerprint = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const plain = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
export function validatePlan(value: unknown): Plan {
  const invalid = () => new Error("Invalid planner response");
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  const p = value as Record<string, unknown>;
  if (
    Object.keys(p).length !== 1 &&
    !(
      Object.keys(p).length === 2 &&
      "resume" in p &&
      p.resume === true &&
      Array.isArray(p.steps)
    )
  )
    throw invalid();
  if (plain(p.answer, 100000) && !p.answer.includes("\0"))
    return { answer: p.answer.trim() };
  if (!Array.isArray(p.steps) || p.steps.length < 1) throw invalid();
  const known = new Set<string>();
  const steps: PlanStep[] = [];
  for (const s of p.steps) {
    if (
      !s ||
      typeof s !== "object" ||
      Object.keys(s).some(
        (k) =>
          ![
            "key",
            "kind",
            "title",
            "instruction",
            "dependencies",
            "target",
          ].includes(k),
      ) ||
      (!["session", "design_review", "browser"].includes(s.kind) &&
        s.target !== undefined) ||
      typeof s.key !== "string" ||
      !/^[a-z][a-z0-9_-]{0,39}$/.test(s.key) ||
      known.has(s.key) ||
      ![...capabilities, "question"].includes(s.kind) ||
      !plain(s.title, 160) ||
      !plain(s.instruction, 6000) ||
      !Array.isArray(s.dependencies) ||
      s.title.includes("\0") ||
      s.instruction.includes("\0") ||
      new Set(s.dependencies).size !== s.dependencies.length ||
      !s.dependencies.every(
        (k: unknown) => typeof k === "string" && known.has(k),
      )
    )
      throw invalid();
    known.add(s.key);
    steps.push({
      key: s.key,
      kind: s.kind,
      title: s.title.trim(),
      instruction: s.instruction.trim(),
      dependencies: s.dependencies,
      ...(s.kind === "session"
        ? { target: sessionTarget(s.target, true) }
        : {}),
      ...(s.kind === "design_review" ? { target: designTarget(s.target) } : {}),
      ...(s.kind === "browser" ? { target: browserTarget(s.target) } : {}),
    });
  }
  if (
    p.resume === true &&
    steps.some((s) => !["question", "search", "browser"].includes(s.kind))
  )
    throw invalid();
  return { steps, ...(p.resume === true ? { resume: true as const } : {}) };
}
export function topicWindowMs() {
  const n = Number(process.env.PROBOXAI_EMPLOYEE_TOPIC_MINUTES ?? 60);
  return (Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 60) * 60000;
}
export function validTimezone(zone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone }).format(0);
  } catch {
    throw new BadRequestException("Invalid schedule timezone");
  }
}
export const recallsLastNight = (q: string) =>
  /(last night|yesterday evening|kecha (?:kechqurun|tunda)|вчера вечером|прошлой ночью)/iu.test(
    q,
  ) && /(decid|decision|qaror|реши|решен)/iu.test(q);
