import type { ProjectEmployee } from "@prisma/client";
import { PROVIDER_NAMES } from "../sessions/model-catalog.service";
import type { Tx } from "./employee-access";

export const nativeModelPattern =
  /^(openai|anthropic|deepmind):[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const credentials = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepmind: "GEMINI_API_KEY",
} as const;
export type EmployeeProvider = keyof typeof credentials | "gateway";
export const decisionProviders = ["openai", "deepmind"] as const;
export type DecisionProvider = (typeof decisionProviders)[number];
export const decisionModels = {
  openai: "gpt-6-luna",
  deepmind: "gemini-decision-2",
} as const;
export function defaultDecisionProvider() {
  const preferred = process.env.PROBOXAI_EMPLOYEE_DECISIONS_PROVIDER?.trim();
  if (!preferred && process.env.PROBOXAI_EMPLOYEE_OPENAI_DECISIONS === "on")
    return "legacy" as const;
  return decisionProviders.find((p) => p === preferred) ?? "off";
}

export type ModelRoute = {
  providerId: EmployeeProvider;
  model: string;
  key: string;
  displayName: string;
  maxTokens: number;
};
export type ModelSettings = Pick<
  ProjectEmployee,
  "plannerModel" | "workerModel"
>;

export function providerKey(provider: EmployeeProvider) {
  return process.env[
    provider === "gateway"
      ? "PROBOXAI_EMPLOYEE_MODEL_KEY"
      : credentials[provider]
  ]?.trim();
}

export function gatewayUrl() {
  try {
    const u = new URL(process.env.PROBOXAI_EMPLOYEE_MODEL_URL || "");
    if (u.username || u.password || u.search || u.hash) return null;
    if (
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname))
    )
      return u;
  } catch {
    // A broken installation route must not redirect project data to a native provider.
  }
  return null;
}

function gatewayRoute(model: string | undefined): ModelRoute | null {
  if (!model?.trim() || !gatewayUrl()) return null;
  return {
    providerId: "gateway",
    model,
    key: model,
    displayName: model,
    maxTokens: 16384,
  };
}

export class EmployeeModelCatalog {
  private constructor(
    readonly models: ModelRoute[],
    private readonly defaultPlanner: ModelRoute | null,
    private readonly defaultWorker: ModelRoute | null,
    private readonly geminiDecisions = false,
  ) {}

  static async load(db: Pick<Tx, "managedModel">) {
    const planner = process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL?.trim();
    const worker = process.env.PROBOXAI_EMPLOYEE_WORKER_MODEL?.trim();
    const provider = process.env.PROBOXAI_EMPLOYEE_PROVIDER?.trim();
    if (
      process.env.PROBOXAI_EMPLOYEE_MODEL_URL ||
      process.env.PROBOXAI_EMPLOYEE_MODEL_KEY
    ) {
      return new EmployeeModelCatalog(
        [],
        gatewayRoute(planner),
        gatewayRoute(worker || planner),
      );
    }
    // Read the shared catalog in the same transaction as admission or reservation.
    const eligible = (["deepmind", "openai", "anthropic"] as const).filter(
      (p) => providerKey(p),
    );
    const now = new Date();
    const rows = eligible.length
      ? await db.managedModel.findMany({
          where: {
            providerId: { in: eligible },
            OR: [
              {
                isActive: true,
                isAvailable: true,
                OR: [{ sunsetAt: null }, { sunsetAt: { gt: now } }],
              },
              // An explicit retirement of the scorer overrides the provider default.
              { providerId: "deepmind", id: decisionModels.deepmind },
            ],
          },
          select: {
            providerId: true,
            id: true,
            displayName: true,
            maxOutputTokens: true,
            isActive: true,
            isAvailable: true,
            sunsetAt: true,
          },
          orderBy: [{ providerId: "asc" }, { priority: "asc" }, { id: "asc" }],
        })
      : [];
    const models: ModelRoute[] = rows.flatMap((row) => {
      // Scorers without generation support must never become planners.
      if (
        row.providerId === "deepmind" &&
        row.id.startsWith("gemini-decision-")
      )
        return [];
      const key = row.providerId + ":" + row.id;
      if (!nativeModelPattern.test(key) || row.maxOutputTokens < 1) return [];
      return [
        {
          providerId: row.providerId as EmployeeProvider,
          model: row.id,
          key,
          displayName: row.displayName,
          maxTokens: row.maxOutputTokens,
        },
      ];
    });
    const preferred =
      provider || eligible.find((p) => models.some((m) => m.providerId === p));
    const first =
      models.find(
        (m) => m.providerId === preferred && (!planner || m.model === planner),
      ) ?? null;
    const second = worker
      ? (models.find((m) => m.providerId === preferred && m.model === worker) ??
        null)
      : first;
    const scorer = rows.find(
      (row) =>
        row.providerId === "deepmind" && row.id === decisionModels.deepmind,
    );
    const geminiDecisions = scorer
      ? scorer.isActive &&
        scorer.isAvailable &&
        (!scorer.sunsetAt || scorer.sunsetAt > now)
      : models.some((m) => m.providerId === "deepmind");
    return new EmployeeModelCatalog(models, first, second, geminiDecisions);
  }

  resolve(settings?: ModelSettings | null) {
    const find = (key: string) =>
      this.models.find((m) => m.key === key) ?? null;
    const planner = settings?.plannerModel
      ? find(settings.plannerModel)
      : this.defaultPlanner;
    const worker = settings?.workerModel
      ? find(settings.workerModel)
      : settings?.plannerModel
        ? planner
        : this.defaultWorker;
    return { planner, worker };
  }

  // Persist native defaults once. Removing a key or disabling a model must never
  // silently transfer previously delegated work to another provider.
  defaults(): ModelSettings {
    const { planner, worker } = this.resolve();
    if (!planner || !worker || planner.providerId === "gateway")
      return { plannerModel: null, workerModel: null };
    return {
      plannerModel: planner.key,
      workerModel: worker.key === planner.key ? null : worker.key,
    };
  }

  decisionProviders() {
    // Gateway installations have no native routes. Gemini Decision is a
    // scoring-only API, enabled alongside the native Gemini provider.
    return decisionProviders.filter(
      (provider) =>
        providerKey(provider) &&
        (provider === "deepmind"
          ? this.geminiDecisions
          : this.models.some(
              (m) =>
                m.providerId === provider && m.model === decisionModels.openai,
            )),
    );
  }

  runtime(settings: ModelSettings | null) {
    const { planner, worker } = this.resolve(settings);
    return {
      planner: Boolean(planner && worker),
      decisionProviders: this.decisionProviders(),
      defaultDecisionProvider:
        planner?.providerId === "gateway" ? "off" : defaultDecisionProvider(),
      ...(settings?.plannerModel
        ? {
            plannerModel: settings.plannerModel,
            workerModel: settings.workerModel,
          }
        : this.defaults()),
      models: this.models.map(({ key, displayName, providerId }) => ({
        key,
        displayName,
        providerId,
        providerName: PROVIDER_NAMES[providerId]!,
      })),
    };
  }
}
