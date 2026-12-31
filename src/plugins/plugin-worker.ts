import { Injectable } from "@nestjs/common";
import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PluginActor, profileId, RuntimeSettings } from "./plugin-types";
import { sessionCodexBundle } from "../sessions/codex-runtime";
import {
  observeWorkerStartup,
  spawnFailure,
  workerUnavailable,
} from "./worker-startup";
export { workerUnavailable };
// App2 provisions its rootless daemon at the service account's runtime socket.
// Other worker images continue to use their own launcher unless opted in.
export function useWorkerProcfsProbe(
  setting = process.env.PROBOXAI_PLUGIN_PROCFS_COMPAT,
  platform: NodeJS.Platform = process.platform,
  socket = process.env.PROBOXAI_PLUGIN_DOCKER_HOST ||
    (process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST),
  uid = process.geteuid?.(),
) {
  if (setting === "true" || setting === "false") return setting === "true";
  return (
    platform === "linux" &&
    !!uid &&
    socket === `unix:///run/user/${uid}/docker.sock`
  );
}
export function workerDirectory(host: string) {
  return process.platform === "win32" ? "/workspace" : host;
}
export function workerInputPath(host: string) {
  return process.platform === "win32"
    ? "/run/probox-inputs/" + createHash("sha256").update(host).digest("hex")
    : host;
}
export interface LaunchOptions {
  employee?: { image: string; network: string };
  cwd?: string;
  writable?: boolean;
  managedInputs?: string;
  workspaceProbe?: boolean;
  imageEditorWorkspace?: boolean;
  imageEditorFonts?: boolean;
  videoSocket?: string;
  contextSocket?: string;
  env?: NodeJS.ProcessEnv;
  entrypoint?: string;
  mounts?: string[];
}
export interface ProcessCommand {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  container?: string;
  linuxCli?: string;
}
const maximumOutput = 16 * 1024 * 1024;
@Injectable()
export class PluginWorker {
  private dockerEnvironment(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    if (env.PROBOXAI_PLUGIN_DOCKER_HOST) {
      env.DOCKER_HOST = env.PROBOXAI_PLUGIN_DOCKER_HOST;
      delete env.DOCKER_CONTEXT;
    }
    return env;
  }
  get enabled() {
    return Boolean(process.env.PROBOXAI_PLUGIN_IMAGE);
  }
  command(
    actor: PluginActor,
    args: string[],
    options: LaunchOptions = {},
  ): ProcessCommand {
    const image = options.employee?.image ?? process.env.PROBOXAI_PLUGIN_IMAGE;
    if (!image || image.startsWith("-")) throw workerUnavailable();
    const name = "probox-plugin-" + randomUUID();
    const offline = options.employee?.network === "none";
    if (
      offline &&
      (!/^sha256:[a-f0-9]{64}$/.test(image) ||
        options.env ||
        options.videoSocket ||
        !["/bin/sh", "/opt/image-editor/.venv/bin/image-editor-mcp"].includes(
          options.entrypoint ?? "",
        ))
    )
      throw workerUnavailable();
    const profile = "probox-plugin-" + profileId(actor);
    if (
      options.contextSocket &&
      (options.employee ||
        !options.cwd ||
        options.entrypoint ||
        args[0] !== "app-server" ||
        !isAbsolute(options.contextSocket) ||
        options.contextSocket.includes(","))
    )
      throw workerUnavailable();
    const flags = [
      "run",
      "--rm",
      "--init",
      "--interactive",
      "--name",
      name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      // Rootless cgroup v1 has no delegated controller. For this non-shell
      // editor use process rlimits instead of unsupported cgroup flags.
      ...(offline
        ? [
            "--pull=never",
            "--ulimit",
            "nofile=1024:1024",
            "--ulimit",
            "nproc=512:512",
          ]
        : ["--pids-limit=512"]),
      "--tmpfs",
      "/tmp:rw,nosuid,nodev",
      ...(options.employee
        ? [
            "--network",
            options.employee.network,
            ...(offline ? [] : ["--memory", "1g", "--cpus", "1"]),
            "--tmpfs",
            offline
              ? "/profile:rw,nosuid,nodev,size=128m,uid=1000,gid=1000,mode=0700"
              : "/profile:rw,nosuid,nodev,size=128m",
          ]
        : options.workspaceProbe
          ? ["--network", "none"]
          : ["--mount", "type=volume,source=" + profile + ",target=/profile"]),
      "--env",
      "HOME=/profile",
      "--env",
      "CODEX_HOME=/profile/.codex",
      "--workdir",
      options.cwd ? workerDirectory(options.cwd) : "/tmp",
    ];
    // Only session processes start the native Linux shell sandbox. Management
    // processes keep the engine default. Resolve from the API release, never cwd.
    if (options.cwd && args[0] === "app-server") {
      flags.push(
        "--security-opt",
        "seccomp=" +
          resolve(__dirname, "../../deploy/plugin-session-seccomp.json"),
      );
      if (useWorkerProcfsProbe()) {
        const launcher = resolve(
          __dirname,
          "../../deploy/plugin-session-bwrap",
        );
        if (launcher.includes(",")) throw workerUnavailable();
        flags.push(
          "--mount",
          "type=bind,source=" +
            launcher +
            ",target=/usr/local/bin/bwrap,readonly",
        );
      }
    }
    if (options.imageEditorFonts) {
      if (
        !options.cwd ||
        !options.imageEditorWorkspace ||
        !(
          args[0] === "app-server" ||
          options.entrypoint === "/opt/image-editor/.venv/bin/image-editor-mcp"
        )
      )
        throw workerUnavailable();
      // Only the broker owns the writable cache. No worker needs network
      // access, a provider key or write access to this socket directory.
      flags.push(
        "--mount",
        "type=volume,source=probox-google-fonts-socket-v1,target=/run/image-editor-fonts,readonly,volume-nocopy",
      );
    }
    if (options.videoSocket) {
      if (!/^probox-video-[a-f0-9-]{36}-socket$/.test(options.videoSocket))
        throw workerUnavailable();
      flags.push(
        "--mount",
        "type=volume,source=" +
          options.videoSocket +
          ",target=/run/video,readonly",
      );
    }
    // Ship the catalog with the API release. The marketplace itself has no
    // authority. Only the executing project's turn gets a broker socket.
    if (
      !options.employee &&
      !options.entrypoint &&
      ["app-server", "plugin"].includes(args[0] ?? "")
    ) {
      const source = resolve(__dirname, "../../deploy/proboxai-context");
      if (source.includes(",")) throw workerUnavailable();
      const target = "/opt/probox/marketplaces/proboxai";
      flags.push(
        "--mount",
        "type=bind,source=" + source + ",target=" + target + ",readonly",
      );
      args = [...args, ...configArgs(contextMarketplace(target))];
      if (options.contextSocket)
        flags.push(
          "--mount",
          "type=bind,source=" +
            options.contextSocket +
            ",target=/run/proboxai-context.sock,readonly",
        );
    }
    const env = this.dockerEnvironment();
    if (offline) {
      for (const key of Object.keys(env))
        if (
          ![
            "PATH",
            "HOME",
            "USER",
            "LANG",
            "XDG_RUNTIME_DIR",
            "DOCKER_HOST",
          ].includes(key)
        )
          delete env[key];
    }
    // Docker forwards only named variables. Their values stay out of argv.
    for (const [key, val] of Object.entries(options.env ?? {}))
      if (val !== undefined) {
        flags.push("--env", key);
        env[key] = val;
      }
    for (const location of options.mounts ?? []) {
      if (!isAbsolute(location) || location.includes(","))
        throw workerUnavailable();
      flags.push(
        "--mount",
        "type=bind,source=" +
          location +
          ",target=" +
          workerInputPath(location) +
          ",readonly",
      );
    }
    if (options.cwd) {
      if (!isAbsolute(options.cwd) || options.cwd.includes(","))
        throw workerUnavailable();
      const directory = workerDirectory(options.cwd);
      // Preserve the session's native cwd when its editor also needs /workspace.
      const targets =
        options.imageEditorWorkspace && directory !== "/workspace"
          ? [directory, "/workspace"]
          : [directory];
      for (const target of targets) {
        flags.push(
          "--mount",
          "type=bind,source=" +
            options.cwd +
            ",target=" +
            target +
            (options.writable ? "" : ",readonly"),
        );
        if (options.managedInputs) {
          if (
            !isAbsolute(options.managedInputs) ||
            options.managedInputs.includes(",")
          )
            throw workerUnavailable();
          flags.push(
            "--mount",
            "type=bind,source=" +
              options.managedInputs +
              ",target=" +
              target +
              "/inputs,readonly",
          );
        }
      }
    }
    let entrypoint = options.entrypoint ?? "codex";
    let linuxCli: string | undefined;
    if (
      !options.employee &&
      !options.entrypoint &&
      options.cwd &&
      args[0] === "app-server"
    ) {
      const root = sessionCodexBundle();
      if (root) {
        if (root.includes(",")) throw workerUnavailable();
        const target = "/opt/proboxai/codex";
        flags.push(
          "--mount",
          `type=bind,source=${root},target=${target},readonly`,
        );
        entrypoint = target + "/bin/codex";
        linuxCli = entrypoint;
      }
    }
    flags.push("--entrypoint", entrypoint, image, ...args);
    return { bin: "docker", args: flags, env, container: name, linuxCli };
  }
  launch(actor: PluginActor, args: string[], options?: LaunchOptions) {
    const cmd = this.command(actor, args, options);
    const child = spawn(cmd.bin, cmd.args, {
      env: cmd.env,
      stdio: "pipe",
      shell: false,
      windowsHide: true,
    });
    child.on("error", () => undefined); // A concurrently rejected login can close before its consumer attaches.
    // Killing an attached Docker client does not guarantee its container exits.
    if (cmd.container)
      child.once("close", (_code, signal) => {
        if (signal) this.stopContainer(cmd.container!);
      });
    return child;
  }
  stopContainer(name: string) {
    const cleanup = spawn("docker", ["rm", "-f", name], {
      env: this.dockerEnvironment(),
      stdio: "ignore",
      windowsHide: true,
    });
    cleanup.on("error", () => undefined);
    cleanup.unref();
  }
  async json<T>(
    actor: PluginActor,
    args: string[],
    options?: LaunchOptions,
  ): Promise<T> {
    const value = await this.text(actor, args, options);
    try {
      return JSON.parse(value) as T;
    } catch {
      throw workerUnavailable();
    }
  }
  async text(
    actor: PluginActor,
    args: string[],
    options?: LaunchOptions,
  ): Promise<string> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.launch(actor, args, options);
    } catch (error) {
      throw spawnFailure(error) ?? error;
    }
    // A managed start also runs package list and inspection before the
    // workspace probes. All three invoke the same isolated launcher.
    const startup = observeWorkerStartup(child);
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    child.stderr.resume();
    const completion = new Promise<number | null>((ok) => {
      child.once("error", () => ok(null));
      child.once("close", ok);
    });
    let size = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 60_000);
    try {
      for await (const chunk of child.stdout) {
        const data = Buffer.from(chunk);
        size += data.length;
        if (size > maximumOutput) {
          child.kill();
          throw workerUnavailable();
        }
        chunks.push(data);
      }
      const exit = await completion;
      if (exit !== 0) throw workerUnavailable();
      return Buffer.concat(chunks).toString("utf8");
    } catch {
      throw (await startup()) ?? workerUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }
  open(
    actor: PluginActor,
    settings: RuntimeSettings = { config: [], env: {} },
  ) {
    const child = this.launch(
      actor,
      ["app-server", "--listen", "stdio://", ...configArgs(settings.config)],
      { env: settings.env },
    );
    return new PluginRpc(child);
  }
  async call<T>(
    actor: PluginActor,
    method: string,
    params: object,
    settings?: RuntimeSettings,
  ): Promise<T> {
    const rpc = this.open(actor, settings);
    try {
      await rpc.initialize();
      return await rpc.request<T>(method, params);
    } finally {
      rpc.close();
    }
  }
}
export function configArgs(entries: string[]) {
  return entries.flatMap((v) => ["-c", v]);
}
export function contextMarketplace(path: string) {
  return [
    'marketplaces.proboxai-local.source_type="local"',
    "marketplaces.proboxai-local.source=" + JSON.stringify(path),
  ];
}
export class PluginRpc {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { ok: (r: unknown) => void; fail: () => void }
  >();
  private closed = false;
  onEvent?: (name: string, params: Record<string, unknown>) => void;
  onClose?: () => void;
  constructor(private child: ChildProcessWithoutNullStreams) {
    child.stderr.resume();
    child.once("error", () => this.close());
    child.once("close", () => this.close());
    child.stdin.on("error", () => this.close());
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.length > maximumOutput) return this.close();
      try {
        const m = JSON.parse(line);
        if (m.method && m.id !== undefined) {
          this.send({
            id: m.id,
            error: {
              code: -32601,
              message: "Unavailable during plugin management",
            },
          });
          return;
        }
        if (typeof m.id === "number") {
          const p = this.pending.get(m.id);
          if (m.error) p?.fail();
          else p?.ok(m.result);
        } else if (m.method) this.onEvent?.(m.method, m.params ?? {});
      } catch {
        this.close();
      }
    });
  }
  private send(message: object) {
    if (this.closed) throw workerUnavailable();
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  async initialize() {
    await this.request("initialize", {
      clientInfo: { name: "proboxai_plugins", version: "1" },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized" });
  }
  request<T>(method: string, params: object): Promise<T> {
    if (this.closed) return Promise.reject(workerUnavailable());
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const fail = () => {
        done();
        reject(workerUnavailable());
      };
      const timer = setTimeout(fail, 55_000);
      this.pending.set(id, {
        ok: (r) => {
          done();
          resolve(r as T);
        },
        fail,
      });
      this.send({ method, id, params });
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.fail();
    this.child.kill();
    this.onClose?.();
  }
}
