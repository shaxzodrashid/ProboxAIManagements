import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os = require("node:os");
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type LaunchOptions,
  workerInputPath,
} from "../src/plugins/plugin-worker";
import { imageEditorPilotOverride } from "../src/sessions/image-editor-pilot";
import { ProboxAiRunner } from "../src/sessions/proboxai-runner.service";
import { prepareEditorWorkspace } from "../src/plugins/worker-workspace";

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

  it("forwards provider credentials while retaining the credential allowlist", () => {
    jest.replaceProperty(process, "env", {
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
        (_actor: unknown, _args: string[], settings: LaunchOptions) => {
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
    { threadId: undefined, editor: false, goal: false },
    { threadId: "thread-123", editor: false, goal: false },
    { threadId: undefined, editor: true, goal: false },
    { threadId: "thread-123", editor: true, goal: false },
    { threadId: "thread-123", editor: true, goal: true },
  ])(
    "starts/resumes Codex through stdio (thread=$threadId, editor=$editor, goal=$goal)",
    async ({ threadId, editor, goal }) => {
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

      const start = runner.start(
        {
          sessionId: "session-1",
          cwd: "/opt/marketing/Brandbook_E2E",
          sandbox,
          model: "gpt-5.4",
          providerId: "openai",
          reasoningEffort: "high",
          prompt: "Create the brandbook.",
          ...(goal ? { mode: "goal" as const } : {}),
          threadId,
          imageEditorActor: actor,
        },
        jest.fn(),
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
          'model_provider="openai"',
          "tools.update_plan.enabled=true",
          ...(editor ? [override] : []),
        ]),
        expect.objectContaining({ shell: false }),
      );
      expect(
        frames.find(
          (frame) =>
            frame.method === (threadId ? "thread/resume" : "thread/start"),
        )?.params,
      ).toMatchObject({
        sandbox,
        cwd: "/opt/marketing/Brandbook_E2E",
        model: "gpt-5.4",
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
