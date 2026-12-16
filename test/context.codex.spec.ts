import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AppServerSession } from "../src/sessions/app-server-session";
import type { RunnerEvent } from "../src/sessions/proboxai-runner.service";
import { join, resolve } from "node:path";
import { PrismaService } from "../src/prisma/prisma.service";
import { PluginPackages } from "../src/plugins/plugin-packages";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { PluginConnections } from "../src/plugins/plugin-connections";
import {
  PluginWorker,
  contextMarketplace,
  configArgs,
  type LaunchOptions,
} from "../src/plugins/plugin-worker";
import { contextSelector, type PluginActor } from "../src/plugins/plugin-types";
import { settingsFor } from "../src/plugins/plugin-settings";
import { contextFixture } from "./context.fixture";

const url = process.env.PROBOXAI_CONTEXT_TEST_DATABASE;
const binary = process.env.PROBOXAI_PLUGIN_TEST_BIN;
const integration =
  binary &&
  url &&
  new URL(url).hostname === "127.0.0.1" &&
  new URL(url).pathname === "/context_test"
    ? it
    : it.skip;

integration(
  "installs the marketplace bundle and calls real MCP tools in a native Codex thread",
  async () => {
    const db = new PrismaService({ datasourceUrl: url });
    const root = await mkdtemp(join(tmpdir(), "probox-context-"));
    const home = join(root, "profile");
    const market = join(root, "market");
    let f: Awaited<ReturnType<typeof contextFixture>> | undefined;
    try {
      f = await contextFixture(db);
      await mkdir(home);
      await cp(resolve("deploy/proboxai-context"), market, { recursive: true });
      // The native fixture runs outside Docker, so use the actual ephemeral
      // pipe/socket instead of the worker's fixed read-only mount point.
      const file = join(market, "mcp.json");
      const manifest = JSON.parse(await readFile(file, "utf8"));
      manifest.mcpServers.proboxai.args.push(f.socket.path);
      await writeFile(file, JSON.stringify(manifest));
      class LocalWorker extends PluginWorker {
        override get enabled() {
          return true;
        }
        override command(
          _actor: PluginActor,
          args: string[],
          opts: LaunchOptions = {},
        ) {
          const env: NodeJS.ProcessEnv = {
            CODEX_HOME: home,
            HOME: home,
            USERPROFILE: home,
            APPDATA: home,
            LOCALAPPDATA: home,
            HTTPS_PROXY: "http://127.0.0.1:9",
            HTTP_PROXY: "http://127.0.0.1:9",
            NO_PROXY: "127.0.0.1,localhost",
            ...opts.env,
          };
          for (const key of [
            "SystemRoot",
            "WINDIR",
            "ComSpec",
            "PATH",
            "PATHEXT",
            "TEMP",
            "TMP",
          ])
            env[key] = process.env[key];
          return opts.entrypoint === "node"
            ? { bin: process.execPath, args, env }
            : {
                bin: binary!,
                args: [
                  ...args,
                  ...configArgs([
                    ...contextMarketplace(market),
                    "features.plugins=true",
                    "features.remote_plugin=false",
                  ]),
                ],
                env,
              };
        }
      }
      const worker = new LocalWorker();
      const packages = new PluginPackages(worker);
      const pkg = await packages.install(f.actor, contextSelector);
      expect(pkg.inventory.skills).toContainEqual(
        expect.objectContaining({ name: "proboxai:project-context" }),
      );
      expect(pkg.inventory.dependencies).toEqual([
        expect.objectContaining({ name: "proboxai", kind: "none" }),
      ]);
      const install = { ...pkg, id: f.plugin.id, approvals: [] };
      await db.projectPlugin.update({
        where: { id: f.plugin.id },
        data: { inventory: JSON.parse(JSON.stringify(pkg.inventory)) },
      });
      const plugins = new ProjectPlugins(
        db,
        worker,
        packages,
        new PluginConnections(worker),
      );
      const prepared = await plugins.session(
        f.actor,
        f.sessionId,
        undefined,
        undefined,
      );
      expect(prepared?.installs.map((p) => p.id)).toEqual([f.plugin.id]);
      const settings = prepared!.settings;
      await sessionTurn(root, worker, f.actor, settings.config, f.article);
      const rules = [
        { server: "proboxai", tool: "search", mode: "prompt" as const },
      ];
      await db.projectPlugin.update({
        where: { id: f.plugin.id },
        data: { approvals: rules },
      });
      await sessionTurn(
        root,
        worker,
        f.actor,
        settingsFor(f.actor, [{ ...install, approvals: rules }], [], []).config,
        f.article,
        f.socket.approve,
      );
      await db.projectPlugin.update({
        where: { id: f.plugin.id },
        data: { approvals: [] },
      });
      const rpc = worker.open(f.actor, settings);
      try {
        await rpc.initialize();
        const { thread } = await rpc.request<{ thread: { id: string } }>(
          "thread/start",
          {
            cwd: root,
            ephemeral: true,
            approvalPolicy: "never",
            sandbox: "read-only",
          },
        );
        const status = await rpc.request<{
          data: Array<{ name: string; tools: Record<string, unknown> }>;
        }>("mcpServerStatus/list", {
          threadId: thread.id,
          serverName: "proboxai",
        });
        expect(
          Object.keys(
            status.data.find((s) => s.name === "proboxai")!.tools,
          ).sort(),
        ).toEqual(["overview", "read", "search", "timeline"]);
        const call = async (tool: string, args: object = {}) => {
          const result = await rpc.request<{
            content: { text: string }[];
            isError?: boolean;
          }>("mcpServer/tool/call", {
            threadId: thread.id,
            server: "proboxai",
            tool,
            arguments: args,
          });
          if (result.isError) throw new Error(result.content[0]!.text);
          return JSON.parse(result.content[0]!.text);
        };
        expect((await call("overview")).project.id).toBe(f.actor.projectId);
        const hit = (await call("search", { query: "Shipping handbook" }))
          .items[0];
        expect(hit.ref).toBe("article:" + f.article);
        expect((await call("read", { ref: hit.ref })).state).toBe("published");
        expect(
          (await call("timeline", { parent: "topic:" + f.topic })).items,
        ).toHaveLength(3);
        await db.projectPlugin.delete({ where: { id: f.plugin.id } });
        await expect(
          call("search", { query: "Shipping handbook" }),
        ).rejects.toThrow("unavailable");
      } finally {
        rpc.close();
      }
    } finally {
      await f?.socket.stop();
      await db.$disconnect();
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 250,
      });
    }
  },
  100000,
);

async function sessionTurn(
  root: string,
  worker: PluginWorker,
  actor: PluginActor,
  config: string[],
  article: string,
  approveContext?: (name: string, args: unknown) => void,
) {
  const bodies: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/responses")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    bodies.push(Buffer.concat(chunks).toString("utf8"));
    const id = "resp-" + bodies.length;
    const item =
      bodies.length === 1
        ? {
            type: "function_call",
            namespace: "mcp__proboxai",
            name: "search",
            call_id: "context-lookup",
            arguments: JSON.stringify({ query: "Shipping handbook" }),
          }
        : {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            id: "msg-fixture",
            content: [{ type: "output_text", text: "Lookup complete" }],
          };
    const events = [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item },
      {
        type: "response.completed",
        response: {
          id,
          usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
        },
      },
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      events
        .map(
          (e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n",
        )
        .join(""),
    );
  });
  await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
  const port = (upstream.address() as AddressInfo).port;
  const child = worker.launch(actor, [
    "app-server",
    "--listen",
    "stdio://",
    ...configArgs([
      ...config,
      'model_provider="fixture"',
      'model_providers.fixture.name="Local fixture"',
      'model_providers.fixture.wire_api="responses"',
      'model_providers.fixture.base_url="http://127.0.0.1:' + port + '/v1"',
      "features.enable_request_compression=false",
      "model_providers.fixture.request_max_retries=0",
      "model_providers.fixture.supports_websockets=false",
      "features.tool_call_mcp_elicitation=true",
      "mcp_optional_startup_grace_ms=3000",
    ]),
  ]);
  child.stderr.resume();
  const events: RunnerEvent[] = [];
  const connection = new AppServerSession(
    child,
    {
      sessionId: "fixture",
      providerId: "fixture",
      model: "gpt-5.4",
      contextInstalled: true,
      cwd: root,
      sandbox: approveContext ? "workspace-write" : "read-only",
      prompt: "$proboxai Check the current shipping policy.",
    },
    async (event) => {
      events.push(event);
      if (event.type === "interaction.requested" && approveContext)
        connection.reply(String(event.payload.id), { decision: "accept" });
    },
    async (item) => item,
    { pluginServers: ["proboxai"], approveContext },
  );
  const timeout = setTimeout(() => connection.close(), 22000);
  try {
    expect(await connection.run()).toBe(0);
    expect(bodies[0]).toContain("ProboxAI plugin");
    expect(
      events.filter((e) => e.type === "interaction.requested"),
    ).toHaveLength(approveContext ? 1 : 0);
    expect(bodies[1]?.includes("article:" + article)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("Shipping handbook");
    expect(JSON.stringify(events)).not.toContain(article);
    expect(JSON.stringify(events)).toContain("Lookup complete");
  } finally {
    clearTimeout(timeout);
    connection.close();
    upstream.closeAllConnections();
    upstream.close();
  }
}
