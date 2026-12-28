import { BadRequestException } from "@nestjs/common";

export const priorities = ["quality", "speed", "cost"] as const;
export type Priority = (typeof priorities)[number];

// Both priorities have equal weight. Canonical order keeps re-saves stable.
export function priorityPair(values: readonly string[] = ["quality", "speed"]) {
  const pair = priorities.filter((key) => values.includes(key));
  if (values.length !== 2 || pair.length !== 2)
    throw new BadRequestException("Choose two different priorities");
  return pair;
}

export function workPreferences(values?: readonly string[]) {
  const pair = priorityPair(values);
  const guidance = !pair.includes("cost")
    ? "Optimize quality and turnaround. Parallelize independent investigations and verify important findings. Do not trade completeness for cost savings."
    : pair.includes("quality")
      ? "Optimize quality and cost. Reuse evidence, avoid redundant calls and prefer careful verification even when it takes longer."
      : "Optimize speed and cost. Take the shortest reliable path, reuse evidence and delegate only when it saves time or effort. Verify the requested outcome.";
  return { priorities: pair, guidance };
}
