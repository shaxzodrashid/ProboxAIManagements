import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { historyRedactor } from "../sessions/session-history";
import { dependencyPolicy } from "./plugin-settings";
import {
  contextSelector,
  imageEditorSelector,
  type Install,
  type PluginActor,
  type RuntimeSettings,
} from "./plugin-types";
import type { PluginWorker, PluginRpc } from "./plugin-worker";
import { videoSelector } from "./video-broker";

export type AgentEndpoint = { selector: string; dependency: string };
export type AgentTarget = AgentEndpoint & {
  tool: string;
  arguments: Prisma.InputJsonObject;
};
export type AgentInvocation = AgentTarget & {
  revision: string;
  definition: string;
};
const hostedServer = "codex_apps";
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unavailable = () => new ConflictException("PLUGIN_UNAVAILABLE");
export const pluginChanged = () => new ConflictException("PLUGIN_CHANGED");

// The owner and project are supplied by the admitted work, never by the model.
// xmin distinguishes a new OAuth grant even when both rows contain "native".
// No credential values are selected for discovery, review or the inbox.
export async function agentConnections(
  tx: Prisma.TransactionClient,
  a: PluginActor,
) {
  const installs = await tx.$queryRaw<
    (Install & { grants: Record<string, string> })[]
  >`
    SELECT p.id, p.selector, p.version, p.approvals,
      jsonb_build_object('digest', p.inventory->'digest',
        'dependencies', p.inventory->'dependencies') AS inventory,
      COALESCE((SELECT jsonb_object_agg(c.dependency, c.xmin::text)
        FROM "ProjectPluginCredential" c
        WHERE c."pluginId" = p.id AND c."userId" = ${a.userId}), '{}'::jsonb) AS grants
    FROM "ProjectPlugin" p WHERE p."projectId" = ${a.projectId}
    ORDER BY p.selector`;
  return installs.flatMap((p) => {
    // These packages require a managed workspace, media broker or live
    // Session lease. Preserve their dedicated execution and review paths.
    if (
      [contextSelector, imageEditorSelector, videoSelector].includes(p.selector)
    )
      return [];
    return p.inventory.dependencies.flatMap((dep) => {
      if (dep.kind === "unsupported" || dep.name === hostedServer) return [];
      const policy = dependencyPolicy(installs, p, dep);
      if (policy.default.mode === "deny") return [];
      const grant = Object.hasOwn(p.grants, dep.name)
        ? p.grants[dep.name]
        : null;
      const connection =
        dep.kind === "hosted"
          ? "check"
          : grant
            ? "saved"
            : dep.kind === "none"
              ? "public"
              : ["discover", "mixed"].includes(dep.kind)
                ? "check"
                : "connect";
      return [
        {
          selector: p.selector,
          dependency: dep.name,
          id: p.id,
          hosted: dep.kind === "hosted",
          url: dep.url,
          policy,
          connection,
          revision: digest([
            a.projectId,
            a.userId,
            p.id,
            p.version,
            p.inventory.digest,
            dep,
            policy,
            grant,
          ]),
        },
      ];
    });
  });
}
export async function agentConnection(
  tx: Prisma.TransactionClient,
  a: PluginActor,
  endpoint: AgentEndpoint,
) {
  const found = (await agentConnections(tx, a)).find(
    (v) =>
      v.selector === endpoint.selector && v.dependency === endpoint.dependency,
  );
  if (!found || found.connection === "connect") throw unavailable();
  return found;
}
type Runtime = {
  connection: Awaited<ReturnType<typeof agentConnection>>;
  settings: RuntimeSettings;
};
type NativeTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  _meta?: {
    connector_id?: string;
    connectorId?: string;
    link_id?: string;
    linkId?: string;
    ui?: { visibility?: string[] };
  };
};
type Status = {
  name: string;
  tools: Record<string, NativeTool>;
  pluginId?: string | null;
  httpUrl?: string | null;
  authStatus?: string;
  runtimeStatus?: string | null;
  toolsError?: unknown;
};
type Response = {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
};

export const credentialField =
  /^(?:authorization|proxy[-_]?authorization|password|passwd|(?:client[-_]?)?secret|credentials?|(?:access|refresh|id)?[-_]?token|(?:x[-_]?)?api[-_]?key|cookie|set[-_]?cookie|private[-_]?key)$/i;

// Some providers return structured data inside a text content block. Discard
// credential fields there too, before persisting the result or sending it to
// a model. Only untrusted text is returned, never the transport metadata.
function resultText(response: Response, settings: RuntimeSettings) {
  if (response.isError) throw new ConflictException("PLUGIN_CALL_FAILED");
  if (!Array.isArray(response.content)) throw unavailable();
  const redact = redactor(settings);
  const json = (value: unknown) =>
    JSON.stringify(value, (key, v) =>
      credentialField.test(key) ? "[REDACTED]" : v,
    );
  const text = response.content
    .flatMap((v) => {
      if (v.type !== "text" || typeof v.text !== "string" || !v.text.trim())
        return [];
      if (/^\s*[[{]/.test(v.text)) {
        try {
          return [json(JSON.parse(v.text))];
        } catch {
          // Free text with a leading bracket.
        }
      }
      return [v.text];
    })
    .join("\n");
  const structured =
    response.structuredContent == null ? "" : json(response.structuredContent);
  const output =
    text && structured && structured !== text
      ? text + "\n" + structured
      : text || structured;
  const result = redact(output)
    .replaceAll("\0", "")
    .replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
  return result.length > 48000
    ? result.slice(0, 48000).replace(/[\uD800-\uDBFF]$/u, "") + "\n[TRUNCATED]"
    : result || '{"noText":true}';
}

// The CLI manages native OAuth. Also remove echoes of the fixed credentials
// injected into this one process, including bare bearer and Basic values.
function redactor(settings: RuntimeSettings) {
  const secrets = new Set(Object.values(settings.env));
  for (const value of Object.values(settings.env)) {
    if (value.startsWith("Bearer ")) secrets.add(value.slice(7));
    if (value.startsWith("Basic ")) {
      secrets.add(value.slice(6));
      const pair = Buffer.from(value.slice(6), "base64").toString();
      secrets.add(pair.slice(pair.indexOf(":") + 1));
    }
  }
  const redact = historyRedactor();
  return (text: string) => {
    for (const secret of secrets) {
      if (!secret) continue;
      text = text.replaceAll(secret, "[REDACTED]");
      text = text.replaceAll(JSON.stringify(secret).slice(1, -1), "[REDACTED]");
    }
    return redactBasic(redact(text));
  };
}

export function redactBasic(text: string) {
  return text.replace(
    /\bBasic\s+([A-Za-z0-9+/]+={0,2})/gi,
    (match, value: string) =>
      Buffer.from(value, "base64").includes(":") ? "Basic [REDACTED]" : match,
  );
}

async function nativeTools(rpc: PluginRpc, runtime: Runtime) {
  const { connection: c, settings } = runtime;
  const server = c.hosted ? hostedServer : c.dependency;
  await rpc.initialize();
  const { thread } = await rpc.request<{ thread: { id: string } }>(
    "thread/start",
    {
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    },
  );
  if (!thread?.id) throw unavailable();
  const threadId = thread.id;
  let accountBinding: string | undefined;
  if (c.hosted) {
    // The same private Codex profile can be signed into a different
    // hosted account between discovery and approval. Bind locally without
    // putting account identifiers in the agent's directory or work records.
    const identity = await rpc.request<{
      userId?: string | null;
      workspaceRouting?: { chatgptAccountId?: string } | null;
      account?: {
        type: string;
        email?: string | null;
        workspaceName?: string | null;
      } | null;
    }>("account/read", { refreshToken: false });
    if (
      identity.account?.type !== "chatgpt" ||
      !(identity.userId || identity.account.email)
    )
      throw unavailable();
    accountBinding = digest([
      identity.userId ?? identity.account.email,
      identity.workspaceRouting?.chatgptAccountId ??
        identity.account.workspaceName,
    ]);
    const { apps } = await rpc.request<{
      apps: { id: string; enabled: boolean; callable: boolean }[];
    }>("app/installed", { threadId, forceRefresh: true });
    if (
      !apps.some(
        (app) => app.id === c.dependency && app.enabled && app.callable,
      )
    )
      throw unavailable();
  }
  const { data } = await rpc.request<{ data: Status[] }>(
    "mcpServerStatus/list",
    {
      threadId,
      serverName: server,
      detail: "toolsAndAuthOnly",
      ...(c.hosted ? { connectorId: c.dependency } : {}),
    },
  );
  const matches = data.filter((s) => s.name === server);
  const status = matches[0];
  if (
    matches.length !== 1 ||
    !status ||
    status.toolsError ||
    (status.runtimeStatus && status.runtimeStatus !== "connected") ||
    (!c.hosted && status.authStatus === "oAuth" && c.connection !== "saved") ||
    // A portable HTTP auth override may have no native package ID. It
    // must resolve to the exact pinned endpoint, never just a server name.
    (!c.hosted &&
      (status.pluginId
        ? status.pluginId !== c.selector
        : !c.url || status.httpUrl !== c.url))
  )
    throw unavailable();
  const redact = redactor(settings);
  const tools = Object.values(status.tools)
    .flatMap((tool) => {
      const meta = tool._meta;
      if (
        c.hosted &&
        (meta?.connector_id ?? meta?.connectorId) !== c.dependency
      )
        return [];
      const visibility = meta?.ui?.visibility;
      if (
        visibility !== undefined &&
        (!Array.isArray(visibility) || !visibility.includes("model"))
      )
        return [];
      const mode =
        c.policy.tools.find((t) => t.tool === tool.name)?.mode ??
        c.policy.default.mode;
      if (
        mode === "deny" ||
        typeof tool.name !== "string" ||
        !tool.name.trim() ||
        tool.name.length > 256 ||
        !tool.inputSchema ||
        Array.isArray(tool.inputSchema) ||
        typeof tool.inputSchema !== "object"
      )
        return [];
      const spec = {
        tool: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        mode,
      };
      const json = JSON.stringify(spec);
      if (
        json.length > 24000 ||
        redact(json) !== json ||
        /\\u0000|[\u202a-\u202e\u2066-\u2069]/iu.test(json)
      )
        return [];
      return [
        {
          ...spec,
          definition: digest([
            spec,
            accountBinding,
            meta?.link_id ?? meta?.linkId,
          ]),
          revision: c.revision,
        },
      ];
    })
    .sort((a, b) => a.tool.localeCompare(b.tool));
  if (new Set(tools.map((t) => t.tool)).size !== tools.length)
    throw unavailable();
  return { threadId, server, tools };
}

// One ephemeral thread for discovery or a single exact RPC. No model turn,
// shell, workspace, Session history, browser sign-in or agent-supplied RPC.
async function withTools<T>(
  worker: PluginWorker,
  a: PluginActor,
  runtime: Runtime,
  signal: AbortSignal,
  use: (
    rpc: PluginRpc,
    snapshot: Awaited<ReturnType<typeof nativeTools>>,
  ) => Promise<T>,
) {
  signal.throwIfAborted();
  const rpc = worker.open(a, runtime.settings);
  const close = () => rpc.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    const snapshot = await nativeTools(rpc, runtime);
    return await use(rpc, snapshot);
  } finally {
    signal.removeEventListener("abort", close);
    rpc.close();
  }
}
export function inspectAgentTools(
  worker: PluginWorker,
  a: PluginActor,
  runtime: Runtime,
  signal: AbortSignal,
) {
  return withTools(worker, a, runtime, signal, async (_, { tools }) => tools);
}
export async function invokeAgentTool(
  worker: PluginWorker,
  a: PluginActor,
  runtime: Runtime,
  call: AgentInvocation,
  authorize: () => Promise<void>,
  signal: AbortSignal,
) {
  if (
    runtime.connection.selector !== call.selector ||
    runtime.connection.dependency !== call.dependency ||
    runtime.connection.revision !== call.revision
  )
    throw pluginChanged();
  return withTools(
    worker,
    a,
    runtime,
    signal,
    async (rpc, { threadId, server, tools }) => {
      const tool = tools.find((v) => v.tool === call.tool);
      if (!tool || tool.definition !== call.definition) throw pluginChanged();
      await authorize();
      signal.throwIfAborted();
      const response = await rpc.request<Response>("mcpServer/tool/call", {
        threadId,
        server,
        tool: tool.tool,
        arguments: call.arguments,
      });
      return resultText(response, runtime.settings);
    },
  );
}
