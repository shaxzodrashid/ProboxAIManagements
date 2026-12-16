import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Install, PluginActor } from "../plugin-types";
import { contextSelector, contextServer } from "../plugin-types";
import { dependencyPolicy } from "../plugin-settings";

export type Binding = PluginActor & {
  sessionId: string;
  turnId: string;
  runOwner: string;
  installationId: string;
};
export type Request =
  | { name: "overview"; arguments: Record<string, never> }
  | {
      name: "read";
      arguments: { ref: string; offset?: number; version?: string };
    }
  | {
      name: "timeline";
      arguments: {
        parent: string;
        anchor?: string;
        direction?: "before" | "after" | "around";
        limit?: number;
      };
    }
  | {
      name: "search";
      arguments: {
        query?: string;
        sources?: string[];
        within?: string;
        assignee?: string;
        taskState?: "active" | "open" | "completed" | "archived";
        column?: string;
        since?: string;
        until?: string;
        limit?: number;
        offset?: number;
      };
    };

export class ContextError extends Error {}
export const unavailable = () =>
  new ContextError(
    "Source unavailable in this Session. Check the reference or search again.",
  );
const invalid = (field: string) =>
  new ContextError("Invalid " + field + ". Check the tool schema and retry.");
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Rule = {
  type: string;
  minLength?: number;
  maxLength?: number;
  format?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: Rule;
};
type Schema = {
  name: string;
  inputSchema: { required: string[]; properties: Record<string, Rule> };
};
const asset = (file: string) =>
  JSON.parse(
    readFileSync(
      resolve(__dirname, "../../../deploy/proboxai-context", file),
      "utf8",
    ),
  );
export const version: string = asset("plugin.json").version;
const tools: Schema[] = asset("tools.json");
export const kinds = tools.find((t) => t.name === "search")!.inputSchema
  .properties.sources!.items!.enum!;

function timestamp(value: string) {
  // Date.parse accepts overflows such as February 30, silently moving the window.
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day);
}
function conforms(v: unknown, spec: Rule): boolean {
  switch (spec.type) {
    case "integer":
      return (
        typeof v === "number" &&
        Number.isSafeInteger(v) &&
        v >= spec.minimum! &&
        v <= spec.maximum!
      );
    case "array":
      return (
        Array.isArray(v) &&
        v.length >= spec.minItems! &&
        v.length <= spec.maxItems! &&
        new Set(v).size === v.length &&
        v.every((x) => conforms(x, spec.items!))
      );
    case "string":
      return (
        typeof v === "string" &&
        !v.includes("\0") &&
        v.length >= (spec.minLength ?? 0) &&
        v.length <= (spec.maxLength ?? 300) &&
        (!spec.enum || spec.enum.includes(v)) &&
        (spec.format !== "date-time" || timestamp(v))
      );
    default:
      return false;
  }
}
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && !!v && !Array.isArray(v);

// Use the same allowlist and limits on the trusted side of the socket as
// the advertised MCP schemas. Unknown parameters never reach a query.
export function parseRequest(raw: unknown): Request {
  if (
    !record(raw) ||
    raw.version !== version ||
    !record(raw.arguments) ||
    Object.keys(raw).length !== 3
  )
    throw invalid("request");
  const schema = tools.find((t) => t.name === raw.name)?.inputSchema;
  if (!schema) throw invalid("tool");
  const args = raw.arguments;
  for (const key of schema.required)
    if (!Object.hasOwn(args, key)) throw invalid(key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw invalid("parameter");
    if (!conforms(value, schema.properties[key]!)) throw invalid(key);
  }
  if (
    typeof args.since === "string" &&
    typeof args.until === "string" &&
    Date.parse(args.since) >= Date.parse(args.until)
  )
    throw invalid("date range");
  if (args.direction && !args.anchor) throw invalid("anchor");
  if (
    args.assignee &&
    args.assignee !== "me" &&
    reference(String(args.assignee)).type !== "person"
  )
    throw invalid("assignee");
  if (args.column && !String(args.column).trim()) throw invalid("column");
  if (
    (args.assignee || args.taskState || args.column) &&
    (args.within ||
      (Array.isArray(args.sources) &&
        (args.sources.length !== 1 || args.sources[0] !== "task")))
  )
    throw new ContextError(
      "Use task filters without within or other source types.",
    );
  return raw as Request;
}

export function reference(ref: string) {
  const [type, id, extra] = ref.toLowerCase().split(":");
  if (
    !type ||
    !id ||
    extra !== undefined ||
    !uuid.test(id) ||
    !(kinds.includes(type) || type === "group")
  )
    throw invalid("reference");
  return { type, id };
}

// Chat groups are not project-owned. Only the actual user's turn can attach
// one specific partition. Content retrieved by a tool cannot expand scope.
export function groupSelection(prompt: string) {
  const match = /^group:([a-f\d-]{36})(?:\/([a-f\d-]{36}))?[ \t]*\r?$/im.exec(
    prompt,
  );
  if (!match || !uuid.test(match[1]!) || (match[2] && !uuid.test(match[2])))
    return undefined;
  return {
    id: match[1]!.toLowerCase(),
    topicId: match[2]?.toLowerCase() ?? null,
  };
}

export function contextPolicy(install: Install, tool?: string) {
  const dependency = install.inventory.dependencies.find(
    (d) => d.name === contextServer,
  );
  if (
    install.selector !== contextSelector ||
    install.version !== version ||
    dependency?.kind !== "none" ||
    dependency.url ||
    dependency.direct
  )
    return "deny";
  const policy = dependencyPolicy([install], install, dependency);
  return policy.tools.find((t) => t.tool === tool)?.mode ?? policy.default.mode;
}
