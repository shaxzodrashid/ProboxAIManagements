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
  },
  ["id", "type", "title", "excerpt", "at", "href", "version"],
);
const message = object({
  id,
  topicId: id,
  sequence: integer,
  role: string,
  authorName: string,
  text: string,
  replyToId: nullable(id),
  createdAt: date,
  sources: array(source),
});
export const settingsResponse = object({
  id,
  projectId: id,
  name: string,
  mandate: string,
  plannerModel: nullable(string),
  workerModel: nullable(string),
  capabilities: array(string),
  maxCalls: integer,
  dailyCalls: integer,
  autonomous: bool,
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
    inputRevisionIds: array(id),
    plugin: { type: "string", enum: ["image-editor", "video"] },
  },
  ["taskId", "jobId", "inputRevisionIds"],
);
const work = object({
  id,
  key: string,
  kind: string,
  title: string,
  state: string,
  fence: integer,
  dependencies: array(string),
  model: nullable(string),
  result: nullable(string),
  attempts: integer,
  retryAt: nullable(date),
  target: nullable(target),
  destination: nullable(string),
  designUrl: nullable(string),
  interactions: array(interaction),
  href: nullable(string),
  digest: nullable(string),
  sources: array(source),
  decision: nullable(string),
  reviewedAt: nullable(date),
});
const run = object({
  id,
  topicId: id,
  messageId: id,
  initiativeId: id,
  revision: integer,
  status: string,
  calls: integer,
  limit: integer,
  work: array(work),
});
const schedule = object({
  id,
  brief: string,
  nextAt: date,
  intervalMinutes: nullable(integer),
  timezone: string,
});
export const inboxResponse = object({
  version: string,
  employee: nullable(settingsResponse),
  runtime: object({
    planner: bool,
    sessions: bool,
    imageSessions: bool,
    alwaysOn: bool,
    sessionTools: array(string),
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
  }),
  messages: array(message),
  runs: array(run),
  schedules: array(schedule),
});
export const conditionalInboxResponse: SchemaObject = {
  oneOf: [
    inboxResponse,
    object({ version: string, unchanged: { type: "boolean", enum: [true] } }),
  ],
};
export const acceptanceResponse = object({
  messageId: id,
  topicId: id,
  runId: id,
  revision: integer,
});
export const searchResponse = object({ items: array(source) });
export const decisionResponse = object({ id, state: string });
export const controlResponse = object({ id, status: string });
export const scheduleReceipt = object({ id });
export const disabledScheduleReceipt = object({ id, enabled: bool });
