import { ProboxAiSession, ProboxAiTurn } from "@prisma/client";
import type { SessionFollowUp } from "../employees/employee-session-follow-up";
import { pluginProfileMismatch } from "../plugins/plugin-types";
import { historyRedactor } from "./session-history";
import { attachmentNames } from "./session-attachments";
import { availableSandboxModes, PERMISSION_MODES } from "./session-permissions";

export function sessionResponse(
  s: ProboxAiSession,
  viewerId: string,
  followUp?: SessionFollowUp,
) {
  return {
    id: s.id,
    workspaceId: s.workspaceId,
    taskId: s.taskId,
    projectId: s.selectedProjectId,
    pluginProfileMismatch: pluginProfileMismatch(
      s.pluginProfile,
      s.selectedProjectId,
      viewerId,
    ),
    creatorId: s.creatorId,
    ...(s.employeeWorkId
      ? {
          employee: {
            workId: s.employeeWorkId,
            name: s.employeeAuthorName,
            ...(followUp && s.creatorId === viewerId ? { followUp } : {}),
          },
        }
      : {}),
    status: s.status,
    recoveryReason: s.recoveryReason,
    stopConfirmation: s.stopConfirmation,
    interruptRequestedAt: s.interruptRequestedAt,
    interruptSignalAcceptedAt: s.interruptSignalAcceptedAt,
    runnerExitedAt: s.runnerExitedAt,
    cwd: s.cwd,
    sandbox: s.sandbox,
    permissionMode: s.permissionMode ?? null,
    availablePermissionModes: PERMISSION_MODES,
    availableSandboxModes: availableSandboxModes(),
    model: s.model,
    providerId: s.providerId,
    requestedModel: s.requestedModel,
    effectiveModel: s.effectiveModel,
    requestedReasoningEffort: s.requestedReasoningEffort,
    effectiveReasoningEffort: s.effectiveReasoningEffort,
    codexThreadId: s.codexThreadId,
    processId: s.processId,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    lastSequence: s.lastSequence,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
export function turnResponse(
  t: Omit<ProboxAiTurn, "usageProvenance">,
  redact = historyRedactor(),
) {
  const files = attachmentNames(t.attachmentPaths ?? []).map(redact);
  if (t.encryptedPrompt?.startsWith("v2.")) files.push("PSD layer annotation");
  return {
    id: t.id,
    sessionId: t.sessionId,
    requestId: t.requestId,
    codexTurnId: t.codexTurnId,
    prompt: redact(t.prompt),
    ...(files.length ? { attachmentNames: files } : {}),
    status: t.status,
    inputTokens: t.inputTokens,
    cachedTokens: t.cachedTokens,
    outputTokens: t.outputTokens,
    reasoningTokens: t.reasoningTokens,
    startedAt: t.startedAt,
    executionStartedAt: t.executionStartedAt,
    endedAt: t.endedAt,
  };
}
export function acceptanceResponse(t: ProboxAiTurn) {
  return {
    accepted: true,
    requestId: t.requestId!,
    sessionId: t.sessionId,
    turnId: t.id,
    status: t.status,
    acceptedAt: t.startedAt,
    executionStartedAt: t.executionStartedAt,
    endedAt: t.endedAt,
  };
}
