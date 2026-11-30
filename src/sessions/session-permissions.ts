import { BadRequestException, ConflictException } from "@nestjs/common";

export const PERMISSION_MODES = [
  "ask-for-approval",
  "approve-for-me",
  "full-access",
] as const;
export type SessionPermissionMode = (typeof PERMISSION_MODES)[number];
export type SessionSandbox =
  "read-only" | "workspace-write" | "danger-full-access";

export function permissionSandbox(
  mode: SessionPermissionMode | undefined,
  sandbox?: SessionSandbox,
): SessionSandbox {
  if (!mode) {
    if (!sandbox)
      throw new BadRequestException("Provide sandbox or permissionMode");
    return sandbox;
  }
  const required =
    mode === "full-access" ? "danger-full-access" : "workspace-write";
  if (sandbox && sandbox !== required)
    throw new BadRequestException("sandbox conflicts with permissionMode");
  if (
    mode !== "ask-for-approval" &&
    process.env.PROBOXAI_ISOLATED_RUNNER !== "true"
  )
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
