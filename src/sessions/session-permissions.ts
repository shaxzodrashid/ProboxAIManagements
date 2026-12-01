import { BadRequestException, ConflictException } from "@nestjs/common";

export const PERMISSION_MODES = [
  "ask-for-approval",
  "approve-for-me",
  "full-access",
] as const;
export type SessionPermissionMode = (typeof PERMISSION_MODES)[number];
export type SessionSandbox =
  "read-only" | "workspace-write" | "danger-full-access";

export function availablePermissionModes(): readonly SessionPermissionMode[] {
  return process.env.PROBOXAI_ISOLATED_RUNNER === "true"
    ? PERMISSION_MODES
    : ["ask-for-approval"];
}

export function permissionSandbox(
  mode: SessionPermissionMode | undefined,
  sandbox?: SessionSandbox,
): SessionSandbox {
  if (!mode) {
    if (!sandbox)
      throw new BadRequestException("Provide sandbox or permissionMode");
    if (
      sandbox === "danger-full-access" &&
      !availablePermissionModes().includes("full-access")
    )
      throw new ConflictException(
        "Full access requires an independently isolated runner",
      );
    return sandbox;
  }
  const required =
    mode === "full-access" ? "danger-full-access" : "workspace-write";
  if (sandbox && sandbox !== required)
    throw new BadRequestException("sandbox conflicts with permissionMode");
  if (!availablePermissionModes().includes(mode))
    throw new ConflictException(
      "This permission mode requires an independently isolated runner",
    );
  return required;
}

export function storedPermissionMode(
  value: string | null | undefined,
): SessionPermissionMode | undefined {
  if (value == null) return undefined;
  for (const mode of PERMISSION_MODES) if (mode === value) return mode;
  throw new Error("Unknown stored session permission mode");
}
