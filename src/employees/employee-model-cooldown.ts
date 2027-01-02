import type { Tx } from "./employee-access";

// A 429 on one project agent must not pause a different owner or a different
// route. Keep only the latest deadline, with no provider response or prompts.
export async function modelCooldown(tx: Tx, employeeId: string, model: string) {
  const row = await tx.employeeModelCooldown.findUnique({
    where: { employeeId_model: { employeeId, model } },
    select: { until: true },
  });
  return row && row.until > new Date() ? row.until : null;
}

// Optional reviews have no work-attempt backoff of their own. A missing or
// expired Retry-After still gets the same minimum delay as a first attempt.
export function reviewRetryAt(retryAfterMs: number) {
  return new Date(Date.now() + Math.max(2000, retryAfterMs));
}

export async function recordRateLimit(
  tx: Tx,
  employeeId: string,
  model: string,
  until: Date,
) {
  const [saved] = await tx.$queryRaw<{ until: Date }[]>`
    INSERT INTO "EmployeeModelCooldown" AS c ("employeeId", model, "until")
      VALUES (${employeeId}, ${model}, ${until})
    ON CONFLICT ("employeeId", model) DO UPDATE
      SET "until" = GREATEST(c."until", EXCLUDED."until")
    RETURNING "until"`;
  return saved!.until;
}
