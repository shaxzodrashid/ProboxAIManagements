import type { Prisma, ProjectEmployee } from "@prisma/client";
import {
  agentConnection,
  inspectAgentTools,
  invokeAgentTool,
} from "../src/plugins/agent-plugins";
import { settingsFor } from "../src/plugins/plugin-settings";
import type { Install } from "../src/plugins/plugin-types";
import type { PluginWorker } from "../src/plugins/plugin-worker";
import {
  bindPlugin,
  discoverPlugins,
  pluginTarget,
  type PluginDiscoveries,
} from "../src/employees/employee-plugins";
import type { ProjectPlugins } from "../src/plugins/project-plugins.service";

const actor = { userId: "alice", projectId: "project" };
const endpoint = { selector: "docs@test", dependency: "docs" };
const target = { ...endpoint, tool: "find", arguments: { query: "abc" } };
const pkg: Install = {
  id: "one",
  selector: endpoint.selector,
  version: "1",
  approvals: [{ server: "docs", mode: "approve" }],
  inventory: {
    digest: "1",
    description: null,
    skills: [],
    hooks: [],
    apps: [],
    appTemplates: [],
    scheduledTasks: [],
    onboardingSkill: null,
    dependencies: [
      { name: "docs", kind: "hosted" },
      { name: "sibling", kind: "environment", variables: ["OTHER"] },
    ],
  },
};
const second: Install = {
  ...pkg,
  id: "two",
  selector: "more@test",
  approvals: [{ server: "docs", tool: "erase", mode: "deny" }],
};
async function fixture() {
  const tx = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue([pkg, second].map((p) => ({ ...p, grants: {} }))),
  } as unknown as Prisma.TransactionClient;
  const connection = await agentConnection(tx, actor, endpoint);
  const settings = settingsFor(
    actor,
    [pkg],
    [{ pluginId: pkg.id, dependency: "sibling", sealed: "must-not-be-opened" }],
    [pkg.selector, second.selector],
    undefined,
    [pkg, second],
    "docs",
  );
  const tool = {
    name: "find",
    description: "Find a document",
    inputSchema: { type: "object" },
    _meta: { connector_id: "docs", link_id: "link-1" },
  };
  const app = { id: "docs", enabled: true, callable: true };
  const identity = {
    account: { type: "chatgpt", email: "alice@example.invalid" },
    userId: "user-1",
  };
  const status = {
    name: "codex_apps",
    runtimeStatus: "connected",
    tools: {
      find: tool,
      erase: { ...tool, name: "erase" },
      preview: {
        ...tool,
        name: "preview",
        _meta: { connectorId: "docs", ui: { visibility: ["app"] } },
      },
      unrelated: { ...tool, name: "other", _meta: { connector_id: "another" } },
      unknown: { ...tool, name: "unknown", _meta: {} },
    },
  };
  let result: object = { content: [{ type: "text", text: "ok" }] };
  const dispatch = jest.fn((_params: object) => result);
  const request = jest.fn(async (method: string, params: object) => {
    switch (method) {
      case "thread/start":
        return { thread: { id: "temporary" } };
      case "account/read":
        return identity;
      case "app/installed":
        return { apps: [app] };
      case "mcpServerStatus/list":
        return { data: [status] };
      case "mcpServer/tool/call":
        return dispatch(params);
      default:
        throw new Error("Unexpected method " + method);
    }
  });
  const rpc = { initialize: jest.fn(), close: jest.fn(), request };
  const worker = { open: jest.fn(() => rpc) } as unknown as PluginWorker;
  const runtime = { connection, settings };
  const controller = new AbortController();
  const inspect = () =>
    inspectAgentTools(worker, actor, runtime, controller.signal);
  const authorize = jest.fn(async () => {});
  const prepare = async () => {
    const [spec] = await inspect();
    return () =>
      invokeAgentTool(
        worker,
        actor,
        runtime,
        { ...target, definition: spec!.definition, revision: spec!.revision },
        authorize,
        controller.signal,
      );
  };
  return {
    app,
    identity,
    status,
    tool,
    settings,
    rpc,
    controller,
    inspect,
    prepare,
    authorize,
    dispatch,
    respond: (value: object) => {
      result = value;
    },
  };
}

describe("agent access to project plugins", () => {
  it("limits the process and model to the selected connector and strict project rules", async () => {
    const f = await fixture();
    expect(f.settings.env).toEqual({});
    expect(f.settings.config.join(" ")).toContain(
      '"sibling"={"enabled"=false}',
    );
    const list = await f.inspect();
    expect(list.map((t) => [t.tool, t.mode])).toEqual([["find", "prompt"]]);
    expect(JSON.stringify(list)).not.toMatch(
      /alice@|user-1|link-1|_meta|other/,
    );
    expect(f.rpc.request).toHaveBeenCalledWith("thread/start", {
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    expect(f.rpc.request).toHaveBeenCalledWith("app/installed", {
      threadId: "temporary",
      forceRefresh: true,
    });
    expect(f.rpc.request).toHaveBeenCalledWith("mcpServerStatus/list", {
      threadId: "temporary",
      connectorId: "docs",
      serverName: "codex_apps",
      detail: "toolsAndAuthOnly",
    });
    expect(f.dispatch).not.toHaveBeenCalled();
    const invoke = await f.prepare();
    await expect(invoke()).resolves.toBe("ok");
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenCalledWith({
      threadId: "temporary",
      server: "codex_apps",
      tool: "find",
      arguments: target.arguments,
    });
    expect(f.authorize.mock.invocationCallOrder[0]).toBeLessThan(
      f.dispatch.mock.invocationCallOrder[0]!,
    );
    expect(f.rpc.close).toHaveBeenCalledTimes(3);
  });
  it.each([
    "missing",
    "disabled",
    "no consent",
    "offline",
    "changed tool",
    "changed user",
    "changed link",
  ])("stops before dispatch on %s", async (reason) => {
    const f = await fixture();
    const invoke = await f.prepare();
    if (reason === "missing") f.app.id = "other";
    if (reason === "disabled") f.app.enabled = false;
    if (reason === "no consent") f.app.callable = false;
    if (reason === "offline") f.status.runtimeStatus = "failed";
    if (reason === "changed tool") f.tool.description = "Write a document";
    if (reason === "changed user") f.identity.userId = "user-2";
    if (reason === "changed link") f.tool._meta.link_id = "link-2";
    await expect(invoke()).rejects.toThrow(/PLUGIN_(CHANGED|UNAVAILABLE)/);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.rpc.close).toHaveBeenCalledTimes(2);
  });
  it("honors a cancelled lease between the authorization check and dispatch", async () => {
    const f = await fixture();
    const invoke = await f.prepare();
    f.authorize.mockImplementationOnce(async () => f.controller.abort());
    await expect(invoke()).rejects.toThrow();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.rpc.close).toHaveBeenCalled();
  });
  it("discards transport data and scrubs fixed and structured credentials from returned text", async () => {
    const f = await fixture();
    f.settings.env.KEY = "Bearer private-test-value";
    f.respond({
      content: [
        { type: "image", data: "binary" },
        {
          type: "text",
          text: '{"value":"private-test-value","nested":{"access_token":"private-two"}}',
        },
      ],
      _meta: { trace: "internal" },
    });
    const invoke = await f.prepare();
    expect(JSON.parse(await invoke())).toEqual({
      value: "[REDACTED]",
      nested: { access_token: "[REDACTED]" },
    });
    f.respond({
      content: [],
      structuredContent: { number: 5, apiKey: "private-three" },
    });
    expect(JSON.parse(await invoke())).toEqual({
      number: 5,
      apiKey: "[REDACTED]",
    });
    f.respond({
      content: [{ type: "text", text: "Basic information" }],
      structuredContent: { number: 5, token: "private-four" },
    });
    expect(await invoke()).toBe(
      'Basic information\n{"number":5,"token":"[REDACTED]"}',
    );
    f.respond({
      isError: true,
      content: [{ type: "text", text: "private diagnostic" }],
    });
    await expect(invoke()).rejects.toThrow("PLUGIN_CALL_FAILED");
    f.respond({});
    await expect(invoke()).rejects.toThrow("PLUGIN_UNAVAILABLE");
  });
  it("only binds model calls from a returned page, with server-owned revisions", async () => {
    const e = {
      projectId: actor.projectId,
      ownerId: actor.userId,
      capabilities: ["plugin"],
    } as ProjectEmployee;
    const entries: PluginDiscoveries = new Map();
    const plugins = {
      agentTools: jest.fn().mockResolvedValue(
        ["find", "read"].map((tool) => ({
          tool,
          mode: "prompt",
          description: "x".repeat(15000),
          inputSchema: {},
          definition: "a".repeat(64),
          revision: "b".repeat(64),
        })),
      ),
    } as unknown as ProjectPlugins;
    const signal = new AbortController().signal;
    expect(bindPlugin(target, entries)).toBeUndefined();
    const page = await discoverPlugins(
      plugins,
      e,
      { tool: "plugin.tools", ...endpoint },
      entries,
      signal,
    );
    expect(page).toMatchObject({ nextOffset: 1 });
    expect(JSON.stringify(page)).not.toMatch(/definition|revision/);
    expect(bindPlugin(target, entries)).toMatchObject({
      definition: "a".repeat(64),
      revision: "b".repeat(64),
    });
    expect(bindPlugin({ ...target, tool: "read" }, entries)).toBeUndefined();
    expect(
      bindPlugin({ ...target, selector: "other@test" }, entries),
    ).toBeUndefined();
    expect(
      await discoverPlugins(
        plugins,
        e,
        { tool: "plugin.tools", ...endpoint, userId: "bob" },
        entries,
        signal,
      ),
    ).toEqual({ unavailable: true });
    expect(plugins.agentTools).toHaveBeenCalledTimes(1);
  });
  it("rejects user selection, forged authorization, credential fields and unsafe JSON", () => {
    for (const extra of [
      { userId: "peer" },
      { definition: "forged" },
      { mode: "approve" },
      { _meta: {} },
      { arguments: { headers: { Authorization: "private" } } },
      { arguments: { api_key: "value" } },
      { arguments: { query: "Bearer secret-value" } },
      { arguments: { query: "abc\u202e" } },
      { arguments: { query: "\u0000" } },
      { arguments: { query: "\ud800" } },
      { arguments: { query: "x".repeat(12000) } },
      { arguments: [1] },
    ])
      expect(() => pluginTarget({ ...target, ...extra })).toThrow();
    const t = pluginTarget({
      ...target,
      arguments: { z: 1, a: { z: 2, a: 3 } },
    });
    expect(JSON.stringify(t.arguments)).toBe('{"a":{"a":3,"z":2},"z":1}');
  });
});
