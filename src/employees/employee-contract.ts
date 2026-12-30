import { BadRequestException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { sessionTarget, type SessionTarget } from "./employee-session-policy";
import { designTarget, type DesignTarget } from "./employee-design-review";
import { browserTarget, type BrowserTarget } from "./employee-browser";
import {
  documentTarget,
  readTarget,
  type DocumentTarget,
  type ReadTarget,
} from "./employee-documents";
import { questionTarget, type QuestionTarget } from "./employee-questions";
import {
  scheduleRule,
  waitTarget,
  type ScheduleRule,
} from "./employee-calendar";
import { taskCheckTarget, type TaskFilter } from "./employee-task-check";
import type { AgentTarget } from "../plugins/agent-plugins";
import { pluginTarget } from "./employee-plugins";

export const capabilities = [
  "search",
  "analysis",
  "draft",
  "task",
  "session",
  "design_review",
  "browser",
  "plugin",
] as const;
export type Capability = (typeof capabilities)[number];
export const intakeTitle = "Respond to the request";

// Older workers stored a rollout label on the two internal intake steps.
// Leave owner content and model-authored titles intact.
export function workTitle(
  work: { key: string; title: string },
  modelLed: boolean,
) {
  return modelLed &&
    (work.key === "_route" || work.key === "_plan") &&
    work.title === "Pro"
    ? intakeTitle
    : work.title;
}

export type StepKind =
  | Capability
  | "question"
  | "subagent"
  | "document"
  | "read_file"
  | "schedule"
  | "wait"
  | "task_check";
export function delegatedStep(kind: string, grants: string[]) {
  return (
    [
      "plan",
      "question",
      "summary",
      "chat",
      "route",
      "read_file",
      "schedule",
      "wait",
    ].includes(kind) ||
    grants.includes(
      kind === "document" || kind === "subagent"
        ? "analysis"
        : kind === "task_check"
          ? "search"
          : kind,
    )
  );
}
export interface PlanStep {
  key: string;
  kind: StepKind;
  title: string;
  instruction: string;
  dependencies: string[];
  target?:
    | SessionTarget
    | DesignTarget
    | BrowserTarget
    | AgentTarget
    | QuestionTarget
    | DocumentTarget
    | { filter: TaskFilter }
    | ScheduleRule
    | { until: string }
    | ReadTarget;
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
      (![
        "session",
        "design_review",
        "browser",
        "plugin",
        "document",
        "read_file",
        "schedule",
        "wait",
        "task_check",
        "question",
      ].includes(s.kind) &&
        s.target !== undefined) ||
      (s.kind === "session" && !s.target?.model) ||
      typeof s.key !== "string" ||
      !/^[a-z][a-z0-9_-]{0,39}$/.test(s.key) ||
      known.has(s.key) ||
      (s.kind === "schedule" && p.steps.length !== 1) ||
      ![
        ...capabilities,
        "subagent",
        "question",
        "document",
        "read_file",
        "schedule",
        "wait",
        "task_check",
      ].includes(s.kind) ||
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
      ...(s.kind === "plugin" ? { target: pluginTarget(s.target) } : {}),
      ...(s.kind === "document" ? { target: documentTarget(s.target) } : {}),
      ...(s.kind === "read_file" ? { target: readTarget(s.target) } : {}),
      ...(s.kind === "schedule" ? { target: scheduleRule(s.target) } : {}),
      ...(s.kind === "wait" ? { target: waitTarget(s.target) } : {}),
      ...(s.kind === "task_check" ? { target: taskCheckTarget(s.target) } : {}),
      ...(s.kind === "question" && s.target !== undefined
        ? { target: questionTarget(s.target) }
        : {}),
    });
  }
  if (
    p.resume === true &&
    steps.some(
      (s) =>
        !["question", "search", "browser", "read_file", "task_check"].includes(
          s.kind,
        ),
    )
  )
    throw invalid();
  return { steps, ...(p.resume === true ? { resume: true as const } : {}) };
}
// A stop in progress or an uncertain result still needs attention.
export const resolvedRuns = ["completed", "cancelled", "superseded"];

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
