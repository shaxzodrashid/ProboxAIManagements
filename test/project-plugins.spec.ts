import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os = require("node:os");
import { dirname, join } from "node:path";
import {
  credentialValues,
  seal,
  unseal,
  profileId,
  Install,
  imageEditorSelector,
} from "../src/plugins/plugin-types";
import {
  type LaunchOptions,
  PluginWorker,
  workerInputPath,
} from "../src/plugins/plugin-worker";
import { importPluginThread } from "../src/plugins/plugin-history";
import { PluginConnections } from "../src/plugins/plugin-connections";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { PluginPackages } from "../src/plugins/plugin-packages";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  dependencyPolicy,
  dependencySetup,
  managedGoogleFonts,
  settingsFor,
} from "../src/plugins/plugin-settings";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";

const a = { projectId: "a", userId: "alice" },
  b = { ...a, userId: "bob" },
  other = { ...a, projectId: "another" };
const p: Install = {
  id: "install",
  selector: "sample@test",
  version: "1",
  approvals: [
    { server: "docs", tool: "delete", mode: "deny" },
    { server: "docs", tool: "search", mode: "approve" },
  ],
  inventory: {
    digest: "x",
    description: null,
    skills: [],
    hooks: [],
    apps: [],
    appTemplates: [],
    scheduledTasks: [],
    onboardingSkill: null,
    dependencies: [
      { name: "docs", kind: "bearer", url: "https://vendor.example/mcp" },
    ],
  },
};

describe("legacy thread import", () => {
  it.each([false, true])(
    "cleans up the staged rollout when worker failure is %s",
    async (failed) => {
      const home = await mkdtemp(join(os.tmpdir(), "probox-import-"));
      const homedir = jest.spyOn(os, "homedir").mockReturnValue(home);
      const env = jest.replaceProperty(process, "env", {
        ...process.env,
        CODEX_HOME: join(home, ".codex"),
      });
      const thread = "01890f3a-89f0-71e2-8a0b-0123456789ab";
      const date = new Date(
        parseInt(thread.replaceAll("-", "").slice(0, 12), 16),
      )
        .toISOString()
        .slice(0, 10)
        .split("-");
      const destination = [
        "sessions",
        ...date,
        `rollout-fixture-${thread}.jsonl`,
      ].join("/");
      const rollout = join(process.env.CODEX_HOME!, destination);
      const contents = '{"type":"session_meta"}\n';
      let staged: string | undefined;
      try {
        await mkdir(dirname(rollout), { recursive: true });
        await writeFile(rollout, contents, { mode: 0o600 });
        const worker = new PluginWorker();
        jest
          .spyOn(worker, "text")
          .mockImplementation(async (actor, args, options?: LaunchOptions) => {
            expect(actor).toEqual(a);
            staged = options?.mounts?.[0];
            expect(staged).toBeDefined();
            expect(staged).not.toBe(rollout);
            expect(args[2]).toBe(workerInputPath(staged!));
            expect(args[3]).toBe(destination);
            expect(await readFile(staged!, "utf8")).toBe(contents);
            if (failed) throw new Error("Worker import failed");
            return "";
          });
        const imported = importPluginThread(worker, a, thread);
        if (failed)
          await expect(imported).rejects.toThrow("Worker import failed");
        else await expect(imported).resolves.toBeUndefined();
        await expect(access(dirname(staged!))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(rollout, "utf8")).toBe(contents);
      } finally {
        env.restore();
        homedir.mockRestore();
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("project plugin grants", () => {
  const prevKey = process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY,
    prevImage = process.env.PROBOXAI_PLUGIN_IMAGE,
    prevCallback = process.env.PROBOXAI_PLUGIN_CALLBACK_URL;
  beforeEach(() => {
    process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY =
      randomBytes(32).toString("base64url");
    process.env.PROBOXAI_PLUGIN_IMAGE = "probox-test";
    process.env.PROBOXAI_PLUGIN_CALLBACK_URL =
      "https://probox.example/api/v1/plugins/oauth/callback";
  });
  afterEach(() => {
    for (const [key, value] of Object.entries({
      PROBOXAI_PLUGIN_CREDENTIAL_KEY: prevKey,
      PROBOXAI_PLUGIN_IMAGE: prevImage,
      PROBOXAI_PLUGIN_CALLBACK_URL: prevCallback,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it("confirms a curated manifest version while pinning the installed catalog revision", async () => {
    const worker = new PluginWorker();
    const packages = new PluginPackages(worker);
    const selector = "notion@openai-api-curated";
    jest.spyOn(packages, "detail").mockResolvedValue({
      item: {
        pluginId: selector,
        name: "notion",
        marketplaceName: "openai-api-curated",
        version: "0.1.7",
        installed: false,
        enabled: false,
        installPolicy: "AVAILABLE",
        authPolicy: "ON_INSTALL",
        source: { source: "local" },
      },
      plugin: {},
    });
    jest.spyOn(worker, "json").mockResolvedValue({
      pluginId: selector,
      installedPath: "/profile/package",
      version: "981b02c0",
    });
    const inspect = jest.spyOn(packages, "inspect").mockResolvedValue({
      digest: "package-digest",
      deps: [],
      manifestVersion: "0.1.7",
    });
    await expect(packages.install(a, selector, "0.1.7")).resolves.toMatchObject(
      {
        version: "981b02c0",
        inventory: { digest: "package-digest", manifestVersion: "0.1.7" },
      },
    );
    inspect.mockResolvedValue({
      digest: "changed",
      deps: [],
      manifestVersion: "0.1.8",
    });
    await expect(packages.install(a, selector, "0.1.7")).rejects.toMatchObject({
      response: { code: "PLUGIN_PACKAGE_CHANGED" },
    });
  });
  it("authenticates the project, owner, installation and dependency as encryption context", () => {
    const encrypted = seal(a, p.id, "docs", { value: "personal" });
    expect(unseal(a, p.id, "docs", encrypted)).toEqual({ value: "personal" });
    for (const actor of [b, other])
      expect(() => unseal(actor, p.id, "docs", encrypted)).toThrow();
    expect(() => unseal(a, "reinstalled", "docs", encrypted)).toThrow();
    expect(() => unseal(a, p.id, "different", encrypted)).toThrow();
  });
  it("keeps the authenticated catalog available when optional package metadata is unavailable", async () => {
    const db = {
      user: {
        findFirst: async () => ({
          workspaceId: "team",
          roleAssignments: [
            { role: { permissions: [{ permissionKey: "projects.read" }] } },
          ],
        }),
      },
      project: {
        findFirst: async () => ({ id: a.projectId, status: "READY" }),
      },
      projectPlugin: { findMany: async () => [p] },
    };
    const item = {
      pluginId: p.selector,
      name: "sample",
      marketplaceName: "test",
      version: "1",
      installPolicy: "AVAILABLE",
      authPolicy: "ON_USE",
    };
    const packages = {
      items: jest.fn().mockResolvedValue([item]),
      marketplaces: jest
        .fn()
        .mockRejectedValue(new Error("optional metadata unavailable")),
    };
    const plugins = new ProjectPlugins(
      db as unknown as PrismaService,
      new PluginWorker(),
      packages as unknown as PluginPackages,
      new PluginConnections(new PluginWorker()),
    );
    await expect(plugins.catalog(a)).resolves.toEqual([
      expect.objectContaining({
        installationId: p.id,
        selector: p.selector,
        description: null,
      }),
    ]);
    packages.items.mockRejectedValueOnce(new Error("catalog unavailable"));
    await expect(plugins.catalog(a)).rejects.toThrow("catalog unavailable");
  });
  it("updates the managed package pin without replacing the installation or its approvals", async () => {
    const installed = {
      ...p,
      selector: imageEditorSelector,
      version: "0.9.1+probox.1",
      inventory: {
        ...p.inventory,
        dependencies: [{ name: "image-editor", kind: "none" }],
      },
    };
    const version = "0.9.3+probox.1";
    const inventory = { ...installed.inventory, digest: "new-digest" };
    const update = jest.fn(async ({ data }) => Object.assign(installed, data));
    const upsert = jest.fn();
    let permissions = ["projects.read", "projects.update"];
    const tx = {
      user: {
        findFirst: async () => ({
          workspaceId: "team",
          roleAssignments: [
            {
              role: {
                permissions: permissions.map((permissionKey) => ({
                  permissionKey,
                })),
              },
            },
          ],
        }),
      },
      project: {
        findFirst: async () => ({ id: a.projectId, status: "READY" }),
      },
      $queryRaw: async () => [],
      projectPlugin: {
        count: async () => 1,
        findMany: async () => [installed],
        findFirst: async ({
          where,
        }: {
          where: { id: string; projectId: string };
        }) =>
          where.id === installed.id && where.projectId === a.projectId
            ? installed
            : null,
        update,
      },
      projectPluginMaterialization: {
        findMany: async () => [
          {
            installationId: p.id,
            packagePath: "/profile/cache/0.9.1+probox.1",
          },
        ],
        upsert,
      },
      projectPluginCredential: { findMany: async () => [] },
      proboxAiSession: { updateMany: async () => ({ count: 1 }) },
    };
    const db = {
      ...tx,
      $transaction: (body: (value: typeof tx) => Promise<unknown>) => body(tx),
    };
    const packages = {
      items: async () => [
        {
          pluginId: imageEditorSelector,
          source: { source: "local" },
          installPolicy: "AVAILABLE",
          version: "0.9.1+probox.1",
        },
      ],
      marketplaces: async () => [],
      publishedImageEditor: async () => ({ version, digest: inventory.digest }),
      imageEditorUpdate: jest.fn().mockResolvedValue(inventory),
      install: jest.fn().mockResolvedValue({
        version,
        inventory,
        remote: false,
        packagePath: "/profile/cache/" + version,
      }),
    };
    const worker = new PluginWorker();
    jest.spyOn(worker, "enabled", "get").mockReturnValue(true);
    const plugins = new ProjectPlugins(
      db as unknown as PrismaService,
      worker,
      packages as unknown as PluginPackages,
      new PluginConnections(worker),
    );
    await expect(plugins.catalog(a)).resolves.toEqual([
      expect.objectContaining({
        installationId: p.id,
        version: "0.9.1+probox.1",
        updateVersion: version,
      }),
    ]);
    await expect(plugins.update(other, p.id, version)).rejects.toMatchObject({
      status: 404,
    });
    permissions = ["projects.read"];
    await expect(plugins.update(a, p.id, version)).rejects.toMatchObject({
      status: 403,
    });
    permissions.push("projects.update");
    packages.imageEditorUpdate.mockResolvedValueOnce({
      ...inventory,
      dependencies: [],
    });
    await expect(plugins.update(a, p.id, version)).rejects.toMatchObject({
      response: { code: "PLUGIN_UPDATE_CONNECTIONS_CHANGED" },
    });
    expect(update).not.toHaveBeenCalled();
    await expect(plugins.update(a, p.id, version)).resolves.toEqual({
      version,
    });
    await expect(plugins.update(a, p.id, version)).resolves.toEqual({
      version,
    });
    await expect(
      plugins.update(a, p.id, "0.9.1+probox.1"),
    ).rejects.toMatchObject({ status: 409 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: p.id },
      data: { version, inventory },
    });
    expect(installed.approvals).toEqual(p.approvals);
    expect(packages.install).not.toHaveBeenCalled();
    await expect(
      plugins.session(b, "session", undefined, undefined),
    ).resolves.toMatchObject({
      installs: [expect.objectContaining({ id: p.id, version })],
    });
    expect(packages.install).toHaveBeenCalledWith(
      b,
      imageEditorSelector,
      version,
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          userId: b.userId,
          installationId: p.id,
        }),
      }),
    );
    await expect(plugins.catalog(a)).resolves.toEqual([
      expect.objectContaining({ updateVersion: null }),
    ]);
  });
  it("checks hosted tool callability against the requesting member's runtime", async () => {
    const hosted: Install = {
      ...p,
      approvals: [],
      inventory: {
        ...p.inventory,
        dependencies: [{ name: "hosted", kind: "hosted" }],
      },
    };
    const tx = {
      user: {
        findFirst: async () => ({
          workspaceId: "workspace",
          roleAssignments: [
            { role: { permissions: [{ permissionKey: "projects.read" }] } },
          ],
        }),
      },
      project: {
        findFirst: async () => ({ id: a.projectId, status: "READY" }),
      },
      $queryRaw: async () => [],
      projectPlugin: {
        findMany: async () => [hosted],
        findFirst: async () => hosted,
      },
      projectPluginMaterialization: {
        findMany: async () => [
          { installationId: hosted.id, packagePath: "package" },
        ],
      },
      projectPluginCredential: { findMany: async () => [] },
    };
    const db = {
      ...tx,
      $transaction: (body: (value: typeof tx) => Promise<unknown>) => body(tx),
    };
    const packages = {
      items: async () => [
        { pluginId: p.selector, installed: true, version: p.version },
      ],
      inspect: async () => ({ digest: p.inventory.digest }),
    };
    const worker = {
      call: async (actor: typeof a, method: string) => {
        if (method === "app/installed")
          return {
            apps: [
              {
                id: "hosted",
                enabled: true,
                callable: actor.userId === a.userId,
              },
            ],
          };
        if (method === "app/read")
          return {
            apps: [
              {
                id: "hosted",
                name: "Vendor",
                toolSummaries: [{ name: "lookup", isEnabled: true }],
              },
            ],
            missingAppIds: [],
          };
        throw Error("Unexpected operation");
      },
    };
    const plugins = new ProjectPlugins(
      db as unknown as PrismaService,
      worker as unknown as PluginWorker,
      packages as unknown as PluginPackages,
      new PluginConnections(new PluginWorker()),
    );
    await expect(plugins.capabilities(a, hosted.id)).resolves.toMatchObject({
      hosted: { apps: [{ id: "hosted", enabled: true, callable: true }] },
    });
    await expect(plugins.capabilities(b, hosted.id)).resolves.toMatchObject({
      hosted: { apps: [{ id: "hosted", enabled: true, callable: false }] },
    });
  });
  it("uses the operator's plugin daemon without passing its socket to the worker", () => {
    const socket = "unix:///run/user/1100/docker.sock";
    const previous = process.env.PROBOXAI_PLUGIN_DOCKER_HOST;
    try {
      process.env.PROBOXAI_PLUGIN_DOCKER_HOST = socket;
      const command = new PluginWorker().command(a, ["app-server"]);
      expect(command.env.DOCKER_HOST).toBe(socket);
      expect(command.env.DOCKER_CONTEXT).toBeUndefined();
      expect(command.args.join(" ")).not.toContain("docker.sock");
      expect(command.args).not.toContain("DOCKER_HOST");
    } finally {
      if (previous === undefined)
        delete process.env.PROBOXAI_PLUGIN_DOCKER_HOST;
      else process.env.PROBOXAI_PLUGIN_DOCKER_HOST = previous;
    }
  });
  it("makes a separate native credential volume per owner and per project", () => {
    const worker = new PluginWorker();
    const commands = [a, b, other].map((actor) =>
      worker.command(actor, ["app-server"]),
    );
    for (const [i, actor] of [a, b, other].entries()) {
      expect(commands[i]!.args.join(" ")).toContain(profileId(actor));
      for (const otherActor of [a, b, other].filter((v) => v !== actor))
        expect(commands[i]!.args.join(" ")).not.toContain(
          profileId(otherActor),
        );
      expect(commands[i]!.args).not.toContain("PROBOXAI_PLUGIN_CREDENTIAL_KEY");
    }
  });
  it("keeps secrets out of arguments and applies project-level and individual tool policy", () => {
    const grant = {
      pluginId: p.id,
      dependency: "docs",
      sealed: seal(a, p.id, "docs", { value: "alice-private-value" }),
    };
    const mine = settingsFor(a, [p], [grant], ["stale@other"]);
    expect(Object.values(mine.env)).toEqual(["Bearer alice-private-value"]);
    expect(mine.config.join(" ")).not.toContain("alice-private-value");
    const rendered = mine.config.join(" ");
    for (const value of [
      '"stale@other"={"enabled"=false}',
      '"default_tools_approval_mode"="prompt"',
      '"search"={"approval_mode"="approve"}',
      '"disabled_tools"=["delete"]',
    ])
      expect(rendered).toContain(value);
    const theirs = settingsFor(b, [p], [], []);
    expect(theirs.env).toEqual({});
    expect(theirs.config.join(" ")).toContain('"docs"={"enabled"=false');
  });
  it("mounts the read-only font socket only for authorized Image Editor sessions", () => {
    const dep = { name: "image-editor", kind: "none" as const };
    const editor: Install = {
      ...p,
      selector: imageEditorSelector,
      inventory: { ...p.inventory, dependencies: [dep] },
      approvals: [],
    };
    const config = jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS: "false",
    });
    try {
      expect(managedGoogleFonts(editor)).toBe(false);
      process.env.PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS = "true";
      expect(managedGoogleFonts(editor)).toBe(true);
      expect(managedGoogleFonts(undefined)).toBe(false);
      expect(managedGoogleFonts(p)).toBe(false);
      expect(managedGoogleFonts({ ...editor, inventory: p.inventory })).toBe(
        false,
      );
      for (const tool of [undefined, "font_search"]) {
        expect(
          managedGoogleFonts({
            ...editor,
            approvals: [{ server: dep.name, mode: "deny", tool }],
          }),
        ).toBe(false);
      }
      const worker = new PluginWorker();
      const options = {
        cwd: process.cwd(),
        writable: true,
        imageEditorWorkspace: true,
        imageEditorFonts: true,
      };
      const cmd = worker.command(a, ["app-server"], options);
      expect(cmd.args).toContain(
        "type=volume,source=probox-google-fonts-socket-v1,target=/run/image-editor-fonts,readonly,volume-nocopy",
      );
      expect(cmd.args.join(" ")).not.toMatch(/fonts-cache|--network/);
      expect(() => worker.command(a, ["plugins"], options)).toThrow();
      expect(
        worker
          .command(a, ["app-server"], { ...options, imageEditorFonts: false })
          .args.join(" "),
      ).not.toContain("google-fonts");
    } finally {
      config.restore();
    }
  });
  it("defaults the installed local editor's tools to approve and preserves explicit rules", () => {
    const dep = { name: "image-editor", kind: "none" as const };
    const editor: Install = {
      ...p,
      selector: "image-editor@image-editor-local",
      inventory: { ...p.inventory, dependencies: [dep] },
      approvals: [],
    };
    const mode = (install: Install) =>
      dependencyPolicy([install], install, dep);
    expect(mode(editor).default).toMatchObject({
      mode: "approve",
      sources: [{ scope: "default" }],
    });
    expect(settingsFor(a, [editor], [], []).config.join(" ")).toContain(
      '"default_tools_approval_mode"="approve"',
    );
    expect(
      mode({ ...editor, selector: "image-editor@another-market" }).default.mode,
    ).toBe("prompt");
    expect(
      dependencyPolicy([editor], editor, { ...dep, url: "https://example.com" })
        .default.mode,
    ).toBe("prompt");
    const override = {
      ...editor,
      approvals: [
        { server: dep.name, tool: "export_png", mode: "prompt" as const },
      ],
    };
    expect(mode(override)).toMatchObject({
      default: { mode: "approve" },
      tools: [{ tool: "export_png", mode: "prompt" }],
    });
    for (const policy of ["prompt", "deny"] as const) {
      expect(
        mode({ ...editor, approvals: [{ server: dep.name, mode: policy }] })
          .default.mode,
      ).toBe(policy);
    }
  });
  it("accepts only credential fields declared by the server", () => {
    expect(
      credentialValues(
        { name: "x", kind: "environment", variables: ["VENDOR_TOKEN"] },
        { VENDOR_TOKEN: "value" },
      ),
    ).toEqual({ VENDOR_TOKEN: "value" });
    expect(() =>
      credentialValues(
        { name: "x", kind: "basic" },
        { username: "us:er", password: "p" },
      ),
    ).toThrow();
    expect(() =>
      credentialValues(
        { name: "x", kind: "bearer" },
        { value: "ok", header: "arbitrary" },
      ),
    ).toThrow();
    expect(() =>
      credentialValues(
        { name: "x", kind: "custom_header" },
        { value: "key\r\nextra" },
      ),
    ).toThrow();
  });
  it("preserves the stricter project policy when two packages contribute the same hosted connector", () => {
    const app = { name: "shared", kind: "hosted" as const };
    const first = {
      ...p,
      inventory: { ...p.inventory, dependencies: [app] },
      approvals: [{ server: "shared", mode: "approve" as const }],
    };
    const second = {
      ...first,
      id: "two",
      selector: "other@test",
      approvals: [{ server: "shared", tool: "delete", mode: "deny" as const }],
    };
    // The project rule also applies when only the first package is eligible for this user.
    const config = settingsFor(a, [first], [], [], undefined, [
      first,
      second,
    ]).config.find((v) => v.startsWith("apps="));
    expect(config).toContain('"default_tools_approval_mode"="prompt"');
    expect(config).toContain('"delete"={"enabled"=false}');
    expect(dependencyPolicy([first, second], first, app)).toMatchObject({
      default: {
        mode: "prompt",
        sources: [{ selector: second.selector, scope: "default" }],
      },
      tools: [
        {
          tool: "delete",
          mode: "deny",
          sources: [{ selector: second.selector, scope: "tool" }],
        },
      ],
    });
    const blocked: Install = {
      ...first,
      approvals: [
        { server: "shared", mode: "deny" },
        { server: "shared", tool: "delete", mode: "approve" },
      ],
    };
    expect(dependencyPolicy([blocked], blocked, app).tools[0]).toMatchObject({
      tool: "delete",
      mode: "deny",
      sources: [{ scope: "server" }],
    });
    expect(dependencySetup("hosted", true, true, true).reason).toBe(
      "server_denied",
    );
    expect(dependencySetup("hosted", true, false, true).nextAction).toBe(
      "check_connection",
    );
    expect(dependencySetup("none", false, false, false).reason).toBe(
      "worker_unconfigured",
    );
  });
  it.each([false, true])(
    "binds OAuth to the callback path, initiating principal, installation and one-time receipt (browser %s)",
    async (browser) => {
      const callback = process.env.PROBOXAI_PLUGIN_CALLBACK_URL! + "/vendor";
      const url = new URL("https://vendor.example/authorize");
      url.searchParams.set("state", "opaque-state");
      url.searchParams.set("redirect_uri", callback);
      const stdin = new PassThrough(),
        stdout = new PassThrough(),
        stderr = new PassThrough();
      const proc = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        kill: jest.fn(),
      });
      const native = new PluginConnections({
        launch: () => {
          setImmediate(() => stdout.write(url.href + "\n"));
          return proc;
        },
      } as unknown as PluginWorker);
      try {
        const browserConfig = {
          BROWSER_SESSIONS_ENABLED: "true",
          BROWSER_SESSION_ORIGINS: "https://front.example",
          BROWSER_SESSION_KEY: randomBytes(32).toString("base64url"),
        };
        const restore = new Map(
          Object.keys(browserConfig).map((k) => [k, process.env[k]]),
        );
        Object.assign(process.env, browserConfig);
        let login;
        try {
          await expect(
            native.oauth(
              a,
              p.id,
              "docs",
              { config: [], env: {} },
              undefined,
              "https://unknown.example",
            ),
          ).rejects.toThrow("Unrecognized connection return origin");
          login = await native.oauth(
            a,
            p.id,
            "docs",
            {
              config: [],
              env: {},
            },
            undefined,
            browser ? "https://front.example" : undefined,
          );
        } finally {
          for (const [k, v] of restore)
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        expect(() => native.get(b, login.attemptId)).toThrow();
        expect(() => native.get(other, login.attemptId)).toThrow();
        expect(() =>
          native.receive("wrong", { state: "opaque-state", code: "fixture" }),
        ).toThrow();
        const result = native.receive(
          "vendor",
          {
            state: "opaque-state",
            code: "fixture",
            iss: "https://vendor.example",
          },
          browser,
        );
        if (browser) {
          const destination = new URL(result.returnTo!);
          expect(destination.origin + destination.pathname).toBe(
            "https://front.example/settings/installation/plugins/callback",
          );
          expect(destination.search).toBe("");
          expect(
            Object.fromEntries(new URLSearchParams(destination.hash.slice(1))),
          ).toEqual({
            attemptId: login.attemptId,
            projectId: a.projectId,
            status: "callback_received",
            receipt: result.receipt,
          });
        } else expect(result.returnTo).toBeUndefined();
        expect(() =>
          native.receive("vendor", { state: "opaque-state", code: "fixture" }),
        ).toThrow();
        await expect(
          native.finish(b, login.attemptId, result.receipt!),
        ).rejects.toThrow();
        await expect(
          native.finish(a, login.attemptId, "incorrect"),
        ).rejects.toThrow();
        const read = new Promise<string>((ok) =>
          stdin.once("data", (v) => ok(v.toString())),
        );
        const finished = native.finish(a, login.attemptId, result.receipt!);
        const relayed = new URL((await read).trim());
        expect(relayed.searchParams.get("iss")).toBe("https://vendor.example");
        expect(relayed.searchParams.get("code")).toBe("fixture");
        proc.emit("close", 0);
        await expect(finished).resolves.toMatchObject({ pluginId: p.id });
        await expect(
          native.finish(a, login.attemptId, result.receipt!),
        ).rejects.toThrow();
      } finally {
        native.onModuleDestroy();
      }
    },
  );
  it("admits only the documented project plugin routes to the browser gateway", () => {
    const id = "12345678-1234-4abc-8123-1234567890ab",
      root = "projects/" + id + "/plugins";
    expect(browserProxyAllowed("GET", root + "/catalog")).toBe(true);
    expect(browserProxyAllowed("PUT", root + "/" + id + "/approvals")).toBe(
      true,
    );
    expect(browserProxyAllowed("PUT", root + "/" + id + "/version")).toBe(true);
    expect(
      browserProxyAllowed("POST", root + "/" + id + "/connections/linear"),
    ).toBe(true);
    expect(browserProxyAllowed("PUT", root + "/account/login")).toBe(false);
    expect(browserProxyAllowed("POST", "plugins/oauth/callback")).toBe(false);
  });
});
