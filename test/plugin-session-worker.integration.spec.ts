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
      python(service, helper, project, "1000", "read");
      python(worker, fixture, "read");
      python(service, helper, project, "1000", "write");
      python(service, helper, project, "1000", "write");
      python(service, fixture, "future");
      python(worker, fixture, "write");
      python(service, fixture, "verify");
    } finally {
      docker("rm", "--force", name);
    }
  },
  120000,
);

(image ? it : it.skip)(
  "creates and exports at a private project root and executes bounded native shell commands",
  async () => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_PLUGIN_IMAGE: image,
    });
    const actor = { projectId: randomUUID(), userId: randomUUID() };
    // Keep the fixture visible to a rootless daemon even when the API has PrivateTmp.
    const base = await mkdtemp(join(homedir(), ".probox-worker-test-"));
    const cwd = join(base, "project"),
      native = workerDirectory(cwd);
    const worker = new PluginWorker();
    const command = worker.command.bind(worker);
    jest.spyOn(worker, "command").mockImplementation((...args) => {
      const cmd = command(...args);
      cmd.args.splice(1, 0, "--network=none", "--pull=never");
      return cmd;
    });
    try {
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
                      writableRoots: [native],
                      networkAccess: false,
                      excludeTmpdirEnvVar: true,
                      excludeSlashTmp: true,
                    }
                  : { type: "readOnly", networkAccess: false },
              },
            );
          expect(await exec("cat assets/private.txt")).toMatchObject({
            exitCode: 0,
            stdout: "project input",
          });
          const written = await exec("echo shell > assets/shell-output");
          if (writable) {
            expect(written).toMatchObject({ exitCode: 0 });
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
