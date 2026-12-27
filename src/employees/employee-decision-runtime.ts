import type { ProjectEmployee, Prisma } from "@prisma/client";
import type { Tx } from "./employee-access";
import type { InboxItem } from "./employee-conversation";
import {
  type DecisionBatch,
  supportsDecisionInput,
} from "./employee-decisions";
import { EmployeeModel, EmployeeModelError } from "./employee-model";
import {
  decisionModels,
  defaultDecisionProvider,
  type EmployeeModelCatalog,
  type DecisionProvider,
  type EmployeeProvider,
} from "./employee-model-catalog";

type Settings = Pick<ProjectEmployee, "decisionProvider" | "decisionFallback">;
export type DecisionPolicy = {
  preferred: DecisionProvider;
  fallback: boolean;
  legacyOnly?: true;
};
export function decisionPolicy(
  e: Settings,
  planner: EmployeeProvider,
  legacy = false,
): DecisionPolicy | undefined {
  if (planner === "gateway") return;
  const choice = e.decisionProvider ?? defaultDecisionProvider();
  if (choice === "openai" || choice === "deepmind")
    return { preferred: choice, fallback: e.decisionFallback };
  // Preserve the old, OpenAI-only installation switch. Explicit off wins.
  if (
    legacy &&
    e.decisionProvider == null &&
    choice === "legacy" &&
    planner === "openai"
  )
    return { preferred: "openai", fallback: false, legacyOnly: true };
}

export function decisionOrder(
  policy: DecisionPolicy,
  available: DecisionProvider[],
  batch: DecisionBatch,
) {
  const first = policy.preferred;
  const order: DecisionProvider[] = [first];
  if (policy.fallback) order.push(first === "deepmind" ? "openai" : "deepmind");
  return order.filter(
    (p) => available.includes(p) && supportsDecisionInput(p, batch.parts),
  );
}

export type ObservationKey = {
  workId: string;
  phase: "legacy" | "followup" | "task";
  evidenceHash: string;
};
export type DecisionJob = {
  key: ObservationKey;
  variant: "live" | "shadow";
  preferred: DecisionProvider;
  providers: DecisionProvider[];
  batch: DecisionBatch;
};

export function decisionModelKey(provider: DecisionProvider) {
  return provider + ":" + decisionModels[provider];
}

// Calls made for measurement never reduce the planner's budget. The workspace
// lock serializes the quota read and reservation across concurrent workers.
async function shadowRoom(tx: Tx, employeeId: string) {
  const limit = Number(
    process.env.PROBOXAI_EMPLOYEE_DECISIONS_SHADOW_LIMIT ?? 100,
  );
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) return false;
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const spent = await tx.employeeDecisionObservation.aggregate({
    where: { employeeId, variant: "shadow", createdAt: { gte: start } },
    _sum: { attempts: true },
  });
  return (spent._sum.attempts ?? 0) < limit;
}

export async function prepareDecision(
  tx: Tx,
  s: InboxItem,
  e: ProjectEmployee,
  catalog: EmployeeModelCatalog,
  policy: DecisionPolicy,
  batch: DecisionBatch,
  phase: ObservationKey["phase"],
  evidenceHash: string,
  variant: DecisionJob["variant"],
): Promise<DecisionJob | undefined> {
  const providers = decisionOrder(policy, catalog.decisionProviders(), batch);
  if (!providers.length) return;
  if (variant === "shadow" && !(await shadowRoom(tx, e.id))) return;
  const key = { workId: s.id, phase, evidenceHash };
  // Expire completed measurements on subsequent activity. A pending action
  // retains its reservation across restarts, even after a long owner delay.
  await tx.employeeDecisionObservation.deleteMany({
    where: {
      employeeId: e.id,
      variant,
      createdAt: { lt: new Date(Date.now() - 30 * 86400000) },
      work: { state: { in: ["done", "denied", "cancelled"] } },
    },
  });
  const reserved = await tx.employeeDecisionObservation.createMany({
    data: [{ ...key, employeeId: e.id, variant }],
    skipDuplicates: true,
  });
  if (!reserved.count) return;
  return { key, variant, preferred: policy.preferred, providers, batch };
}

export async function reserveAlternative(
  tx: Tx,
  job: DecisionJob,
  employeeId: string,
) {
  if (job.variant === "shadow" && !(await shadowRoom(tx, employeeId)))
    return false;
  return (
    (
      await tx.employeeDecisionObservation.updateMany({
        where: { ...job.key, employeeId, attempts: 1 },
        data: { attempts: { increment: 1 } },
      })
    ).count === 1
  );
}

type Attempt = {
  model: string;
  ms: number;
  status: string;
  transport?: EmployeeModelError["transport"];
  inputTokens?: number | null;
  outputTokens?: number | null;
};
type Classification = Awaited<ReturnType<EmployeeModel["classify"]>>;
type Result = {
  attempts: Attempt[];
  result?: Classification;
  error?: EmployeeModelError;
};
export async function classifyWithFallback(
  models: Pick<EmployeeModel, "classify">,
  job: DecisionJob,
  signal: AbortSignal,
  reserve: (provider: DecisionProvider, deadline: number) => Promise<boolean>,
): Promise<Result> {
  const attempts: Attempt[] = [];
  const deadline = Date.now() + (job.variant === "shadow" ? 2000 : 4000);
  let error: EmployeeModelError | undefined;
  for (const [index, provider] of job.providers.entries()) {
    signal.throwIfAborted();
    if (
      index &&
      (Date.now() >= deadline || !(await reserve(provider, deadline)))
    )
      break;
    signal.throwIfAborted();
    const start = Date.now();
    if (start >= deadline) break;
    const model = decisionModelKey(provider);
    const timeout = Math.min(
      deadline - start,
      job.variant === "shadow" && !index && job.providers.length > 1
        ? 1200
        : 2000,
    );
    try {
      const result = await models.classify(
        provider,
        job.batch,
        signal,
        timeout,
      );
      signal.throwIfAborted();
      attempts.push({
        model,
        ms: Date.now() - start,
        status: "ok",
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      });
      return { result, attempts };
    } catch (err) {
      signal.throwIfAborted();
      if (!(err instanceof EmployeeModelError)) throw err;
      error = err;
      attempts.push({
        model,
        ms: Date.now() - start,
        status: err.code,
        ...(err.transport ? { transport: err.transport } : {}),
      });
      // A refusal or cancellation is final. Missing endpoints, size limits
      // and unsupported media errors may differ on a compatible provider.
      if (
        err.transport === "cancelled" ||
        err.code === "MODEL_REFUSED" ||
        (err.code === "MODEL_REQUEST_REJECTED" &&
          !err.retryable &&
          !["http_404", "http_413", "http_415", "http_422"].includes(
            err.transport ?? "",
          ))
      )
        break;
    }
  }
  return { attempts, error };
}

export function decisionMetrics(
  job: DecisionJob,
  result: Result,
  label: string,
): Prisma.InputJsonObject {
  return {
    rubric: 1,
    preferred: job.preferred,
    skipped:
      job.preferred !== job.providers[0]
        ? supportsDecisionInput(job.preferred, job.batch.parts)
          ? "unavailable"
          : "unsupported"
        : null,
    attempts: result.attempts,
    label,
    choices: (result.result?.answers ?? []).flatMap((a) =>
      a.type === "choice"
        ? [
            {
              name: a.name,
              choice: a.choice,
              confidenceBand: Math.floor(a.confidence * 10),
            },
          ]
        : [],
    ),
  };
}
