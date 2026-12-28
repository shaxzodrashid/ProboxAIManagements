import type {
  EmployeeMessage,
  EmployeeRun,
  EmployeeWork,
} from "@prisma/client";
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
