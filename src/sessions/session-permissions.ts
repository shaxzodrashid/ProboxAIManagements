import { BadRequestException, ConflictException } from "@nestjs/common";

export const PERMISSION_MODES = [
  "ask-for-approval",
  "approve-for-me",
  "full-access",
] as const;
export type SessionPermissionMode = (typeof PERMISSION_MODES)[number];
const BOUNDED_SANDBOXES = ["read-only", "workspace-write"] as const;
export const SANDBOX_MODES = [
  ...BOUNDED_SANDBOXES,
  "danger-full-access",
] as const;
export type SessionSandbox = (typeof SANDBOX_MODES)[number];

export function hasIndependentRunnerIsolation(): boolean {
  return process.env.PROBOXAI_ISOLATED_RUNNER === "true";
}

export function availableSandboxModes(): readonly SessionSandbox[] {
  return hasIndependentRunnerIsolation() ? SANDBOX_MODES : BOUNDED_SANDBOXES;
}

export function resolveSessionSandbox(
  sandbox: SessionSandbox | undefined,
  legacyCreationMode?: SessionPermissionMode,
): SessionSandbox {
  if (sandbox === undefined && legacyCreationMode === undefined)
    throw new BadRequestException("Provide sandbox or permissionMode");
  // Only creation requests without a sandbox use the legacy preset defaults.
  const selected =
    sandbox ??
    (legacyCreationMode === "full-access"
      ? "danger-full-access"
      : "workspace-write");
  if (!availableSandboxModes().includes(selected))
    throw new ConflictException(
      "An unrestricted sandbox requires an independently isolated runner",
    );
  return selected;
}

export function storedPermissionMode(
  value: string | null | undefined,
): SessionPermissionMode | undefined {
  if (value == null) return undefined;
  for (const mode of PERMISSION_MODES) if (mode === value) return mode;
  throw new Error("Unknown stored session permission mode");
}
