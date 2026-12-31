import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os = require("node:os");
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { settingsFor } from "../src/plugins/plugin-settings";
import {
  type Install,
  imageEditorSelector,
  contextSelector,
} from "../src/plugins/plugin-types";
import { version as contextVersion } from "../src/plugins/context/contract";
import { randomUUID } from "node:crypto";
import { workspacePaths } from "../src/library/library-workspace";
import { startVideoBroker, videoSelector } from "../src/plugins/video-broker";
import {
  type LaunchOptions,
  workerInputPath,
} from "../src/plugins/plugin-worker";
import { imageEditorPilotOverride } from "../src/sessions/image-editor-pilot";
import { AppServerSession } from "../src/sessions/app-server-session";
import { ProboxAiRunner } from "../src/sessions/proboxai-runner.service";
import { prepareEditorWorkspace } from "../src/plugins/worker-workspace";
import { WorkerStartupError } from "../src/plugins/worker-startup";

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  execFile: jest.fn(),
  spawn: jest.fn(),
}));
jest.mock("../src/sessions/image-editor-pilot", () => ({
  imageEditorPilotOverride: jest.fn(),
}));
jest.mock("../src/plugins/worker-workspace", () => ({
  prepareEditorWorkspace: jest.fn(),
}));
jest.mock("../src/plugins/video-broker", () => ({
  ...jest.requireActual("../src/plugins/video-broker"),
  startVideoBroker: jest.fn(async () => ({
    volume: "fixture",
    stop: async () => {},
  })),
}));

const spawnMock = jest.mocked(spawn);
const execFileMock = jest.mocked(execFile);
const editorOverrideMock = jest.mocked(imageEditorPilotOverride);

describe("ProboxAiRunner hash chain", () => {
  it("binds each frame to its predecessor", () => {
    const first = ProboxAiRunner.hash('{"type":"thread.started"}');
    const second = ProboxAiRunner.hash('{"type":"turn.started"}', first);

    expect(first).toHaveLength(64);
    expect(second).toHaveLength(64);
    expect(second).not.toEqual(ProboxAiRunner.hash('{"type":"turn.started"}'));
  });
});

describe("ProboxAiRunner managed-session environment", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ["file", "https://api.openai.com/v1"],
    ["ephemeral", "https://unexpected.example/v1"],
    [undefined, undefined],
  ])(
    "withholds the key on an unverified worker (%s, %s)",
    async (store, url) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill: jest.fn(),
      });
      const requests: string[] = [];
      child.stdin.on("data", (chunk: Buffer) => {
        requests.push(chunk.toString());
        const { id } = JSON.parse(chunk.toString());
        if (id)
          child.stdout.write(
            JSON.stringify({
              id,
              result: {
                config: {
                  cli_auth_credentials_store: store,
                  openai_base_url: url,
                },
              },
            }) + "\n",
          );
      });
      const session = new AppServerSession(
        child as never,
        {
          sessionId: "test",
          providerId: "openai",
          cwd: "/workspace",
          sandbox: "read-only",
          prompt: "test",
        },
        async () => {},
        async (item) => item,
      );
      await expect(session.run("fixture-key")).rejects.toThrow(
        "Cannot verify private OpenAI",
      );
      expect(requests.join("")).not.toMatch(
        /fixture-key|account\/login|thread\/start/,
      );
      expect(child.kill).toHaveBeenCalled();
      child.stdout.end();
    },
  );

  it("forwards provider credentials while retaining the credential allowlist", () => {
    jest.replaceProperty(process, "env", {
      NODE_ENV: "test",
      PATH: "/test/bin",
      HOME: "/test/home",
      USERPROFILE: "C:\\test\\home",
      PROBOXAI_RUNNER_TOKEN: "runner-test-token",
      CODEX_PROVIDER_CATALOG: join(os.tmpdir(), "models.json"),
      PROBOXAI_CODEX_BIN: "/test/custom-codex",
      OPENAI_API_KEY: "private-test-key",
      ANTHROPIC_API_KEY: "anthropic-test-key",
      GEMINI_API_KEY: "gemini-test-key",
      AWS_ACCESS_KEY_ID: "aws-access-key",
      AWS_SECRET_ACCESS_KEY: "aws-secret-key",
      AWS_REGION: "us-east-1",
      DATABASE_URL: "postgresql://must-not-be-forwarded",
      JWT_SECRET: "must-not-be-forwarded",
    });
    const runner = new ProboxAiRunner({} as never);
    const safeEnvironment = (
      runner as unknown as { safeEnvironment(): NodeJS.ProcessEnv }
    ).safeEnvironment();

    expect(safeEnvironment).toEqual({
      NODE_ENV: "test",
      PATH: "/test/bin",
      HOME: "/test/home",
      USERPROFILE: "C:\\test\\home",
      PROBOXAI_RUNNER_TOKEN: "runner-test-token",
      CODEX_PROVIDER_CATALOG: join(os.tmpdir(), "models.json"),
      PROBOXAI_CODEX_BIN: "/test/custom-codex",
      ANTHROPIC_API_KEY: "anthropic-test-key",
      GEMINI_API_KEY: "gemini-test-key",
      AWS_ACCESS_KEY_ID: "aws-access-key",
      AWS_SECRET_ACCESS_KEY: "aws-secret-key",
      AWS_SESSION_TOKEN: undefined,
      AWS_PROFILE: undefined,
      AWS_REGION: "us-east-1",
      AWS_DEFAULT_REGION: undefined,
    });
  });
});

describe("ProboxAiRunner start", () => {
  const archiveDirectories: string[] = [];
  const previousArchiveDirectory = process.env.PROBOXAI_ARCHIVE_DIR;
  it("does not start a process when authority changes during asynchronous workspace setup", async () => {
    const cwd = "/opt/apps/project";
    let authorized = true;
    const runner = new ProboxAiRunner({
      assertAllowedPath: jest.fn(),
      executionDirectory: async () => {
        authorized = false;
        return { valid: true, normalizedPath: cwd };
      },
    } as never);
    const result = await runner.start(
      {
        sessionId: "revoked-before-launch",
        turnId: "turn",
        cwd,
        sandbox: "workspace-write",
        prompt: "No live invocation",
        providerId: "openai",
        archiveToDatabase: true,
        beforeSpawn: async () => authorized,
      },
      jest.fn(),
    );
    expect(result).toBe(-1);
    expect(spawnMock).not.toHaveBeenCalled();
  });
  it("refuses invalid directory at the final spawn boundary without starting a child", async () => {
    spawnMock.mockClear();
    const paths = {
      assertAllowedPath: jest.fn(),
      executionDirectory: jest.fn().mockResolvedValue({
        valid: false,
        normalizedPath: null,
        reason: "NOT_FOUND",
      }),
    };
    const runner = new ProboxAiRunner(paths as never);
    const beforeSpawn = jest.fn().mockResolvedValue(true);
    await expect(
      runner.start(
        {
          sessionId: "invalid-directory",
          turnId: "turn",
          cwd: "/opt/apps/missing",
          sandbox: "read-only",
          prompt: "No live invocation",
          providerId: "openai",
          beforeSpawn,
        },
        jest.fn(),
      ),
    ).rejects.toThrow("Runner working directory is unavailable");
    expect(beforeSpawn).toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(runner.stopObservation("invalid-directory", "turn")).toBe(
      "NOT_STARTED",
    );
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    editorOverrideMock.mockReset();
    const archiveDirectory = await mkdtemp(
      join(os.tmpdir(), "proboxai-runner-"),
    );
    archiveDirectories.push(archiveDirectory);
    process.env.PROBOXAI_ARCHIVE_DIR = archiveDirectory;
    execFileMock.mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1) as (
        error: Error | null,
        stdout: Buffer,
        stderr: Buffer,
      ) => void;
      callback(null, Buffer.alloc(0), Buffer.alloc(0));
      return undefined;
    }) as unknown as typeof execFile);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (previousArchiveDirectory === undefined)
      delete process.env.PROBOXAI_ARCHIVE_DIR;
    else process.env.PROBOXAI_ARCHIVE_DIR = previousArchiveDirectory;
    await Promise.all(
      archiveDirectories.map((directory) => rm(directory, { recursive: true })),
    );
  });

  it.each([videoSelector, imageEditorSelector])(
    "checks pinned inputs before launching a managed %s turn",
    async (selector) => {
      const home = process.env.PROBOXAI_ARCHIVE_DIR!;
      jest.spyOn(os, "homedir").mockReturnValue(home);
      const catalog = join(home, "models.json");
      await writeFile(catalog, '{"models":[]}');
      jest.replaceProperty(process, "env", {
        ...process.env,
        CODEX_PROVIDER_CATALOG: catalog,
        PROBOXAI_MANAGED_WORKSPACE_ROOT: join(home, "managed"),
        PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(home, "engineering"),
      });
      const key = randomUUID();
      const { work, inputs } = workspacePaths(key);
      const actor = { projectId: randomUUID(), userId: randomUUID() };
      const worker = { command: jest.fn() };
      const plugins = {
        worker,
        session: async () => ({
          installs: [{ selector }],
          settings: { env: {}, config: [] },
        }),
      };
      const runner = new ProboxAiRunner({} as never, plugins as never);
      const sessionId = randomUUID();
      jest
        .mocked(prepareEditorWorkspace)
        .mockRejectedValueOnce(new Error("INPUT_PERMISSION_DENIED"));
      await expect(
        runner.start(
          {
            sessionId,
            turnId: "turn",
            cwd: work,
            managedWorkspaceId: key,
            archiveToDatabase: true,
            pluginActor: actor,
            providerId: "openai",
            sandbox: "workspace-write",
            prompt: "Use the attached file",
          },
          jest.fn(),
        ),
      ).rejects.toThrow("INPUT_PERMISSION_DENIED");
      expect(prepareEditorWorkspace).toHaveBeenCalledWith(
        worker,
        actor,
        work,
        true,
        expect.any(String),
        { managedInputs: inputs },
      );
      expect(startVideoBroker).not.toHaveBeenCalled();
      expect(worker.command).not.toHaveBeenCalled();
      expect(runner.stopObservation(sessionId, "turn")).toBe("NOT_STARTED");
    },
  );

  it("classifies the Docker process limit even when stdout closes before the daemon diagnostic", async () => {
    const home = process.env.PROBOXAI_ARCHIVE_DIR!;
    jest.spyOn(os, "homedir").mockReturnValue(home);
    const catalog = join(home, "models.json");
    await writeFile(catalog, '{"models":[]}');
    jest.replaceProperty(process, "env", {
      ...process.env,
      CODEX_PROVIDER_CATALOG: catalog,
      PROBOXAI_MANAGED_WORKSPACE_ROOT: join(home, "managed"),
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(home, "engineering"),
    });
    const key = randomUUID();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: jest.fn(),
    });
    spawnMock.mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.end();
        setImmediate(() => {
          child.stderr.write(
            "docker: Error response from daemon: failed to create task for container: failed to create shim task: ",
          );
          child.stderr.end(
            "OCI runtime create failed: runc create failed: unable to start container process: fork/exec /private/process: resource temporarily unavailable\n",
          );
          child.emit("close", 125, null);
        });
      });
      return child as never;
    });
    const plugins = {
      worker: {
        command: () => ({ bin: "docker", args: [], container: "fixture" }),
        stopContainer: jest.fn(),
      },
      session: async () => ({
        installs: [
          { selector: imageEditorSelector, inventory: { dependencies: [] } },
        ],
        settings: { config: [], env: {} },
      }),
    };
    const runner = new ProboxAiRunner({} as never, plugins as never);
    const save = jest.fn();
    const sessionId = randomUUID();
    const result = runner.start(
      {
        sessionId,
        turnId: "turn",
        cwd: workspacePaths(key).work,
        managedWorkspaceId: key,
        archiveToDatabase: true,
        pluginActor: { projectId: randomUUID(), userId: randomUUID() },
        providerId: "openai",
        sandbox: "workspace-write",
        prompt: "Use Image Editor",
      },
      save,
    );
    await expect(result).rejects.toBeInstanceOf(WorkerStartupError);
    await expect(result).rejects.toMatchObject({
      code: "MEDIA_WORKER_PROCESS_LIMIT",
      message: "Codex plugin worker unavailable",
    });
    expect(save).not.toHaveBeenCalled();
    expect(runner.stopObservation(sessionId, "turn")).toBe(
      "LOCAL_EXIT_OBSERVED",
    );
  });

  it("checks a separate legacy Video broker identity before starting a gateway turn", async () => {
    const image = "fixture/gateway@sha256:" + "1".repeat(64);
    const network = "employee-fixture";
    const home = process.env.PROBOXAI_ARCHIVE_DIR!;
    jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_EMPLOYEE_SESSION_IMAGE: image,
      PROBOXAI_EMPLOYEE_SESSION_NETWORK: network,
      PROBOXAI_EMPLOYEE_SESSION_GATEWAY: "https://gateway.invalid/v1",
      PROBOXAI_EMPLOYEE_SESSION_MODEL: "model",
      PROBOXAI_PLUGIN_IMAGE: "sha256:" + "2".repeat(64),
      PROBOXAI_MANAGED_WORKSPACE_ROOT: join(home, "managed"),
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(home, "engineering"),
    });
    const key = randomUUID(),
      sessionId = randomUUID();
    const { work, inputs } = workspacePaths(key);
    const worker = { command: jest.fn() };
    const runner = new ProboxAiRunner({} as never, { worker } as never);
    const install = {
      selector: videoSelector,
      approvals: [],
    } as unknown as Install;
    jest
      .mocked(prepareEditorWorkspace)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("INPUT_PERMISSION_DENIED"));
    await expect(
      runner.start(
        {
          sessionId,
          turnId: "turn",
          cwd: work,
          managedWorkspaceId: key,
          archiveToDatabase: true,
          beforeSpawn: async () => true,
          employeeExecution: true,
          employeeTool: {
            tool: "video",
            actor: { projectId: randomUUID(), userId: randomUUID() },
            install,
            disabled: [],
          },
          providerId: "openai",
          model: "model",
          permissionMode: "ask-for-approval",
          sandbox: "workspace-write",
          prompt: "Use the attached file",
        },
        jest.fn(),
      ),
    ).rejects.toThrow("INPUT_PERMISSION_DENIED");
    expect(
      jest.mocked(prepareEditorWorkspace).mock.calls.map((call) => call[5]),
    ).toEqual([
      {
        employee: expect.objectContaining({ image, network }),
        managedInputs: inputs,
      },
      { managedInputs: inputs },
    ]);
    expect(startVideoBroker).not.toHaveBeenCalled();
    expect(worker.command).not.toHaveBeenCalled();
  });

  it("reports a managed Video broker fork failure after cleaning up its container and socket volume", async () => {
    jest.replaceProperty(process, "env", {
      PROBOXAI_PLUGIN_IMAGE: "fixture",
      PROBOXAI_VIDEO_DATABASE_URL: "fixture",
    });
    const { startVideoBroker } = jest.requireActual<
      typeof import("../src/plugins/video-broker")
    >("../src/plugins/video-broker");
    const commands: string[][] = [];
    execFileMock.mockImplementation(((...args: unknown[]) => {
      const command = args[1] as string[];
      commands.push(command);
      const done = args.at(-1) as (error: Error | null) => void;
      if (command[0] !== "run") return done(null);
      done(
        Object.assign(new Error("private diagnostic"), {
          code: 125,
          stderr:
            "docker: Error response from daemon: failed to create task for container: runc create failed: fork/exec /private: resource temporarily unavailable",
          stdout: "",
        }),
      );
    }) as unknown as typeof execFile);
    await expect(
      startVideoBroker(
        { projectId: "project", userId: "owner" },
        "session",
        { approvals: [] } as unknown as Install,
        "/workspace",
        true,
        "/managed/inputs",
      ),
    ).rejects.toMatchObject({ code: "MEDIA_WORKER_PROCESS_LIMIT" });
    expect(commands.map((c) => c.slice(0, 2))).toEqual([
      ["volume", "create"],
      ["run", "-d"],
      ["rm", "-f"],
      ["volume", "rm"],
    ]);
    expect(commands[3]!.at(-1)).toBe(commands[0]!.at(-1));
  });

  it("keeps the Video broker available for the entire configured run", async () => {
    jest.replaceProperty(process, "env", {
      PROBOXAI_PLUGIN_IMAGE: "fixture",
      PROBOXAI_VIDEO_DATABASE_URL: "fixture",
      PROBOXAI_SESSION_MAX_MINUTES: "360",
    });
    const { startVideoBroker } = jest.requireActual<
      typeof import("../src/plugins/video-broker")
    >("../src/plugins/video-broker");
    const broker = await startVideoBroker(
      { projectId: "project", userId: "owner" },
      "session",
      { approvals: [] } as unknown as Install,
      "/workspace",
      true,
      "/managed/inputs",
    );
    const launch = execFileMock.mock.calls.find(
      ([, args]) => Array.isArray(args) && args[0] === "run",
    );
    expect(launch?.[1]).toContain("365m");
    expect(launch?.[1]).toContain(
      "type=bind,source=/managed/inputs,target=/workspace/inputs,readonly",
    );
    await broker.stop();
  });

  it("binds the Context socket only to the leased project turn and cleans up before a failed spawn", async () => {
    const home = process.env.PROBOXAI_ARCHIVE_DIR!;
    jest.spyOn(os, "homedir").mockReturnValue(home);
    const catalog = join(home, "models.json");
    await writeFile(catalog, '{"models":[]}');
    jest.replaceProperty(process, "env", {
      ...process.env,
      CODEX_PROVIDER_CATALOG: catalog,
    });
    const cwd = join(home, "project"),
      actor = { projectId: "delivery", userId: "owner" };
    const install: Install = {
      id: "context",
      selector: contextSelector,
      version: contextVersion,
      approvals: [],
      inventory: {
        digest: "",
        description: null,
        skills: [],
        hooks: [],
        apps: [],
        appTemplates: [],
        scheduledTasks: [],
        onboardingSkill: null,
        dependencies: [{ name: "proboxai", kind: "none" }],
      },
    };
    const stop = jest.fn();
    const open = jest.fn(async () => ({ path: "test-socket", stop }));
    const command = jest.fn(
      (_actor: unknown, _args: string[], _options: LaunchOptions) => {
        throw new Error("Stop before spawn");
      },
    );
    const runner = new ProboxAiRunner(
      {
        assertAllowedPath: jest.fn(),
        executionDirectory: async () => ({ valid: true, normalizedPath: cwd }),
      } as never,
      {
        session: async () => ({
          installs: [install],
          settings: settingsFor(actor, [install], [], []),
        }),
        worker: { command },
      } as never,
      { open } as never,
    );
    const input = {
      sessionId: "session",
      turnId: "turn",
      runOwner: "lease",
      cwd,
      sandbox: "read-only" as const,
      archiveToDatabase: true,
      prompt: "Search Spaces",
      providerId: "fixture",
      pluginActor: actor,
    };
    await expect(runner.start(input, jest.fn())).rejects.toThrow(
      "Stop before spawn",
    );
    expect(open).toHaveBeenCalledWith(
      {
        ...actor,
        sessionId: "session",
        turnId: "turn",
        runOwner: "lease",
        installationId: "context",
      },
      install,
    );
    expect(command.mock.calls[0]![2]).toMatchObject({
      contextSocket: "test-socket",
      writable: false,
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    ["openai", "synthetic-key", "ephemeral"],
    ["openai", "", "file"],
    ["deepmind", "synthetic-key", "file"],
  ] as const)(
    "uses the right Codex login store for %s with both media plugins (case %#)",
    async (providerId, key, store) => {
      const home = process.env.PROBOXAI_ARCHIVE_DIR!;
      jest.spyOn(os, "homedir").mockReturnValue(home);
      const catalog = join(home, "media-models.json");
      await writeFile(catalog, '{"schemaVersion":1,"models":[]}');
      jest.replaceProperty(process, "env", {
        ...process.env,
        CODEX_PROVIDER_CATALOG: catalog,
        OPENAI_API_KEY: key,
        PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS: "true",
      });
      const actor = { projectId: "marketing", userId: "tester" };
      const installs: Install[] = [imageEditorSelector, videoSelector].map(
        (selector) => ({
          id: selector,
          selector,
          version: "test",
          approvals: [],
          inventory: {
            digest: "",
            description: null,
            skills: [],
            hooks: [],
            apps: [],
            appTemplates: [],
            scheduledTasks: [],
            onboardingSkill: null,
            dependencies: [{ name: selector.split("@")[0]!, kind: "none" }],
          },
        }),
      );
      const settings = settingsFor(
        actor,
        installs,
        [],
        installs.map((p) => p.selector),
      );
      const command = jest.fn(
        (_actor: unknown, _args: string[], _options: LaunchOptions) => {
          throw new Error("Captured worker launch");
        },
      );
      const cwd = "/opt/apps/Marketing";
      const runner = new ProboxAiRunner(
        {
          assertAllowedPath: jest.fn(),
          executionDirectory: async () => ({
            valid: true,
            normalizedPath: cwd,
          }),
        } as never,
        {
          session: async () => ({ installs, settings }),
          worker: { command },
        } as never,
      );
      await expect(
        runner.start(
          {
            sessionId: "media-test",
            cwd,
            sandbox: "workspace-write",
            archiveToDatabase: true,
            prompt: "Use Image Editor and the Video Plugin.",
            providerId,
            pluginActor: actor,
          },
          jest.fn(),
        ),
      ).rejects.toThrow("Captured worker launch");
      const [, args, options] = command.mock.calls[0]!;
      expect(
        args.filter((v) => v.startsWith("cli_auth_credentials_store=")),
      ).toEqual(['cli_auth_credentials_store="' + store + '"']);
      expect(args).toContain('mcp_oauth_credentials_store="file"');
      expect(settings.config).toContain('cli_auth_credentials_store="file"');
      expect(args.join(" ")).not.toContain("synthetic-key");
      expect(options.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(options.imageEditorWorkspace).toBe(true);
      expect(options.imageEditorFonts).toBe(true);
      expect(options.videoSocket).toBe("fixture");
    },
  );

  it.each([
    ["read-only", undefined, false, false, false],
    ["workspace-write", undefined, true, false, true],
    ["workspace-write", "plan", false, false, true],
    ["workspace-write", undefined, true, true, false],
    ["workspace-write", undefined, true, true, true],
  ] as const)(
    "prepares the installed editor (sandbox=%s mode=%s writable=%s preparationFails=%s selected=%s)",
    async (sandbox, mode, writable, preparationFails, selected) => {
      const home = process.env.PROBOXAI_ARCHIVE_DIR!;
      const catalog = join(home, "provider-models.json");
      const catalogContents = '{"schemaVersion":1,"models":[]}';
      await writeFile(catalog, catalogContents, { mode: 0o600 });
      jest.spyOn(os, "homedir").mockReturnValue(home);
      jest.replaceProperty(process, "env", {
        ...process.env,
        CODEX_PROVIDER_CATALOG: catalog,
        OPENAI_API_KEY: "fixture-project-key",
      });
      const cwd = "/opt/apps/editor-test";
      const actor = { projectId: "editor-project", userId: "member" };
      const paths = {
        assertAllowedPath: jest.fn(),
        executionDirectory: async () => ({ valid: true, normalizedPath: cwd }),
      };
      let staged: string | undefined;
      jest
        .mocked(prepareEditorWorkspace)
        .mockImplementationOnce(async (_worker, _actor, _cwd, _write, file) => {
          staged = file;
          if (preparationFails) throw new Error("Worker access denied");
        });
      const command = jest.fn(
        (_actor: unknown, args: string[], settings: LaunchOptions) => {
          expect(args).toContain('model_provider="openai"');
          expect(args).toContain('cli_auth_credentials_store="ephemeral"');
          expect(args).toContain('openai_base_url="https://api.openai.com/v1"');
          expect(args.join(" ")).not.toContain("fixture-project-key");
          expect(settings.env).not.toHaveProperty("OPENAI_API_KEY");
          staged = settings.mounts?.[0];
          expect(staged).toBeDefined();
          expect(staged).not.toBe(catalog);
          expect(readFileSync(staged!, "utf8")).toBe(catalogContents);
          expect(settings.env?.CODEX_PROVIDER_CATALOG).toBe(
            workerInputPath(staged!),
          );
          if (process.platform !== "win32") {
            expect(statSync(staged!).mode & 0o777).toBe(0o644);
            expect(statSync(dirname(staged!)).mode & 0o777).toBe(0o700);
            expect(statSync(catalog).mode & 0o777).toBe(0o600);
          }
          throw new Error("Reached worker launch");
        },
      );
      const plugins = {
        session: async () => ({
          installs: [{ selector: "image-editor@image-editor-local" }],
          settings: { config: [], env: {} },
        }),
        worker: { command },
      };
      const runner = new ProboxAiRunner(paths as never, plugins as never);
      const onEvent = jest.fn();
      await expect(
        runner.start(
          {
            sessionId: "editor-session",
            archiveToDatabase: true,
            cwd,
            sandbox,
            mode,
            prompt: selected ? "Use Image Editor" : "Inspect the project",
            providerId: "openai",
            pluginActor: actor,
            imageEditorActor: actor,
          },
          onEvent,
        ),
      ).rejects.toThrow(
        preparationFails && selected
          ? "Worker access denied"
          : "Reached worker launch",
      );
      await expect(access(dirname(staged!))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(readFileSync(catalog, "utf8")).toBe(catalogContents);
      expect(editorOverrideMock).not.toHaveBeenCalled();
      expect(prepareEditorWorkspace).toHaveBeenCalledWith(
        plugins.worker,
        actor,
        cwd,
        writable,
        staged,
        undefined,
      );
      if (preparationFails && selected) {
        expect(command).not.toHaveBeenCalled();
        return;
      }
      if (preparationFails)
        expect(onEvent).toHaveBeenCalledWith(
          expect.objectContaining({ type: "runner.stderr" }),
        );
      expect(command).toHaveBeenCalledWith(
        actor,
        expect.any(Array),
        expect.objectContaining({
          cwd,
          writable,
          imageEditorWorkspace: true,
        }),
      );
    },
  );

  it.each([
    { threadId: undefined, editor: false, goal: false, key: "" },
    { threadId: "thread-123", editor: false, goal: false, key: "   " },
    { threadId: undefined, editor: false, goal: false, key: "fixture-key" },
    { threadId: "thread-123", editor: false, goal: false, key: "fixture-key" },
    {
      threadId: undefined,
      editor: false,
      goal: false,
      key: "fixture-key",
      provider: "deepmind",
    },
    { threadId: undefined, editor: true, goal: false },
    { threadId: "thread-123", editor: true, goal: false },
    { threadId: "thread-123", editor: true, goal: true },
  ])(
    "starts/resumes Codex through stdio (thread=$threadId, editor=$editor, goal=$goal, case $#)",
    async ({ threadId, editor, goal, key = "", provider = "openai" }) => {
      jest.replaceProperty(process, "env", {
        ...process.env,
        OPENAI_API_KEY: key,
      });
      const useKey = provider === "openai" && !!key.trim();
      const model =
        provider === "deepmind" ? "gemini-4-carbon" : "gpt-6.3-astra";
      const override =
        'mcp_servers.image-editor={command="/usr/bin/bwrap",required=true}';
      if (editor) editorOverrideMock.mockResolvedValue(override);
      const sandbox = editor ? "workspace-write" : "read-only";
      const actor = { projectId: "pilot-project", userId: "approved-actor" };
      const stdin = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stderr: new PassThrough(),
        stdout: new PassThrough(),
      });
      const frames: Record<string, any>[] = [];
      const frame = (value: unknown) =>
        child.stdout.write(JSON.stringify(value) + "\n");
      stdin.on("data", (chunk: Buffer) => {
        const request = JSON.parse(chunk.toString()) as Record<string, any>;
        frames.push(request);
        if (!request.id) return;
        if (request.method === "initialize") {
          frame({
            id: request.id,
            result: { userAgent: "proboxai/0.179.0 (fixture)" },
          });
          return;
        }
        if (request.method === "config/read") {
          frame({
            id: request.id,
            result: {
              config: {
                cli_auth_credentials_store: "ephemeral",
                openai_base_url: "https://api.openai.com/v1",
              },
            },
          });
          return;
        }
        if (request.method === "account/login/start") {
          frame({ id: request.id, result: { type: "apiKey" } });
          return;
        }
        const id = threadId ?? "new-thread";
        const settingGoal = request.method === "thread/goal/set";
        const result = settingGoal
          ? { goal: { objective: request.params.objective, status: "active" } }
          : request.method.startsWith("thread/")
            ? { thread: { id } }
            : request.method === "turn/start"
              ? { turn: { id: "turn" } }
              : {};
        frame({ id: request.id, result });
        if (request.method === "turn/start" || settingGoal) {
          frame({
            method: "turn/started",
            params: { threadId: id, turn: { id: "turn" } },
          });
          if (settingGoal) {
            frame({
              method: "thread/goal/updated",
              params: {
                threadId: id,
                goal: {
                  objective: request.params.objective,
                  status: "complete",
                },
              },
            });
          }
          frame({
            method: "turn/completed",
            params: { threadId: id, turn: { id: "turn", status: "completed" } },
          });
        }
      });
      stdin.once("finish", () => {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      spawnMock.mockReturnValue(child as never);
      const paths = {
        assertAllowedPath: jest.fn(),
        executionDirectory: jest.fn(async (cwd: string) => ({
          valid: true,
          normalizedPath: cwd,
          reason: null,
        })),
      };
      const runner = new ProboxAiRunner(paths as never);
      const closeListenerReady = new Promise<void>((resolve) => {
        const onNewListener = (event: string | symbol) => {
          if (event !== "close") return;
          child.off("newListener", onNewListener);
          resolve();
        };
        child.on("newListener", onNewListener);
      });

      const events: unknown[] = [];
      const start = runner.start(
        {
          sessionId: "session-1",
          cwd: "/opt/marketing/Brandbook_E2E",
          sandbox,
          model,
          providerId: provider,
          reasoningEffort: "high",
          prompt: "Create the brandbook.",
          ...(goal ? { mode: "goal" as const } : {}),
          threadId,
          imageEditorActor: actor,
        },
        async (event) => {
          events.push(event);
        },
      );
      await closeListenerReady;
      await expect(start).resolves.toBe(0);
      expect(editorOverrideMock).toHaveBeenCalledWith(
        expect.objectContaining({ sandbox, imageEditorActor: actor }),
      );
      expect(spawnMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([
          "app-server",
          "--listen",
          "stdio://",
          'model_provider="' + provider + '"',
          "tools.update_plan.enabled=true",
          ...(editor ? [override] : []),
        ]),
        expect.objectContaining({ shell: false }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn.started",
          payload: expect.objectContaining({ providerId: provider }),
        }),
      );
      const login = frames.filter((f) => f.method === "account/login/start");
      expect(spawnMock.mock.calls[0]?.[2]?.env?.PROBOXAI_CODEX_BIN).toBe(
        process.env.PROBOXAI_CODEX_BIN,
      );
      expect(login).toHaveLength(useKey ? 1 : 0);
      if (useKey) {
        expect(frames.slice(2, 5).map((f) => f.method)).toEqual([
          "config/read",
          "account/login/start",
          threadId ? "thread/resume" : "thread/start",
        ]);
        expect(login[0]!.params).toEqual({ type: "apiKey", apiKey: key });
      }
      expect(
        JSON.stringify([
          frames.filter((f) => !login.includes(f)),
          events,
          spawnMock.mock.calls[0]?.[1],
        ]),
      ).not.toContain("fixture-key");
      expect(spawnMock.mock.calls[0]?.[2]?.env).not.toHaveProperty(
        "OPENAI_API_KEY",
      );
      expect(
        frames.find(
          (frame) =>
            frame.method === (threadId ? "thread/resume" : "thread/start"),
        )?.params,
      ).toMatchObject({
        sandbox,
        cwd: "/opt/marketing/Brandbook_E2E",
        model,
        modelProvider: provider,
        ...(threadId ? { threadId } : {}),
      });
      if (goal) {
        expect(
          frames.find((frame) => frame.method === "thread/goal/set")?.params,
        ).toMatchObject({
          threadId,
          objective: "Create the brandbook.",
          origin: "user",
        });
        expect(frames.some((frame) => frame.method === "turn/start")).toBe(
          false,
        );
        return;
      }
      expect(
        frames.find((frame) => frame.method === "turn/start")?.params,
      ).toMatchObject({
        effort: "high",
        input: [
          {
            type: "text",
            text: editor
              ? expect.stringMatching(
                  /Register \/workspace[\s\S]*Create the brandbook\.$/,
                )
              : "Create the brandbook.",
          },
        ],
      });
    },
  );
  it("does not treat rejection or a kill signal as observed close", async () => {
    const killGroup = jest.spyOn(process, "kill").mockReturnValue(true);
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      stdout: new PassThrough(),
      kill: jest.fn().mockReturnValue(true),
    });
    spawnMock.mockReturnValue(child as never);
    const runner = new ProboxAiRunner({
      assertAllowedPath: jest.fn(),
      executionDirectory: jest.fn(async (cwd: string) => ({
        valid: true,
        normalizedPath: cwd,
        reason: null,
      })),
    } as never);
    const start = runner.start(
      {
        sessionId: "observed",
        turnId: "old",
        cwd: "/opt/project",
        sandbox: "read-only",
        providerId: "openai",
        prompt: "Controlled",
      },
      jest.fn(),
    );
    await new Promise<void>((resolve) =>
      child.once("newListener", () => resolve()),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.stdout.end();
    child.stderr.end();
    child.emit("error", new Error("Synthetic runner failure"));
    await expect(start).rejects.toThrow("Synthetic runner failure");
    expect(runner.stopObservation("observed", "old")).toBe("STOP_UNCONFIRMED");
    expect(runner.interrupt("observed", "new")).toBe(false);
    expect(runner.interrupt("observed", "old")).toBe(false);
    child.emit("close", 1);
    expect(runner.stopObservation("observed", "old")).toBe(
      "LOCAL_EXIT_OBSERVED",
    );
    expect(runner.interrupt("observed", "old")).toBe(false);
    killGroup.mockRestore();
  });
});
