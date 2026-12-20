import seed = require("./model-catalog.seed.json");

// A workspace file reference does not imply a native model input.
export const INPUT_MODALITIES = ["text", "image", "audio", "video"] as const;
export type InputModality = (typeof INPUT_MODALITIES)[number];
export class GeminiRuntimeError extends Error {
  constructor() {
    super(
      "The configured Gemini runner does not advertise the requested media inputs",
    );
  }
}
export const LEGACY_INPUTS: readonly InputModality[] = ["text", "image"];
const geminiModels = new Set(
  seed
    .filter(
      (row) =>
        row.providerId === "deepmind" && row.inputModalities?.includes("video"),
    )
    .map((row) => row.id),
);

export function usesAstraCli(provider: string, model?: string | null) {
  return provider === "openai" && model === "gpt-6.3-astra";
}

export function supportedInputs(
  provider: string,
  model?: string | null,
): readonly InputModality[] {
  if (usesAstraCli(provider, model)) return ["text", "image", "audio"];
  if (provider === "deepmind" && model && geminiModels.has(model))
    return INPUT_MODALITIES;
  return LEGACY_INPUTS;
}

export function modelInputs(
  provider: string,
  model: string | null | undefined,
  configured: unknown,
): readonly InputModality[] {
  // Catalogs and session snapshots from before the migration used image inputs.
  if (configured === undefined) return LEGACY_INPUTS;
  const supported = supportedInputs(provider, model);
  // Allow operators to prepare a Claude policy. The Messages API has no
  // audio/video blocks yet. Never publish these as active until supported.
  const canStage = provider === "anthropic" && model?.startsWith("claude-");
  if (
    !Array.isArray(configured) ||
    !configured.includes("text") ||
    new Set(configured).size !== configured.length ||
    !configured.every((kind) =>
      (canStage ? INPUT_MODALITIES : supported).includes(kind),
    )
  )
    throw new Error("Unsupported model input modalities");
  return configured.filter((kind) => supported.includes(kind));
}
