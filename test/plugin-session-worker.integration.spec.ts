import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  configArgs,
  PluginRpc,
  PluginWorker,
  workerDirectory,
} from "../src/plugins/plugin-worker";
import { imageEditorSelector, profileId } from "../src/plugins/plugin-types";
import { settingsFor } from "../src/plugins/plugin-settings";
import { prepareEditorWorkspace } from "../src/plugins/worker-workspace";

const image = process.env.PROBOXAI_PLUGIN_TEST_IMAGE;
(image ? it : it.skip)(
  "provisions private Linux project files without granting access to siblings",
  () => {
    const name = "probox-acl-test-" + randomUUID();
    const env = { ...process.env };
    if (env.PROBOXAI_PLUGIN_DOCKER_HOST) {
      env.DOCKER_HOST = env.PROBOXAI_PLUGIN_DOCKER_HOST;
      delete env.DOCKER_CONTEXT;
    }
    const docker = (...args: string[]) =>
      execFileSync("docker", args, { env, encoding: "utf8", timeout: 30000 });
    const fixture = "/opt/test-acl.py",
      helper = "/opt/prepare-acl.py",
      project = "/tmp/Private project";
    const service = "2461:2461",
      worker = "1000:1000";
    docker(
      "run",
      "--rm",
      "--detach",
      "--name",
      name,
      "--pull=never",
      "--network=none",
      "--init",
      "--user",
      service,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=512",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev",
      "--mount",
      "type=bind,readonly,source=" +
        resolve(__dirname, "fixtures/plugin-workspace-acl.py") +
        ",target=" +
        fixture,
      "--mount",
      "type=bind,readonly,source=" +
        resolve(__dirname, "../deploy/worker-workspace-acl.py") +
        ",target=" +
        helper,
      "--entrypoint",
      "sleep",
      image!,
      "120",
    );
    try {
      const python = (user: string, ...args: string[]) =>
        docker(
          "exec",
          "--user",
          user,
          name,
          "/opt/image-editor/.venv/bin/python",
          "-I",
          ...args,
        );
      python(service, fixture, "setup");
      python(service, helper, "/tmp/Read-only inputs", "1000", "read");
      python(service, helper, project, "1000", "read");
      python(worker, fixture, "read");
      python(service, helper, project, "1000", "write");
      python(service, helper, project, "1000", "write");
      python(service, helper, "/tmp/Read-only inputs", "1000", "read");
      python(service, fixture, "future");
      python(worker, fixture, "write");
      python(service, fixture, "verify");
    } finally {
      docker("rm", "--force", name);
    }
  },
  120000,
);

(image ? it : it.skip).each([false, true])(
  "creates and exports at a private project root and executes bounded native shell commands (force a procfs mount denial: %s)",
  async (denyProc) => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_PLUGIN_IMAGE: image,
      ...(denyProc ? { PROBOXAI_PLUGIN_PROCFS_COMPAT: "true" } : {}),
    });
    const actor = { projectId: randomUUID(), userId: randomUUID() };
    // Keep the fixture visible to a rootless daemon even when the API has PrivateTmp.
    const base = await mkdtemp(join(homedir(), ".probox-worker-test-"));
    const cwd = join(base, "project");
    const containerCwd = workerDirectory(cwd);
    // Docker Desktop normally spells the only mount /workspace. Include the
    // second Linux-style alias in the denied-mount case on that host too.
    const native =
      denyProc && process.platform === "win32"
        ? "/srv/proboxai/fixture-" + actor.projectId + "/project"
        : containerCwd;
    const worker = new PluginWorker();
    const command = worker.command.bind(worker);
    const restrictedProfile = join(base, "deny-proc-mount.json");
    jest.spyOn(worker, "command").mockImplementation((...args) => {
      const cmd = command(...args);
      cmd.args.splice(1, 0, "--network=none", "--pull=never");
      if (native !== containerCwd && args[2]?.cwd) {
        const mount = cmd.args.findIndex(
          (s) =>
            s.startsWith("type=bind,source=") &&
            s.includes(",target=/workspace"),
        );
        if (mount === -1) throw new Error("Missing the editor fixture mount");
        cmd.args[cmd.args.indexOf("--workdir") + 1] = native;
        cmd.args.splice(
          mount + 1,
          0,
          "--mount",
          cmd.args[mount]!.replace(",target=/workspace", ",target=" + native),
        );
      }
      const i = cmd.args.findIndex((value) => value.startsWith("seccomp="));
      if (denyProc && i >= 0) cmd.args[i] = "seccomp=" + restrictedProfile;
      return cmd;
    });
    try {
      if (denyProc) {
        const profile = JSON.parse(
          await readFile(
            resolve(__dirname, "../deploy/plugin-session-seccomp.json"),
            "utf8",
          ),
        );
        // Tighten the existing mount allows. Bubblewrap mounts private procfs
        // with MS_NOSUID | MS_NODEV | MS_NOEXEC (14). The default is EPERM.
        type Rule = { names: string[]; action: string; args?: object[] };
        profile.syscalls = profile.syscalls.flatMap((rule: Rule) => {
          if (rule.action !== "SCMP_ACT_ALLOW" || !rule.names.includes("mount"))
            return [rule];
          const rest = rule.names.filter((name) => name !== "mount");
          return [
            ...(rest.length ? [{ ...rule, names: rest }] : []),
            {
              ...rule,
              names: ["mount"],
              args: [
                ...(rule.args ?? []),
                { index: 3, op: "SCMP_CMP_NE", value: 14 },
              ],
            },
          ];
        });
        await writeFile(restrictedProfile, JSON.stringify(profile));
      }
      await mkdir(cwd, { mode: 0o700 });
      await mkdir(join(cwd, "assets"), { mode: 0o700 });
      await writeFile(join(cwd, "assets", "private.txt"), "project input", {
        mode: 0o600,
      });
      const marker = join(base, "file-owner");
      await writeFile(marker, "fixture", { mode: 0o644 });
      await worker.json(actor, [
        "plugin",
        "add",
        imageEditorSelector,
        "--json",
      ]);
      const settings = settingsFor(
        actor,
        [
          {
            id: "fixture",
            selector: imageEditorSelector,
            version: "fixture",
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
              dependencies: [{ name: "image-editor", kind: "none" }],
            },
          },
        ],
        [],
        [imageEditorSelector],
      );
      for (const writable of [true, false]) {
        await prepareEditorWorkspace(worker, actor, cwd, writable, marker);
        const child = worker.launch(
          actor,
          [
            "app-server",
            "--listen",
            "stdio://",
            ...configArgs(settings.config),
          ],
          { cwd, writable, imageEditorWorkspace: true },
        );
        const closed = once(child, "close");
        const rpc = new PluginRpc(child);
        try {
          await rpc.initialize();
          const threadId = (
            await rpc.request<{ thread: { id: string } }>("thread/start", {
              cwd: native,
              sandbox: writable ? "workspace-write" : "read-only",
              ephemeral: true,
            })
          ).thread.id;
          await rpc.request("mcpServerStatus/list", {
            threadId,
            serverName: "image-editor",
            detail: "toolsAndAuthOnly",
          });
          const call = async (tool: string, args: object) => {
            const reply = await rpc.request<{
              structuredContent?: Record<string, any>;
              content: { text: string }[];
            }>("mcpServer/tool/call", {
              threadId,
              server: "image-editor",
              tool,
              arguments: args,
            });
            return (
              reply.structuredContent ?? JSON.parse(reply.content[0]!.text)
            );
          };
          const workspace = await call("workspace_register", {
            root: "/workspace",
          });
          expect(workspace.ok).toBe(true);
          const project = {
            workspace_id: workspace.outputs.workspace_id,
            project_path: writable ? "smoke.image-work" : "denied.image-work",
          };
          const created = await call("project_create", {
            ...project,
            name: "Worker smoke",
            width: 100,
            height: 100,
          });
          expect(created.ok).toBe(writable);
          if (writable) {
            const png = await call("export_png", {
              ...project,
              output_path: "smoke.png",
              expected_revision: created.revision,
            });
            expect(png.ok).toBe(true);
            const bytes = await readFile(join(cwd, "smoke.png"));
            expect(bytes.subarray(0, 8).toString("hex")).toBe(
              "89504e470d0a1a0a",
            );
            expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([
              100, 100,
            ]);
          }
          const exec = (script: string) =>
            rpc.request<{ exitCode: number; stdout: string; stderr: string }>(
              "command/exec",
              {
                command: ["/bin/sh", "-ec", script],
                cwd: native,
                sandboxPolicy: writable
                  ? {
                      type: "workspaceWrite",
                      writableRoots:
                        native === "/workspace"
                          ? [native]
                          : [native, "/workspace"],
                      networkAccess: false,
                      excludeTmpdirEnvVar: true,
                      excludeSlashTmp: true,
                    }
                  : { type: "readOnly", networkAccess: false },
              },
            );
          const success = async (script: string) => {
            const result = await exec(script);
            if (result.exitCode !== 0)
              throw new Error(
                `Worker command failed (writable=${writable}, forced procfs denial=${denyProc}, exit ${result.exitCode}): ${result.stderr.slice(0, 1500)}`,
              );
            return result.stdout;
          };
          expect(await success("cat assets/private.txt")).toBe("project input");
          expect(await success("cat /workspace/assets/private.txt")).toBe(
            "project input",
          );
          if (denyProc) {
            await success(
              'test -z "$(ls -A /proc)" && test ! -w /proc && test ! -e /proc/self',
            );
            await success(
              `/usr/local/bin/python3 -Ic 'import os; assert os.statvfs("/proc").f_flag & os.ST_RDONLY'`,
            );
            expect(await success("node -p '6 * 7'")).toBe("42\n");
          }
          const written = await exec("echo shell > assets/shell-output");
          if (writable) {
            expect(written).toMatchObject({ exitCode: 0, stderr: "" });
            expect(
              await readFile(join(cwd, "assets", "shell-output"), "utf8"),
            ).toBe("shell\n");
          } else {
            expect(written.exitCode).not.toBe(0);
            await expect(
              access(join(cwd, "denied.image-work")),
            ).rejects.toMatchObject({ code: "ENOENT" });
          }
          expect(
            (await exec("touch /profile/outside-workspace")).exitCode,
          ).not.toBe(0);
        } finally {
          child.stdin.end();
          const timer = setTimeout(() => rpc.close(), 5000);
          try {
            await closed;
          } finally {
            clearTimeout(timer);
          }
        }
      }
    } finally {
      const dockerEnv = command(actor, []).env;
      execFileSync(
        "docker",
        ["volume", "rm", "--force", "probox-plugin-" + profileId(actor)],
        { env: dockerEnv, stdio: "ignore" },
      );
      env.restore();
      await rm(base, { force: true, recursive: true });
    }
  },
  180000,
);
