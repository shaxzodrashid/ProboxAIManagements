import { BadRequestException } from "@nestjs/common";
import type { EmployeeWork } from "@prisma/client";
import { historyText } from "../sessions/session-history";

export type QuestionTarget = {
  options: { label: string; description: string }[];
};
const line = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  !!v.trim() &&
  v.length <= max &&
  !/[\p{Cc}\p{Cf}]/u.test(v) &&
  historyText(v) === v;
export function questionTarget(v: unknown): QuestionTarget {
  const t = v as QuestionTarget;
  if (
    !t ||
    Object.keys(t).length !== 1 ||
    !Array.isArray(t.options) ||
    t.options.length < 2 ||
    t.options.length > 5
  )
    throw new Error("Invalid question options");
  const options = t.options.map((o) => {
    if (
      !o ||
      !line(o.label, 100) ||
      Object.keys(o).some((k) => k !== "label" && k !== "description") ||
      (o.description !== undefined &&
        o.description !== "" &&
        !line(o.description, 240))
    )
      throw new Error("Invalid question option");
    return { label: o.label.trim(), description: o.description?.trim() ?? "" };
  });
  if (
    new Set(options.map((o) => o.label.normalize("NFKC").toLowerCase()))
      .size !== options.length
  )
    throw new Error("Duplicate question option");
  return { options };
}
type Question = Pick<EmployeeWork, "instruction" | "target">;
export function questionOptions(s: Question) {
  return s.target ? questionTarget(s.target).options : [];
}
export function displayQuestion(s: Question) {
  return [
    s.instruction,
    ...questionOptions(s).map(
      (o, i) =>
        i + 1 + ". " + o.label + (o.description ? " — " + o.description : ""),
    ),
  ].join("\n");
}
export function ownerAnswer(s: Question, answer?: string, option?: number) {
  if ((answer !== undefined) === (option !== undefined))
    throw new BadRequestException("Provide one answer or option");
  if (option !== undefined) {
    const selected = questionOptions(s)[option - 1];
    if (!selected) throw new BadRequestException("Choose a displayed option");
    return selected.label;
  }
  const value = answer?.trim();
  if (!value || value.includes("\0"))
    throw new BadRequestException("An answer is required");
  return value;
}
export function replyAnswer(s: Question, answer: string) {
  const n = /^([1-5])[.)]?$/.exec(answer.trim());
  return n ? (questionOptions(s)[Number(n[1]) - 1]?.label ?? answer) : answer;
}
