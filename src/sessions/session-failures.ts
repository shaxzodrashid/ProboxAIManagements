// Fixed public diagnostics only. These codes are for display. They never
// authorize a retry, which requires a typed error at the process boundary.
export const imageWorkerFailures: ReadonlySet<string> = new Set([
  "IMAGE_EDITOR_TOOLS_UNAVAILABLE",
  "IMAGE_EDITOR_ACCESS_CHANGED",
  "IMAGE_EDITOR_UNAVAILABLE",
  "IMAGE_EDITOR_CLOSED",
  "IMAGE_EDITOR_RPC_FAILED",
  "IMAGE_EDITOR_REGISTRATION_FAILED",
  "IMAGE_EDITOR_VALIDATION_FAILED",
  "IMAGE_EDITOR_REVISION_MISSING",
  "IMAGE_EDITOR_PREVIEW_MISSING",
  "IMAGE_EDITOR_PREVIEW_CHANGED",
  "IMAGE_MODEL_REJECTED",
  "IMAGE_MODEL_DID_NOT_CALL_TOOL",
  "IMAGE_MODEL_INVALID_CALL",
]);

export const checkpointUnavailable =
  "CHECKPOINT_UNAVAILABLE_RESTART_FROM_PINNED_INPUTS";
export const verificationStages: ReadonlySet<string> = new Set([
  "access_denied",
  "file_missing",
  "unsafe_entry",
  "unsupported_entry",
  "workspace_limit",
  "workspace_changed",
  "media_validation",
  "read_failed",
]);

export const sessionRecoveryReasons = [
  "OWNER_LOST",
  "AUTHORIZATION_LOST",
  "DIRECTORY_INVALID",
  "INPUT_UNAVAILABLE",
  "SESSION_OUTPUT_MISSING",
  "INPUT_PERMISSION_DENIED",
  "IMAGE_EDITOR_STARTUP_FAILED",
  "IMAGE_EDITOR_STARTUP_TIMED_OUT",
  "MEDIA_WORKER_PROCESS_LIMIT",
  "MEDIA_WORKER_START_FAILED",
  "MANAGED_RUNNER_UNAVAILABLE",
  "MANAGED_DESTINATION_UNAVAILABLE",
  "WORKSPACE_UNAVAILABLE_RESTART_FROM_PINNED_INPUTS",
  checkpointUnavailable,
  ...imageWorkerFailures,
];
