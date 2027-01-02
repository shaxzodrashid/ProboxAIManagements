import { Injectable, OnModuleDestroy, Optional } from "@nestjs/common";
import { startVideoBroker, videoSelector } from "../plugins/video-broker";
import { managedGoogleFonts } from "../plugins/plugin-settings";
import { ProjectPlugins } from "../plugins/project-plugins.service";
import { ContextBroker } from "../plugins/context/broker";
import { contextPolicy } from "../plugins/context/contract";
import { contextSelector } from "../plugins/plugin-types";
import {
  employeeToolConfig,
  type Delegation,
} from "../employees/employee-tools";
import { employeeExecutor } from "../employees/employee-session-policy";
import type { ProjectChange } from "../employees/employee-project-files";
import type { ProjectCheck } from "../employees/employee-project-check";
import {
  runImageSession,
  type ImageAssignment,
} from "../employees/employee-image-session";
import {
  configArgs,
  workerDirectory,
  workerInputPath,
  type ProcessCommand,
} from "../plugins/plugin-worker";
import { stageWorkerInput } from "../plugins/worker-input";
import { workspacePaths } from "../library/library-workspace";
import { prepareEditorWorkspace } from "../plugins/worker-workspace";
import { observeWorkerStartup, spawnFailure } from "../plugins/worker-startup";
import type { PluginActor } from "../plugins/plugin-types";
import {
  ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, appendFile, realpath, open } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import {
  isWithin,
  WorkspacePathPolicy,
} from "../storage/workspace-path-policy.service";
import { archiveRunnerEvent, historyText } from "./session-history";
import { AppServerSession } from "./app-server-session";
import type { InputModality } from "./model-input";
import { sessionCodexBundle } from "./codex-runtime";
import { catalogFilePath } from "./model-catalog.service";
import {
  imageEditorPilotOverride,
  type ImageEditorPilotActor,
} from "./image-editor-pilot";
import {
  ImageEditorStartupError,
  imageEditorSelector,
  requestsImageEditor,
} from "./image-editor-readiness";
const sharp: typeof import("sharp").default = require("sharp");
import {
  nativeAttachments,
  type CodexAttachments,
} from "./session-attachments";

const execFileAsync = promisify(execFile);

import type { SessionTurnMode } from "./dto";
import {
  hasIndependentRunnerIsolation,
  resolveSessionSandbox,
  type SessionPermissionMode,
  type SessionSandbox,
} from "./session-permissions";

export interface RunnerOptions {
  employeeProject?: boolean;
  projectChange?: ProjectChange;
  projectCheck?: ProjectCheck;
  projectBuild?: ProjectCheck;
  employeeExecution?: boolean;
  employeeImage?: ImageAssignment;
  employeeTool?: Delegation;
  managedWorkspaceId?: string;
  archiveToDatabase?: boolean;
  sessionId: string;
  turnId?: string;
  runOwner?: string;
  contextInstalled?: boolean;
  beforeSpawn?: () => Promise<boolean>;
  cwd: string;
  sandbox: SessionSandbox;
  prompt: string;
  attachmentPaths?: readonly string[];
  inputModalities?: readonly InputModality[];
  attachments?: CodexAttachments;
  model?: string;
  providerId: string;
  reasoningEffort?: string;
  mode?: SessionTurnMode;
  permissionMode?: SessionPermissionMode;
  threadId?: string;
  imageEditorActor?: ImageEditorPilotActor;
  imageEditor?: { selected: boolean; installed: boolean };
  videoInstalled?: boolean;
  pluginActor?: PluginActor;
  pluginProfile?: string;
  projectAccount?: boolean;
}
export interface RunnerEvent {
  type: string;
  payload: Record<string, unknown>;
  rawLine: string;
}

@Injectable()
export class ProboxAiRunner implements OnModuleDestroy {
  private readonly imageTurns = new Map<
    string,
    { turnId: string; controller: AbortController }
  >();
  private readonly connections = new Map<string, AppServerSession>();
  private readonly processes = new Map<
    string,
    ChildProcessWithoutNullStreams
  >();

  private readonly generations = new Map<string, string | undefined>();
  private readonly observations = new Map<
    string,
    "NOT_STARTED" | "STOP_UNCONFIRMED" | "LOCAL_EXIT_OBSERVED"
  >();

  stopObservation(sessionId: string, turnId?: string) {
    return (
      this.observations.get(`${sessionId}:${turnId ?? ""}`) ??
      "STOP_UNCONFIRMED"
    );
  }

  constructor(
    private readonly paths: WorkspacePathPolicy,
    @Optional() private readonly plugins?: ProjectPlugins,
    @Optional() private readonly context?: ContextBroker,
  ) {}

  async start(
    options: RunnerOptions,
    onEvent: (event: RunnerEvent) => Promise<void>,
  ): Promise<number> {
    if (
      this.processes.has(options.sessionId) ||
      this.imageTurns.has(options.sessionId)
    )
      throw new Error("Session runner is already tracked");
    this.observations.set(
      `${options.sessionId}:${options.turnId ?? ""}`,
      "NOT_STARTED",
    );
    const managed = options.managedWorkspaceId
      ? workspacePaths(options.managedWorkspaceId)
      : null;
    if (
      (options.employeeProject ||
        options.projectChange ||
        options.projectCheck ||
        options.projectBuild) &&
      (managed ||
        options.employeeExecution ||
        options.sandbox !== "read-only" ||
        !options.turnId ||
        !options.beforeSpawn ||
        ((options.projectCheck || options.projectBuild) &&
          (!options.employeeProject ||
            options.employeeTool ||
            options.employeeImage)) ||
        ((options.projectChange ||
          options.projectCheck ||
          options.projectBuild) &&
          options.mode === "plan"))
    )
      throw new Error("Invalid project tool scope");
    if (options.employeeImage) {
      if (
        !this.plugins ||
        !managed ||
        managed.work !== options.cwd ||
        !options.turnId
      )
        throw new Error("Expected a managed image workspace");
      const controller = new AbortController();
      this.imageTurns.set(options.sessionId, {
        turnId: options.turnId,
        controller,
      });
      try {
        return await runImageSession(
          this.plugins.worker,
          options,
          managed.inputs,
          controller.signal,
          onEvent,
          (state) =>
            this.observations.set(
              `${options.sessionId}:${options.turnId}`,
              state,
            ),
        );
      } finally {
        this.imageTurns.delete(options.sessionId);
      }
    }
    const employee = options.employeeExecution ? employeeExecutor() : null;
    const delegation = options.employeeTool;
    if (delegation && !employee)
      throw new Error("Invalid employee tool delegation");
    const employeeEditor = delegation?.tool === "image-editor";
    if (
      options.employeeExecution &&
      (!employee ||
        !managed ||
        options.pluginActor ||
        options.pluginProfile ||
        options.imageEditorActor ||
        !this.plugins ||
        options.model !== employee.model ||
        options.permissionMode !== "ask-for-approval")
    )
      throw new Error("Employee executor unavailable");
    if (managed) {
      if (
        managed.work !== options.cwd ||
        options.sandbox === "danger-full-access" ||
        options.permissionMode === "full-access"
      )
        throw new Error("Invalid managed workspace");
    } else this.assertSafeCwd(options.cwd);
    const selectedSandbox = resolveSessionSandbox(options.sandbox);
    const sandbox = options.mode === "plan" ? "read-only" : selectedSandbox;
    const isolated = hasIndependentRunnerIsolation();
    // App Server ignores OPENAI_API_KEY for normal turns. Use its private
    // stdio login, scoped to this process, never a persistent profile login.
    const openaiApiKey =
      !employee && options.providerId === "openai"
        ? process.env.OPENAI_API_KEY?.trim() || undefined
        : undefined;
    const args = [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      "model_provider=" + JSON.stringify(options.providerId),
      ...(openaiApiKey
        ? configArgs([
            'cli_auth_credentials_store="ephemeral"',
            'openai_base_url="https://api.openai.com/v1"',
          ])
        : []),
      "-c",
      "tools.update_plan.enabled=true",
      "-c",
      "features.goals=true",
      "-c",
      "features.multi_agent_v2=true",
      "-c",
      "tools.experimental_request_user_input.enabled=true",
      "-c",
      "features.tool_call_mcp_elicitation=true",
      "-c",
      'shell_environment_policy.exclude=["*TOKEN*","*SECRET*","*PASSWORD*","*API_KEY*","*ACCESS_KEY*","AWS_*"]',
      "-c",
      "sandbox_workspace_write.writable_roots=[]",
      "-c",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "-c",
      "sandbox_workspace_write.exclude_slash_tmp=true",
    ];
    const archivePath = options.archiveToDatabase
      ? undefined
      : await this.archivePath(options.sessionId);
    if (options.beforeSpawn && !(await options.beforeSpawn())) return -1;
    const directory = managed
      ? { valid: true, normalizedPath: managed.work }
      : await this.paths.executionDirectory(
          options.cwd,
          sandbox !== "read-only",
        );
    if (!directory.valid || directory.normalizedPath !== options.cwd)
      throw new Error("Runner working directory is unavailable");
    const attachments = options.attachmentPaths?.length
      ? await nativeAttachments(
          options.cwd,
          options.attachmentPaths,
          options.inputModalities,
          options.providerId,
        )
      : undefined;
    if (this.processes.has(options.sessionId))
      throw new Error("Session runner is already tracked");
    const processGroup = process.platform !== "win32";
    const actor = options.pluginActor;
    if (options.pluginProfile && (!actor || !this.plugins))
      throw new Error("Plugin execution profile unavailable");
    const profile =
      actor && this.plugins
        ? await this.plugins.session(
            actor,
            options.sessionId,
            options.threadId,
            options.pluginProfile,
          )
        : null;
    const editorInstall = profile?.installs.find(
      (p) => p.selector === imageEditorSelector,
    );
    const projectEditor = !!editorInstall;
    const video = profile?.installs.find((p) => p.selector === videoSelector);
    const contextInstall = profile?.installs.find(
      (p) => p.selector === contextSelector && contextPolicy(p) !== "deny",
    );
    const mediaWorkspace = projectEditor || !!video || !!delegation;
    if (managed && !employee && (!profile || !mediaWorkspace))
      throw new Error(
        "Managed sessions require an isolated project media worker",
      );
    // A project installation owns the server and its approval rules during pilot rollout.
    const pilotEditor =
      projectEditor || employee
        ? undefined
        : await imageEditorPilotOverride({ ...options, sandbox });
    if (pilotEditor) args.push("-c", pilotEditor);
    // Native goals persist the user's objective verbatim after trimming.
    const prompt =
      (projectEditor || pilotEditor || employeeEditor) &&
      options.mode !== "goal"
        ? "Register /workspace with workspace_register when using Image Editor " +
          "and use project-relative paths for inputs and exports.\n\n" +
          options.prompt
        : options.prompt;
    const env = this.safeEnvironment();
    const catalog = profile ? await stageWorkerInput(catalogFilePath()) : null;
    let command: ProcessCommand | undefined;
    let linuxCli: string | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let videoBroker: Awaited<ReturnType<typeof startVideoBroker>> | undefined;
    let contextBroker: Awaited<ReturnType<ContextBroker["open"]>> | undefined;
    try {
      if (
        (profile || pilotEditor) &&
        options.beforeSpawn &&
        !(await options.beforeSpawn())
      )
        return -1;
      if (this.processes.has(options.sessionId))
        throw new Error("Session runner is already tracked");
      if (catalog && profile && actor) {
        if (mediaWorkspace) {
          try {
            await prepareEditorWorkspace(
              this.plugins!.worker,
              actor,
              options.cwd,
              sandbox !== "read-only",
              catalog.path,
              managed ? { managedInputs: managed.inputs } : undefined,
            );
          } catch (error) {
            if (managed || video || requestsImageEditor(options.prompt))
              throw error;
            await onEvent({
              type: "runner.stderr",
              payload: {
                source: "RUNNER_STDERR",
                text: "Image Editor workspace preparation failed. Continuing with the existing project permissions.\n",
              },
              rawLine: "",
            });
          }
          if (options.beforeSpawn && !(await options.beforeSpawn())) return -1;
          if (this.processes.has(options.sessionId))
            throw new Error("Session runner is already tracked");
        }
        if (video)
          videoBroker = await startVideoBroker(
            actor,
            options.sessionId,
            video,
            options.cwd,
            sandbox !== "read-only",
            managed?.inputs,
          );
        if (contextInstall) {
          if (!this.context || !options.turnId || !options.runOwner)
            throw new Error("Project context requires a leased Session turn");
          contextBroker = await this.context.open(
            {
              ...actor,
              sessionId: options.sessionId,
              turnId: options.turnId,
              runOwner: options.runOwner,
              installationId: contextInstall.id,
            },
            contextInstall,
          );
          if (options.beforeSpawn && !(await options.beforeSpawn())) return -1;
        }
        // Profile flags come last. Preserve MCP OAuth and personal logins,
        // but never let the profile persist an installation API key.
        const pluginConfig = openaiApiKey
          ? profile.settings.config.filter(
              (entry) => !entry.startsWith("cli_auth_credentials_store="),
            )
          : profile.settings.config;
        command = this.plugins!.worker.command(
          actor,
          [...args, ...configArgs(pluginConfig)],
          {
            cwd: options.cwd,
            writable: sandbox !== "read-only",
            imageEditorWorkspace: mediaWorkspace,
            imageEditorFonts: managedGoogleFonts(editorInstall),
            videoSocket: videoBroker?.volume,
            contextSocket: contextBroker?.path,
            ...(managed ? { managedInputs: managed.inputs } : {}),
            mounts: [
              catalog.path,
              ...(pilotEditor && process.env.PROBOXAI_IMAGE_EDITOR_PILOT_STAGE
                ? [process.env.PROBOXAI_IMAGE_EDITOR_PILOT_STAGE]
                : []),
            ],
            env: {
              ...Object.fromEntries(
                Object.entries(env).filter(([key]) =>
                  [
                    "ANTHROPIC_API_KEY",
                    "GEMINI_API_KEY",
                    "AWS_REGION",
                    "AWS_DEFAULT_REGION",
                    "AWS_ACCESS_KEY_ID",
                    "AWS_SECRET_ACCESS_KEY",
                    "AWS_SESSION_TOKEN",
                  ].includes(key),
                ),
              ),
              ...profile.settings.env,
              CODEX_PROVIDER_CATALOG: workerInputPath(catalog.path),
            },
          },
        );
      }
      if (employee && managed) {
        if (!options.beforeSpawn || !(await options.beforeSpawn())) return -1;
        const workerActor = {
          projectId: options.sessionId,
          userId: options.sessionId,
        };
        await prepareEditorWorkspace(
          this.plugins!.worker,
          workerActor,
          managed.work,
          true,
          managed.work,
          { employee, managedInputs: managed.inputs },
        );
        if (!(await options.beforeSpawn())) return -1;
        // Fresh profile, no connector volume, user credentials or host fallback. The dedicated
        // network routes only to the installation's metered Responses gateway.
        const gatedArgs = [
          ...args,
          "-c",
          'model_provider="employee_gateway"',
          "-c",
          'model_providers.employee_gateway.name="Project agent"',
          "-c",
          "model_providers.employee_gateway.base_url=" +
            JSON.stringify(employee.endpoint),
          "-c",
          'model_providers.employee_gateway.wire_api="responses"',
          "-c",
          "model_providers.employee_gateway.http_headers=" +
            '{"X-Probox-Session"=' +
            JSON.stringify(options.sessionId) +
            ',"X-Probox-Turn"=' +
            JSON.stringify(options.turnId) +
            "}",
          "-c",
          "features.multi_agent_v2=false",
        ];
        if (delegation) {
          gatedArgs.push(...configArgs(employeeToolConfig(delegation)));
          if (delegation.tool === "video") {
            // Legacy gateway assignments may run a different image and UID
            // from the Video broker. Check both before starting the turn.
            if (employee.image !== process.env.PROBOXAI_PLUGIN_IMAGE) {
              await prepareEditorWorkspace(
                this.plugins!.worker,
                workerActor,
                managed.work,
                true,
                managed.work,
                { managedInputs: managed.inputs },
              );
              if (!(await options.beforeSpawn())) return -1;
            }
            videoBroker = await startVideoBroker(
              delegation.actor,
              options.sessionId,
              delegation.install,
              managed.work,
              true,
              managed.inputs,
            );
          }
          if (!(await options.beforeSpawn())) return -1;
        }
        command = this.plugins!.worker.command(workerActor, gatedArgs, {
          employee,
          imageEditorWorkspace: !!delegation,
          imageEditorFonts:
            employeeEditor &&
            !delegation.disabled.includes("font_search") &&
            managedGoogleFonts(delegation.install),
          videoSocket: videoBroker?.volume,
          cwd: managed.work,
          writable: true,
          managedInputs: managed.inputs,
        });
      }
      // Preserve any independent isolation supplied by the operator's launcher.
      // The bundled proboxai wrapper honors this per-process binary selection.
      if (!command && !employee) {
        const bundle = sessionCodexBundle();
        if (bundle) {
          env.PROBOXAI_CODEX_BIN = bundle + "/bin/codex";
          if (process.platform === "linux") linuxCli = env.PROBOXAI_CODEX_BIN;
        }
      }
      const bin = command?.bin ?? process.env.PROBOXAI_BIN ?? "proboxai";
      // Directory, attachments, profile and broker setup can all yield.
      // Leave no further asynchronous work between the last check and spawn.
      if (options.beforeSpawn && !(await options.beforeSpawn())) return -1;
      if (this.processes.has(options.sessionId))
        throw new Error("Session runner is already tracked");
      child = spawn(bin, command?.args ?? args, {
        stdio: "pipe",
        shell: false,
        detached: processGroup,
        env: command?.env ?? env,
        windowsHide: true,
        cwd: options.cwd,
      });
    } catch (error) {
      throw (managed && command?.container && spawnFailure(error)) || error;
    } finally {
      if (!child) {
        await contextBroker?.stop();
        await videoBroker?.stop();
        await catalog?.dispose();
      } else if (videoBroker || contextBroker) {
        child.once("close", () => {
          void contextBroker?.stop();
          void videoBroker?.stop();
        });
      }
    }
    const terminate = () => {
      if (command?.container)
        this.plugins!.worker.stopContainer(command.container);
      if (!processGroup || !child.pid) return child.kill();
      try {
        return process.kill(-child.pid, "SIGKILL");
      } catch {
        return child.kill();
      }
    };
    this.processes.set(options.sessionId, child);
    this.generations.set(options.sessionId, options.turnId);
    if (child.pid)
      this.observations.set(
        `${options.sessionId}:${options.turnId ?? ""}`,
        "STOP_UNCONFIRMED",
      );
    child.once("close", () => {
      // A failed spawn can report close after the no-PID cleanup. A retry
      // owns the same turn ID, so only its own child may confirm its exit.
      if (this.processes.get(options.sessionId) !== child) return;
      this.observations.set(
        `${options.sessionId}:${options.turnId ?? ""}`,
        "LOCAL_EXIT_OBSERVED",
      );
      this.processes.delete(options.sessionId);
      this.connections.delete(options.sessionId);
      this.generations.delete(options.sessionId);
    });
    const startup =
      managed && command?.container ? observeWorkerStartup(child) : undefined;
    const connection = new AppServerSession(
      child,
      {
        ...options,
        ...(employee ? { providerId: "employee_gateway" } : {}),
        projectAccount: !!profile && !openaiApiKey,
        prompt,
        attachments,
        videoInstalled: !!video,
        contextInstalled: !!contextBroker,
        imageEditor:
          projectEditor || pilotEditor || employeeEditor
            ? {
                selected: employeeEditor || requestsImageEditor(options.prompt),
                installed: projectEditor,
              }
            : undefined,
        sandbox,
        cwd: command ? workerDirectory(options.cwd) : options.cwd,
      },
      async (event) => {
        if (archivePath)
          await appendFile(
            archivePath,
            JSON.stringify(archiveRunnerEvent(event)) + "\n",
            "utf8",
          );
        await onEvent(event);
      },
      (item) => {
        if (
          command &&
          (mediaWorkspace || process.platform === "win32") &&
          typeof item.path === "string" &&
          item.path.startsWith("/workspace/")
        ) {
          return this.prepareItem(
            {
              ...item,
              path: resolve(options.cwd, item.path.slice("/workspace/".length)),
            },
            options.cwd,
          );
        }
        return this.prepareItem(item, options.cwd);
      },
      {
        isolatedRunner: isolated,
        linuxCli: command ? command.linuxCli : linuxCli,
        approveContext: contextBroker?.approve,
        workspaceMcpServer: pilotEditor ? "image-editor" : undefined,
        pluginServers: delegation
          ? [delegation.tool]
          : profile?.installs.flatMap((p) =>
              p.inventory.dependencies.map((d) =>
                d.kind === "hosted" ? "codex_apps" : d.name,
              ),
            ),
      },
      terminate,
    );
    this.connections.set(options.sessionId, connection);
    const consume = connection.run(openaiApiKey);
    if (profile || openaiApiKey || managed) child.stderr.resume();
    const stderr =
      profile || openaiApiKey || managed
        ? Promise.resolve()
        : this.consumeStderr(child, archivePath, onEvent);
    const exit = new Promise<number>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        void Promise.resolve(catalog?.dispose()).then(() =>
          resolveExit(code ?? -1),
        );
      });
    });
    try {
      const [processCode, turnCode] = await Promise.all([
        exit,
        consume,
        stderr,
      ]);
      if (connection.startupFailure)
        throw new ImageEditorStartupError(connection.startupFailure);
      await this.captureFinalDiff(options, archivePath, onEvent);
      return processCode === 0 ? turnCode : 1;
    } catch (error) {
      if (this.processes.get(options.sessionId) === child) connection.close();
      throw (await startup?.()) ?? error;
    } finally {
      // A rejection or kill request is not proof of close. Keep an unclosed child tracked.
      if (
        !child.pid &&
        this.observations.get(
          `${options.sessionId}:${options.turnId ?? ""}`,
        ) !== "LOCAL_EXIT_OBSERVED"
      ) {
        this.processes.delete(options.sessionId);
        this.connections.delete(options.sessionId);
        this.generations.delete(options.sessionId);
        this.observations.set(
          `${options.sessionId}:${options.turnId ?? ""}`,
          "NOT_STARTED",
        );
      }
    }
  }

  private async prepareItem(item: Record<string, unknown>, cwd: string) {
    if (item.type !== "image_view" || typeof item.path !== "string")
      return item;
    try {
      const path = await realpath(resolve(cwd, item.path));
      if (!isWithin(cwd, path))
        throw new Error("Image is outside the session directory");
      const file = await open(path, "r");
      let bytes: Buffer;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
          throw new Error("Image exceeds preview limit");
        bytes = await file.readFile();
      } finally {
        await file.close();
      }
      const preview = await sharp(bytes, {
        limitInputPixels: 40_000_000,
        animated: false,
      })
        .rotate()
        .resize({
          width: 960,
          height: 640,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 75 })
        .toBuffer();
      if (preview.length > 350 * 1024)
        throw new Error("Preview exceeds delivery limit");
      return {
        ...item,
        previews: [
          {
            data: preview.toString("base64"),
            mimeType: "image/webp",
            label: item.path,
          },
        ],
      };
    } catch {
      return { ...item, previewUnavailable: true };
    }
  }

  connection(sessionId: string, turnId: string) {
    return this.generations.get(sessionId) === turnId
      ? this.connections.get(sessionId)
      : undefined;
  }

  interrupt(sessionId: string, turnId?: string): boolean {
    const image = this.imageTurns.get(sessionId);
    if (image && (!turnId || image.turnId === turnId)) {
      image.controller.abort();
      return true;
    }
    if (turnId !== undefined && this.generations.get(sessionId) !== turnId)
      return false;
    return this.connections.get(sessionId)?.interrupt() ?? false;
  }

  abort(sessionId: string, turnId: string) {
    if (this.imageTurns.get(sessionId)?.turnId === turnId)
      return this.interrupt(sessionId, turnId);
    const connection = this.connection(sessionId, turnId);
    if (!connection) return false;
    connection.close();
    return true;
  }

  onModuleDestroy() {
    for (const image of this.imageTurns.values()) image.controller.abort();
    for (const connection of this.connections.values()) connection.close();
  }

  private async consumeStderr(
    child: ChildProcessWithoutNullStreams,
    archivePath: string | undefined,
    onEvent: (event: RunnerEvent) => Promise<void>,
  ) {
    const decoder = new StringDecoder("utf8");
    let remainder = "",
      privateKey = false,
      oversized = false;
    const emit = async (line: string) => {
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) privateKey = true;
      const hidden = privateKey;
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) privateKey = false;
      const text = hidden ? "[REDACTED PRIVATE KEY]\n" : historyText(line);
      if (archivePath)
        await appendFile(
          archivePath.replace(/\.jsonl$/, ".stderr.log"),
          text,
          "utf8",
        );
      await onEvent({
        type: "runner.stderr",
        payload: { text, source: "RUNNER_STDERR" },
        rawLine: "",
      });
    };
    const consume = async (text: string) => {
      for (const fragment of text.split(/(?<=\n)/)) {
        if (!fragment) continue;
        if (!oversized) remainder += fragment;
        if (remainder.length > 65536) {
          remainder = "";
          oversized = true;
        }
        if (fragment.endsWith("\n")) {
          await emit(
            oversized ? "[OVERSIZED STDERR LINE OMITTED]\n" : remainder,
          );
          remainder = "";
          oversized = false;
        }
      }
    };
    for await (const chunk of child.stderr) await consume(decoder.write(chunk));
    await consume(decoder.end());
    if (oversized || remainder)
      await emit(oversized ? "[OVERSIZED STDERR LINE OMITTED]\n" : remainder);
  }

  private async captureFinalDiff(
    options: RunnerOptions,
    archivePath: string | undefined,
    onEvent: (event: RunnerEvent) => Promise<void>,
  ) {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["diff", "--binary", "--no-ext-diff", "--", "."],
        { cwd: options.cwd, maxBuffer: 64 * 1024 * 1024 },
      );
      const text = historyText(stdout.toString());
      const path = archivePath?.replace(/\.jsonl$/, ".final.diff");
      if (path) await appendFile(path, text, "utf8");
      const payload = {
        path,
        sha256: createHash("sha256").update(text).digest("hex"),
        bytes: Buffer.byteLength(text),
        stage: "final",
        diff: text,
        redactionPolicy: "BEST_EFFORT_V1",
      };
      await onEvent({
        type: "workspace.diff",
        payload,
        rawLine: JSON.stringify(payload),
      });
    } catch (error) {
      const payload = {
        message: error instanceof Error ? error.message : String(error),
      };
      await onEvent({
        type: "workspace.diff_failed",
        payload,
        rawLine: JSON.stringify(payload),
      });
    }
  }

  private async archivePath(sessionId: string) {
    const root =
      process.env.PROBOXAI_ARCHIVE_DIR ??
      resolve(process.cwd(), ".proboxai-archive");
    await mkdir(root, { recursive: true });
    return resolve(root, `${sessionId}.jsonl`);
  }

  private assertSafeCwd(cwd: string) {
    this.paths.assertAllowedPath(cwd);
  }

  private safeEnvironment(): NodeJS.ProcessEnv {
    const {
      NODE_ENV,
      PATH,
      HOME,
      USERPROFILE,
      CODEX_HOME,
      PROBOXAI_RUNNER_TOKEN,
      PROBOXAI_CODEX_BIN,
      ANTHROPIC_API_KEY,
      GEMINI_API_KEY,
      AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN,
      AWS_PROFILE,
      AWS_REGION,
      AWS_DEFAULT_REGION,
    } = process.env;
    return {
      CODEX_PROVIDER_CATALOG: catalogFilePath(),
      NODE_ENV,
      PATH,
      HOME,
      USERPROFILE,
      ...(CODEX_HOME ? { CODEX_HOME } : {}),
      PROBOXAI_RUNNER_TOKEN,
      PROBOXAI_CODEX_BIN,
      ANTHROPIC_API_KEY,
      GEMINI_API_KEY,
      AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN,
      AWS_PROFILE,
      AWS_REGION,
      AWS_DEFAULT_REGION,
    };
  }

  static hash(raw: string, previousHash?: string) {
    return createHash("sha256")
      .update(`${previousHash ?? ""}\n${raw}`)
      .digest("hex");
  }
}
