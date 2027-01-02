import type {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
} from "@prisma/client";
import { validStatusEmoji } from "../accounts/custom-status";
import { historyText } from "../sessions/session-history";
export function excerpt(text: string, size: number) {
  const chars = Array.from(historyText(text).replace(/\s+/gu, " ").trim());
  return chars.length > size
    ? chars.slice(0, size - 1).join("") + "…"
    : chars.join("");
}

export type InboxItem = EmployeeWork & {
  run: EmployeeRun & { message: EmployeeMessage };
};

export type ReactionContext = {
  employeeReaction?: string;
  ownerReaction?: string;
};

// Only attach feedback to the visible message it annotates. Neither field
// participates in evidence, approvals, question answers or assignment input.
export function reactionContext(
  m: Pick<EmployeeMessage, "role" | "reaction" | "ownerReaction">,
  includeOwnerFeedback: boolean,
): ReactionContext {
  if (m.role === "owner" && m.reaction && validStatusEmoji(m.reaction))
    return { employeeReaction: m.reaction };
  if (
    includeOwnerFeedback &&
    m.role === "employee" &&
    m.ownerReaction &&
    validStatusEmoji(m.ownerReaction)
  )
    return { ownerReaction: m.ownerReaction };
  return {};
}
