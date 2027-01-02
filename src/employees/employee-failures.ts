import { sessionRecoveryReasons } from "../sessions/session-failures";

export const sessionFailures: ReadonlySet<string> = new Set([
  ...sessionRecoveryReasons,
  "CODEX_PROJECT_LOGIN_REQUIRED",
  "CODEX_ASTRA_RUNTIME_UNAVAILABLE",
  "CODEX_GEMINI_MEDIA_UNAVAILABLE",
  "SESSION_RUN_TIME_LIMIT",
  "SESSION_RUN_IDLE_TIMEOUT",
]);

// Only expose known status codes to model context. A work result may
// contain private evidence, a draft or a rejected proposal.
export const failureReasons: ReadonlySet<string> = new Set([
  "MODEL_UNCONFIGURED",
  "MODEL_REQUEST_REJECTED",
  "MODEL_AUTH_FAILED",
  "MODEL_REFUSED",
  "MODEL_UNAVAILABLE",
  "MODEL_RATE_LIMITED",
  "MODEL_RESPONSE_INVALID",
  "MODEL_PLAN_INVALID",
  "MODEL_NO_PROGRESS",
  "MODEL_CONTEXT_TOO_LONG",
  "GOAL_CHANGED",
  "RESOURCE_NOT_FOUND",
  "PREREQUISITE_MISSING",
  "DELIVERY_UNVERIFIED",
  "MODEL_JSON_INVALID",
  "MODEL_OUTPUT_TOO_LONG",
  "MODEL_OUTPUT_TRUNCATED",
  "CALL_BUDGET_EXHAUSTED",
  "CONTEXT_BUDGET_EXHAUSTED",
  "DAILY_BUDGET_EXHAUSTED",
  "EMPLOYEE_EXECUTOR_UNAVAILABLE",
  "SESSION_SELECTION_UNAVAILABLE",
  "SESSION_SELECTION_LOCKED",
  "SESSION_SELECTION_AMBIGUOUS",
  "AUTHORITY_CHANGED",
  "CAPABILITY_NOT_DELEGATED",
  "MANDATE_CHANGED",
  "SOURCE_CHANGED",
  "SOURCE_UNAVAILABLE",
  "DEPENDENCY_CHANGED",
  "DEPENDENCY_UNAVAILABLE",
  "SESSION_ASSIGNMENT_CHANGED",
  "SESSION_STOP_UNCONFIRMED",
  "SESSION_NEEDS_VERIFICATION",
  ...sessionFailures,
  "SESSION_FOLLOW_UP_UNAVAILABLE",
  "VERIFY_SESSION_CHECKPOINT",
  "PRIOR_EFFECT_REQUIRES_RECONCILIATION",
  "AUTO_DENIED",
  "OWNER_DECLINED",
  "DELIVERABLE_NOT_PLANNED",
  "REPEATED_PLAN",
  "INVALID_DOCUMENT",
  "PDF_UNAVAILABLE",
  "ATTACHMENT_STORAGE_FULL",
  "ATTACHMENT_INPUT_REJECTED",
  "SCHEDULE_EXPIRED",
  "SCHEDULE_REQUIRES_OWNER",
  "TASK_BOARD_UNAVAILABLE",
  "TASK_CHECK_UNAVAILABLE",
  "TASK_TARGET_CHANGED",
  "BROWSER_UNAVAILABLE",
  "BROWSER_PAGE_UNAVAILABLE",
  "PLUGIN_CHANGED",
  "PLUGIN_UNAVAILABLE",
  "PLUGIN_CALL_FAILED",
  "PLUGIN_NEEDS_VERIFICATION",
  "OWNER_BROWSER_LINK_REQUIRED",
  "OWNER_DESIGN_LINK_REQUIRED",
]);
export function failureCode(result: string | null) {
  return result && failureReasons.has(result) ? result : null;
}

// For owner-facing blocked answers the work result holds the original prose.
// Keep a separate, bounded classification for status, recovery and telemetry.
export const replyBlockReasons = [
  "RESOURCE_NOT_FOUND",
  "PREREQUISITE_MISSING",
  "DELIVERY_UNVERIFIED",
] as const;
export function replyBlockReason(target: unknown) {
  const reason = (target as { blockReason?: unknown } | null)?.blockReason;
  return replyBlockReasons.find((value) => reason === value);
}

export function stepFailure(step: {
  decision: string | null;
  target?: unknown;
  result: string | null;
}) {
  if (step.decision === "auto_denied") return "AUTO_DENIED";
  if (step.decision === "deny") return "OWNER_DECLINED";
  return replyBlockReason(step.target) ?? failureCode(step.result);
}

export function planningFacts(
  steps: { kind: string; state: string; artifactId: string | null }[],
) {
  return {
    searchesCompleted: steps.filter(
      (s) => s.kind === "search" && s.state === "done",
    ).length,
    questionsAnswered: steps.filter(
      (s) => s.kind === "question" && s.state === "done",
    ).length,
    sessionsCreated: steps.filter((s) => s.kind === "session" && s.artifactId)
      .length,
    sessionsPlanned: steps.filter((s) => s.kind === "session").length,
  };
}
