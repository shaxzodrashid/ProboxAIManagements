import { Prisma, SessionEvent } from "@prisma/client";
import { toolDisclosure } from "./tool-disclosure";
import { archiveHash, historyJson } from "./session-history";
import {
  imageEditorFailureStage,
  isImageEditorFailure,
} from "./image-editor-readiness";
import {
  checkpointUnavailable,
  imageWorkerFailures,
  verificationStages,
} from "./session-failures";
import { storedRunnerFailure } from "./runner-failure";
import { MAX_SESSION_MINUTES } from "./session-run-limits";
import { RunnerEvent } from "./proboxai-runner.service";
import { commandDisclosure } from "./command-disclosure";

export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const toolTypes = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "collab_tool_call",
  "web_search",
]);
const itemEvents = new Set(["item.started", "item.updated", "item.completed"]);
const statuses = new Set(["in_progress", "completed", "failed", "declined"]);
function boundedText(value: string) {
  let redacted = value;
  for (const [key, secret] of Object.entries(process.env)) {
    if (
      /TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY/.test(key) &&
      secret &&
      secret.length >= 8
    )
      redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  return { text: redacted.slice(0, 16384), truncated: redacted.length > 16384 };
}
function itemId(id: unknown) {
  return typeof id === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
    boundedText(id).text === id
    ? id
    : null;
}
function toolItem(type: string, item: Record<string, unknown>) {
  const status = String(item.status);
  return {
    id: itemId(item.id),
    type: String(item.type),
    status: statuses.has(status)
      ? status
      : type === "item.completed"
        ? "completed"
        : "in_progress",
  };
}
/** Content projection, not an exhaustive secret detector. Raw tool details and reasoning are excluded. */
export function metadataRunnerEvent(event: RunnerEvent) {
  const item = record(event.payload.item);
  if (itemEvents.has(event.type)) {
    // codex exec 0.162.1 emits assistant text only as completed, full items.
    // Do not treat a future/alternate provider's partial event as a known snapshot.
    if (
      event.type === "item.completed" &&
      item.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      const projected = boundedText(item.text);
      return {
        type: event.type,
        payload: {
          projectionVersion: 2,
          item: {
            id: itemId(item.id),
            type: "agent_message",
            text: projected.text,
          },
          truncated: projected.truncated,
        },
      };
    }
    if (toolTypes.has(String(item.type)))
      return {
        type: event.type,
        payload: {
          projectionVersion: item.type === "command_execution" ? 3 : 1,
          item: toolItem(event.type, item),
          omitted: true,
          omissionReason: "TOOL_DETAILS_EXCLUDED",
          ...(item.type === "command_execution"
            ? { commandDetails: commandDisclosure(event.type, item) }
            : {}),
        },
      };
  }
  if (
    [
      "turn.started",
      "turn.completed",
      "turn.failed",
      "runner.error",
      "error",
      "thread.started",
    ].includes(event.type)
  )
    return {
      type: event.type,
      payload: {
        projectionVersion: 1,
        authoritative: false,
        omitted: true,
        omissionReason: "RUNNER_DETAILS_EXCLUDED",
      },
    };
  return {
    type: "runner.omitted",
    payload: {
      projectionVersion: 1,
      omitted: true,
      omissionReason: "UNSUPPORTED_EVENT",
    },
  };
}
export const appServerEventTypes = new Set([
  "input.steered",
  "interaction.requested",
  "interaction.resolved",
  "question.async",
  "plan.updated",
  "plan.proposed",
  "goal.updated",
  "agent.goal.updated",
  "usage.updated",
  "agent.started",
  "agent.activity",
  "agent.turn.started",
  "agent.turn.completed",
  "agent.message.started",
  "agent.message.updated",
  "agent.message.completed",
  "turn.interrupted",
]);

/** Both the archive and the public event keep only explicitly disclosed errors. */
export function runnerErrorPayload(payload: Record<string, unknown>) {
  const code = payload.code;
  if (
    code === "SESSION_RUN_TIME_LIMIT" ||
    code === "SESSION_RUN_IDLE_TIMEOUT"
  ) {
    const minutes = payload.limitMinutes;
    return typeof minutes === "number" &&
      Number.isInteger(minutes) &&
      minutes >= 1 &&
      minutes <= MAX_SESSION_MINUTES
      ? { code, limitMinutes: minutes }
      : { code };
  }
  if (isImageEditorFailure(code)) {
    const stage = imageEditorFailureStage(code, payload.stage);
    return stage ? { code, stage } : { code };
  }
  if (code === checkpointUnavailable || code === "SESSION_OUTPUT_MISSING") {
    const stage = payload.stage;
    return typeof stage === "string" && verificationStages.has(stage)
      ? { code, stage }
      : { code };
  }
  if (
    code === "INPUT_PERMISSION_DENIED" ||
    (typeof code === "string" && imageWorkerFailures.has(code)) ||
    code === "MEDIA_WORKER_PROCESS_LIMIT" ||
    code === "MEDIA_WORKER_START_FAILED" ||
    code === "MANAGED_RUNNER_UNAVAILABLE" ||
    code === "CODEX_ASTRA_RUNTIME_UNAVAILABLE" ||
    code === "CODEX_GEMINI_MEDIA_UNAVAILABLE" ||
    code === "CODEX_PROJECT_LOGIN_REQUIRED"
  )
    return { code };
  const failure = storedRunnerFailure(payload.failure);
  return failure ? { failure } : undefined;
}

/** Current user-authorized disclosure. Legacy metadata is still read under its original schema. */
export function safeRunnerEvent(event: RunnerEvent) {
  const item = record(event.payload.item);
  if (event.type === "runner.error") {
    const detail = runnerErrorPayload(event.payload);
    if (detail)
      return {
        type: event.type,
        payload: { projectionVersion: 1, ...detail },
      };
  }
  if (
    appServerEventTypes.has(event.type) ||
    (event.type === "turn.started" &&
      typeof event.payload.codexTurnId === "string") ||
    (["turn.completed", "turn.failed"].includes(event.type) &&
      Array.isArray(event.payload.byAgent))
  )
    return {
      type: event.type,
      payload: historyJson({ ...event.payload, projectionVersion: 1 }),
    };
  const agent =
    typeof item.agentId === "string"
      ? {
          agentId: item.agentId,
          parentAgentId:
            typeof item.parentAgentId === "string" ? item.parentAgentId : null,
        }
      : {};

  if (
    itemEvents.has(event.type) &&
    (toolTypes.has(String(item.type)) || item.type === "image_view")
  ) {
    return {
      type: event.type,
      payload: {
        projectionVersion: 4,
        item: toolItem(event.type, item),
        toolDetails: toolDisclosure(item),
        ...agent,
      },
    };
  }
  if (
    item.type === "agent_message" &&
    typeof item.text === "string" &&
    event.payload.snapshot === true &&
    itemEvents.has(event.type)
  ) {
    const completed = metadataRunnerEvent({ ...event, type: "item.completed" });
    return {
      type: event.type,
      payload: {
        ...record(completed.payload),
        projectionVersion: 4,
        snapshot: true,
      },
    };
  }
  return metadataRunnerEvent(event);
}
// V4 already contains the bounded display data. Only old, verifiable tool
// frames can be upgraded by eventResponse. Keep unrelated archives in Postgres.
export async function loadLegacyTools(
  tx: Prisma.TransactionClient,
  sessionId: string,
  events: SessionEvent[],
) {
  const candidates = events.filter(
    (e) =>
      // archiveRunnerEvent never reports "runner.omitted". Its retained
      // source (e.g. workspace.diff) cannot pass the exact type check below.
      e.type !== "runner.omitted" &&
      e.projectionVersion !== 4 &&
      e.archivePolicyVersion === 1 &&
      e.archiveHash,
  );
  if (!candidates.length) return;
  const rows = await tx.$queryRaw<
    Pick<SessionEvent, "id" | "archivePayload">[]
  >`
    SELECT id, "archivePayload" FROM "SessionEvent"
    WHERE "sessionId" = ${sessionId} AND id IN (${Prisma.join(candidates.map((e) => e.id))})
      AND ("archivePayload" #>> '{data,item,type}' IN (${Prisma.join([...toolTypes])})
           OR jsonb_typeof("archivePayload" #> '{data,item,type}') = 'array')`;
  const archives = new Map(rows.map((row) => [row.id, row.archivePayload]));
  for (const event of candidates)
    event.archivePayload = archives.get(event.id) ?? null;
}

export function eventResponse(
  e: Omit<
    SessionEvent,
    "archivePayload" | "archiveHash" | "archivePolicyVersion"
  > &
    Partial<
      Pick<
        SessionEvent,
        "archivePayload" | "archiveHash" | "archivePolicyVersion"
      >
    >,
) {
  const stored = record(e.archivePayload),
    archivedItem = record(record(stored.data).item);
  // Old public rows omitted details, but verified retained archives can now supply
  // the same bounded projection. Never return or rewrite the archive itself.
  if (
    e.projectionVersion !== 4 &&
    e.archivePolicyVersion === 1 &&
    stored.policyVersion === 1 &&
    stored.source === "RUNNER_REPORTED" &&
    stored.type === e.type &&
    toolTypes.has(String(archivedItem.type)) &&
    JSON.stringify(stored).length <= 4 * 1024 * 1024 &&
    e.archiveHash === archiveHash(stored)
  ) {
    const current = safeRunnerEvent({
      type: e.type,
      payload: record(stored.data),
      rawLine: "",
    });
    return eventResponse({
      ...e,
      projectionVersion: 4,
      rawPayload: current.payload as Prisma.JsonObject,
      archivePayload: undefined,
    });
  }
  const legacy = ![1, 2, 3, 4].includes(e.projectionVersion);
  // Historical partial text has no verified update semantics. Preserve its
  // bounded display frame without upgrading it to a completed snapshot.
  const historicalItem = record(record(e.rawPayload).item);
  const historicalText =
    e.projectionVersion !== 2 &&
    itemEvents.has(e.type) &&
    historicalItem.type === "agent_message" &&
    typeof historicalItem.text === "string";
  const frame = { type: e.type, payload: record(e.rawPayload), rawLine: "" };
  const details = e.projectionVersion === 4 && record(e.rawPayload).toolDetails;
  const projected =
    legacy ||
    e.projectionVersion === 3 ||
    (!(details && itemEvents.has(e.type)) &&
      toolTypes.has(String(historicalItem.type)))
      ? metadataRunnerEvent(frame)
      : e.type === "runner.error"
        ? safeRunnerEvent(frame)
        : { type: e.type, payload: e.rawPayload };
  const item = record(record(projected.payload).item);
  let data = record(projected.payload);
  if (details) {
    const d = record(details);
    const previews = Array.isArray(d.images)
      ? d.images.map((v) => {
          const p = record(v),
            match =
              typeof p.src === "string"
                ? /^data:(image\/(?:png|jpeg|webp|gif));base64,(.*)$/.exec(
                    p.src,
                  )
                : null;
          return { mimeType: match?.[1], data: match?.[2], label: p.label };
        })
      : [];
    const safe = safeRunnerEvent({
      type: e.type,
      rawLine: "",
      payload: {
        item: {
          ...historicalItem,
          command: d.label,
          cwd: d.cwd,
          arguments: d.input,
          output: d.output,
          error: d.error,
          progress: d.progress,
          exit_code: d.exitCode,
          changes: d.changes,
          previews,
          previewUnavailable: d.previewUnavailable,
        },
      },
    });
    data = record(safe.payload);
    if (d.truncated === true) record(data.toolDetails).truncated = true;
  } else if (
    historicalItem.type === "command_execution" &&
    itemEvents.has(e.type)
  ) {
    // Rebuild the public envelope on every read. Historical raw commands never
    // acquire new disclosure rights; v3 can only retain its stored safe subset.
    const safe = metadataRunnerEvent({
      type: e.type,
      payload: {
        item: {
          id: historicalItem.id,
          type: historicalItem.type,
          status: historicalItem.status,
        },
      },
      rawLine: "",
    });
    data = record(safe.payload);
    if (e.projectionVersion === 3) {
      data.commandDetails = commandDisclosure(
        e.type,
        {
          ...record(data.item),
          status: historicalItem.status,
          commandDetails: record(e.rawPayload).commandDetails,
        },
        true,
      );
    } else {
      delete data.commandDetails;
      data.projectionVersion = 1;
    }
  }
  if (historicalText || item.type === "agent_message") {
    const safe = metadataRunnerEvent({
      type: "item.completed",
      payload: { item: historicalText ? historicalItem : item },
      rawLine: "",
    }).payload;
    const safeItem = record(record(safe).item);
    const truncated =
      record(safe).truncated === true ||
      record(e.rawPayload).truncated === true;
    const streaming =
      e.projectionVersion === 4 && record(e.rawPayload).snapshot === true;
    const verified =
      (e.projectionVersion === 2 && e.type === "item.completed") || streaming;
    data = {
      ...record(safe),
      ...(typeof data.agentId === "string"
        ? { agentId: data.agentId, parentAgentId: data.parentAgentId }
        : {}),
      truncated,
      projectionVersion: verified ? 2 : 1,
      textUpdate: {
        version: 1,
        mode: verified ? "SNAPSHOT" : "UNVERIFIED_FRAME",
        identity: {
          sessionId: e.sessionId,
          turnId: e.turnId,
          itemId: safeItem.id,
          // No valid item/turn identity: never merge unrelated null IDs.
          eventId: safeItem.id && e.turnId ? null : e.id,
        },
        revision: e.sequence,
        phase:
          streaming && e.type !== "item.completed"
            ? "IN_PROGRESS"
            : verified
              ? "ITEM_COMPLETED"
              : "PROVISIONAL",
        continuation: truncated
          ? "TRUNCATED"
          : streaming && e.type !== "item.completed"
            ? "IN_PROGRESS"
            : verified
              ? "ITEM_COMPLETE"
              : "UNKNOWN",
        runCompletion: "USE_SERVER_STATE",
      },
    };
  }
  return {
    id: e.id,
    sessionId: e.sessionId,
    turnId: e.turnId,
    sequence: e.sequence,
    type: historicalText ? e.type : projected.type,
    createdAt: e.createdAt,
    source:
      e.projectionVersion === 1 &&
      [
        "session.state",
        "session.interruption",
        "session.model-selection",
      ].includes(e.type)
        ? "SERVER"
        : "RUNNER",
    legacyProjection: legacy,
    data,
  };
}
