import {
  PERMISSION_MODES,
  SANDBOX_MODES,
} from "../sessions/session-permissions";
import { priorities } from "./employee-priorities";
import { memoryCategories } from "./employee.dto";
import { taskFilters } from "./employee-task-check";
import { decisionProviders } from "./employee-model-catalog";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
const string: SchemaObject = { type: "string" },
  integer: SchemaObject = { type: "integer" },
  bool: SchemaObject = { type: "boolean" },
  id: SchemaObject = { type: "string", format: "uuid" },
  date: SchemaObject = { type: "string", format: "date-time" };
const nullable = (s: SchemaObject): SchemaObject => ({ ...s, nullable: true });
const array = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const object = (
  properties: Record<string, SchemaObject>,
  required = Object.keys(properties),
): SchemaObject => ({ type: "object", properties, required });
const source = object(
  {
    id,
    type: string,
    title: string,
    excerpt: string,
    at: date,
    href: string,
    version: string,
    topicId: id,
    location: string,
    match: { type: "string", enum: ["exact", "semantic", "lexical"] },
    start: integer,
  },
  ["id", "type", "title", "excerpt", "at", "href", "version"],
);
const messageFields = {
  runId: nullable(id),
  id,
  topicId: id,
  sequence: integer,
  role: string,
  kind: string,
  authorName: string,
  text: string,
  replyToId: nullable(id),
  createdAt: date,
  sources: array(source),
  attachments: array(
    object({
      id,
      messageId: id,
      name: string,
      mime: string,
      size: integer,
      sha256: string,
      libraryRevisionId: nullable(id),
      truncated: bool,
      href: string,
    }),
  ),
};
const ownerReaction: SchemaObject = {
  type: "string",
  minLength: 1,
  maxLength: 32,
  description:
    "The owner's private emoji on this agent message. Feedback cannot answer a question, grant approval or start work.",
};
const reactionRevision: SchemaObject = {
  type: "integer",
  minimum: 0,
  description:
    "Present on readable agent messages that accept owner reactions. Starts at zero and advances on each change or removal.",
};
export const reactionResponse = object({
  messageId: id,
  ownerReaction: nullable(ownerReaction),
  reactionRevision,
});
const message = object(
  {
    ...messageFields,
    telegramStatus: {
      type: "string",
      enum: ["queued", "sent", "partial", "failed", "unknown"],
      description:
        "Delivery to the linked Telegram account, separately from availability in the private inbox. Sent means accepted by Telegram, not read.",
    },
    ownerReaction,
    reactionRevision,
    reaction: {
      type: "string",
      maxLength: 32,
      description:
        "One Unicode emoji chosen by the project agent to acknowledge this owner message. A reaction neither approves work nor confirms completion.",
    },
    workId: {
      ...nullable(id),
      description:
        "Exact readable work step for this result, question or explicit answer. Absent or null for unlinked and redacted messages.",
    },
  },
  Object.keys(messageFields),
);
export const settingsResponse = object({
  id,
  projectId: id,
  name: string,
  avatar: string,
  mandate: string,
  plannerModel: nullable(string),
  workerModel: nullable(string),
  priorities: {
    ...array({ type: "string", enum: [...priorities] }),
    minItems: 2,
    maxItems: 2,
    uniqueItems: true,
  },
  decisionProvider: nullable({
    type: "string",
    enum: ["off", ...decisionProviders],
  }),
  decisionFallback: bool,
  decisionReview: bool,
  capabilities: array(string),
  maxCalls: {
    ...integer,
    deprecated: true,
    description:
      "Retained for older clients. This value does not set a run quota.",
  },
  dailyCalls: {
    ...integer,
    deprecated: true,
    description:
      "Retained for older clients. This value does not set a daily quota.",
  },
  autonomous: bool,
  autoReview: bool,
  paused: bool,
  revision: integer,
});
const question = object({
  id: string,
  question: string,
  options: array(object({ label: string, description: string })),
});
const interaction = object({
  id,
  kind: string,
  state: string,
  questions: array(question),
  summary: nullable(string),
  version: integer,
  expiresAt: date,
  disposition: nullable(string),
});
const target = object(
  {
    taskId: string,
    jobId: string,
    providerId: string,
    model: string,
    reasoningEffort: string,
    permissionMode: { type: "string", enum: [...PERMISSION_MODES] },
    sandbox: { type: "string", enum: [...SANDBOX_MODES] },
    inputRevisionIds: array(id),
    attachmentIds: array(id),
    plugin: { type: "string", enum: ["image-editor", "video"] },
  },
  ["taskId", "inputRevisionIds"],
);
const watch: SchemaObject = { type: "string", enum: [...taskFilters] };
const workFields = {
  id,
  key: string,
  kind: string,
  title: string,
  state: string,
  fence: integer,
  dependencies: array(string),
  createdAt: date,
  updatedAt: date,
  inputTokens: nullable(integer),
  outputTokens: nullable(integer),
  model: nullable(string),
  result: nullable(string),
  question: nullable(question),
  schedule: nullable(
    object({
      rule: object(
        {
          brief: string,
          watch,
          language: { type: "string", enum: ["en", "uz", "ru"] },
          timezone: string,
          nextAt: date,
          weekdays: array(integer),
          localTime: string,
          intervalMinutes: integer,
          remaining: integer,
          until: date,
        },
        ["brief", "timezone"],
      ),
      first: date,
    }),
  ),
  attempts: integer,
  retryAt: nullable(date),
  target: nullable(target),
  destination: nullable(string),
  designUrl: nullable(string),
  browserUrl: nullable(string),
  interactions: array(interaction),
  href: nullable(string),
  digest: nullable(string),
  sources: array(source),
  decision: nullable(string),
  reviewedAt: nullable(date),
  reviews: array(
    object({
      id,
      phase: string,
      revision: integer,
      outcome: string,
      risk: string,
      reason: string,
      model: nullable(string),
      createdAt: date,
    }),
  ),
};
const work = object(
  {
    ...workFields,
    wakeAt: date,
    recoveryMessageId: {
      ...id,
      description:
        "Verified replacement attachment for a superseded blocked reply in this conversation.",
    },
    imageReviewId: {
      ...id,
      description:
        "Identifies pending Image Editor assignments that can be approved together with imageBatch. Include each selected work ID and its current fence.",
    },
  },
  Object.keys(workFields),
);
const origin: SchemaObject = {
  type: "string",
  enum: ["owner", "revision", "conversation", "schedule"],
};
export const runIndexResponse = object({
  items: array(
    object({
      id,
      messageId: id,
      brief: string,
      createdAt: date,
      origin,
      revision: integer,
    }),
  ),
  nextBefore: nullable(id),
});
const run = object({
  id,
  lane: string,
  brief: string,
  origin,
  scheduleId: nullable(id),
  scheduledFor: nullable(date),
  timezone: string,
  policyRevision: integer,
  createdAt: date,
  activityTruncated: bool,
  activity: array(
    object({
      id: string,
      workId: nullable(id),
      event: string,
      at: date,
      reason: nullable(string),
      retryAt: nullable(date),
      attempt: nullable(integer),
      model: nullable(string),
    }),
  ),
  updatedAt: date,
  refreshAt: nullable(integer),
  topicId: id,
  messageId: id,
  initiativeId: id,
  revision: integer,
  status: string,
  calls: {
    ...integer,
    description:
      "Call reservations, including retries. Routed runs carry the count across revisions. Model-led runs count each revision separately.",
  },
  limit: {
    ...integer,
    description:
      "Zero for uncapped work. Historical runs may show their old limit.",
  },
  work: array(work),
});
const schedule = object({
  id,
  brief: string,
  nextAt: date,
  intervalMinutes: nullable(integer),
  localTime: nullable(string),
  weekdays: array(integer),
  remaining: nullable(integer),
  until: nullable(date),
  lastAt: nullable(date),
  lastRunId: nullable(id),
  lastMessageId: nullable(id),
  lastStartedAt: nullable(date),
  watch: nullable(watch),
  checkedAt: nullable(date),
  matchCount: nullable(integer),
  quietChecks: integer,
  failedAt: nullable(date),
  retryAt: nullable(date),
  failureCount: integer,
  previousOpen: bool,
  timezone: string,
});
const runtime = object({
  planner: bool,
  sessions: bool,
  imageSessions: bool,
  alwaysOn: bool,
  subAgents: bool,
  taskWatches: bool,
  runIndex: bool,
  browser: bool,
  plugins: bool,
  pluginConnections: nullable(
    array(
      object({
        selector: string,
        dependency: string,
        connection: {
          type: "string",
          enum: ["check", "saved", "public", "connect"],
        },
      }),
    ),
  ),
  separateChat: bool,
  semanticRouting: bool,
  autoReview: bool,
  avatars: bool,
  memory: bool,
  attachments: object({ count: integer, perFile: integer, total: integer }),
  sessionTools: array(string),
  decisionProviders: array({ type: "string", enum: [...decisionProviders] }),
  defaultDecisionProvider: {
    type: "string",
    enum: ["off", "legacy", ...decisionProviders],
  },
  plannerModel: nullable(string),
  workerModel: nullable(string),
  models: array(
    object({
      key: string,
      displayName: string,
      providerId: string,
      providerName: string,
    }),
  ),
});
const serverTime: SchemaObject = {
  type: "integer",
  description:
    "Unix milliseconds at serialization when a run has a refreshAt deadline.",
};
export const inboxResponse = object(
  {
    cursor: string,
    serverTime,
    version: string,
    employee: nullable(settingsResponse),
    runtime,
    messages: array(message),
    runs: array(run),
    openWorkCount: integer,
    schedules: array(schedule),
  },
  ["cursor", "version", "employee", "runtime", "messages", "runs", "schedules"],
);
export const conditionalInboxResponse: SchemaObject = {
  oneOf: [
    inboxResponse,
    object(
      {
        base: string,
        cursor: string,
        serverTime,
        employee: settingsResponse,
        runtime,
        messages: array(message),
        messageIds: array(id),
        runs: array(run),
        openWorkCount: integer,
        runIds: array(id),
        schedules: array(schedule),
      },
      ["base", "cursor"],
    ),
    object({ version: string, unchanged: { type: "boolean", enum: [true] } }),
  ],
};
export const acceptanceResponse = object({
  messageId: id,
  topicId: id,
  runId: id,
  revision: integer,
});
export const memoryResponse = object({
  id,
  title: string,
  text: string,
  category: { type: "string", enum: [...memoryCategories] },
  agentAuthored: bool,
  pinned: bool,
  sourceMessageId: nullable(id),
  revision: integer,
  createdAt: date,
  updatedAt: date,
});
export const memoriesResponse = object({
  items: array(memoryResponse),
  next: nullable(id),
});
export const forgottenResponse = object({ id, forgotten: bool });
export const searchResponse = object({
  items: array(source),
  traceId: id,
  status: {
    type: "string",
    enum: ["ok", "no_match", "degraded", "unavailable"],
  },
});
export const decisionResponse = object({ id, state: string });
export const controlResponse = object({ id, status: string });
export const scheduleReceipt = object({ id });
export const disabledScheduleReceipt = object({ id, enabled: bool });
