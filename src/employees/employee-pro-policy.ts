// Evaluate rollout only at intake. A worker must honour the persisted choice
// even when the API/worker flag has since been rolled back.
export function proEnabled(projectId: string) {
  const projects = (process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase());
  return projects.includes("*") || projects.includes(projectId.toLowerCase());
}

export function proCallLimit() {
  const n = Number(process.env.PROBOXAI_EMPLOYEE_PRO_CALLS);
  return Number.isSafeInteger(n) && n > 0 && n <= 128 ? n : 24;
}
