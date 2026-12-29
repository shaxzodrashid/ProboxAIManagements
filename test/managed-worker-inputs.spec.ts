import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { workspacePaths } from "../src/library/library-workspace";
import { PluginWorker } from "../src/plugins/plugin-worker";
import {
  ManagedInputPermissionError,
  prepareEditorWorkspace,
} from "../src/plugins/worker-workspace";
import { startImageEditor } from "../src/employees/employee-image-session";

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  execFile: jest.fn(),
}));

describe("managed media worker inputs", () => {
  const unprivileged = Boolean(process.geteuid?.());
  const actor = { projectId: randomUUID(), userId: randomUUID() };
  const image = "sha256:" + "a".repeat(64);
  const worker = new PluginWorker();
  const identity = "1000\n0\n0 461 1\n1 165536 65536\n";
  const grants: string[][] = [];
  let paths: ReturnType<typeof workspacePaths>;
  let text: jest.SpiedFunction<PluginWorker["text"]>;
  let denyAcl: boolean;

  beforeEach(() => {
    jest.replaceProperty(global, "process", {
      ...process,
      platform: "linux",
      geteuid: () => 461,
      env: {
        ...process.env,
        PROBOXAI_MANAGED_WORKSPACE_ROOT: resolve("private-workspaces"),
        PROBOXAI_ALLOWED_WORKSPACE_ROOTS: resolve("engineering"),
        PROBOXAI_PLUGIN_DOCKER_HOST: "unix:///run/user/461/docker.sock",
        PROBOXAI_PLUGIN_IMAGE: image,
        PROBOXAI_EMPLOYEE_IMAGE_WORKER: image,
      },
    } as NodeJS.Process);
    paths = workspacePaths(randomUUID());
    text = jest
      .spyOn(worker, "text")
      .mockResolvedValueOnce(identity)
      .mockResolvedValue("inputs-ok");
    grants.length = 0;
    denyAcl = false;
    jest.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const values = args[1] as string[];
      grants.push(values.slice(2));
      const callback = args.at(-1) as (error: Error | null) => void;
      callback(
        denyAcl && values[2] === paths.inputs
          ? new Error("private paths")
          : null,
      );
    }) as unknown as typeof execFile);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([true, false])(
    "grants the mapped worker read-only inputs with writable=%s",
    async (writable) => {
      await prepareEditorWorkspace(
        worker,
        actor,
        paths.work,
        writable,
        paths.work,
        { managedInputs: paths.inputs },
      );
      expect(grants).toEqual([
        [paths.work, "166535", writable ? "write" : "read"],
        [paths.inputs, "166535", "read"],
      ]);
      const [, args, options] = text.mock.calls[1]!;
      const { args: flags } = worker.command(actor, args, options);
      expect(flags).toContain("none");
      expect(flags.some((f) => f.includes("type=volume"))).toBe(false);
      for (const dir of new Set([paths.work, "/workspace"]))
        expect(flags).toContain(
          "type=bind,source=" +
            paths.inputs +
            ",target=" +
            dir +
            "/inputs,readonly",
        );
    },
  );

  it("limits permission changes to the matching managed workspace", async () => {
    for (const inputs of [
      paths.home,
      paths.work,
      workspacePaths(randomUUID()).inputs,
      join(paths.work, "inputs"),
    ]) {
      await expect(
        prepareEditorWorkspace(worker, actor, paths.work, true, paths.work, {
          managedInputs: inputs,
        }),
      ).rejects.toThrow("Invalid managed workspace");
    }
    expect(text).not.toHaveBeenCalled();
    await prepareEditorWorkspace(worker, actor, paths.work, true, paths.work);
    expect(grants).toEqual([[paths.work, "166535", "write"]]);
    expect(text.mock.calls[1]![1][1]).not.toContain("/workspace/inputs");
  });

  it("does not expose ACL diagnostics or launch a worker after a failed grant", async () => {
    denyAcl = true;
    await expect(
      prepareEditorWorkspace(worker, actor, paths.work, true, paths.work, {
        managedInputs: paths.inputs,
      }),
    ).rejects.toThrow("INPUT_PERMISSION_DENIED");
    expect(text).toHaveBeenCalledTimes(1);
  });

  it("also checks the mounted inputs on pre-provisioned workers without changing their ACLs", async () => {
    text
      .mockReset()
      .mockResolvedValueOnce("1000\n461\n0 0 4294967295")
      .mockResolvedValueOnce("");
    await expect(
      prepareEditorWorkspace(worker, actor, paths.work, true, paths.work, {
        managedInputs: paths.inputs,
      }),
    ).rejects.toBeInstanceOf(ManagedInputPermissionError);
    expect(grants).toHaveLength(0);
  });

  it("checks the dedicated offline Image Editor as its own identity before MCP startup", async () => {
    text.mockResolvedValueOnce("");
    const command = jest.spyOn(worker, "command");
    await expect(
      startImageEditor(
        worker,
        {
          cwd: paths.work,
          inputs: paths.inputs,
          sessionId: actor.projectId,
          authorize: async () => true,
          imageEditorFonts: false,
        },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(ManagedInputPermissionError);
    expect(text.mock.calls[1]![2]).toMatchObject({
      employee: { image, network: "none" },
      managedInputs: paths.inputs,
    });
    expect(command).not.toHaveBeenCalled();
  });

  (process.platform === "win32" ? it.skip : it)(
    "opens nested and hidden files and rejects unreadable or linked inputs without printing names",
    async () => {
      await prepareEditorWorkspace(
        worker,
        actor,
        paths.work,
        true,
        paths.work,
        { managedInputs: paths.inputs },
      );
      const script = text.mock.calls[1]![1][1]!.replaceAll(
        "/workspace",
        '"$1"',
      );
      const dir = await mkdtemp(join(tmpdir(), "media probe-"));
      const probe = () =>
        execFileSync("/bin/sh", ["-ec", script, "probe", dir], {
          cwd: dir,
          encoding: "utf8",
        });
      try {
        expect(probe()).toBe("");
        const nested = join(dir, "inputs", "sample.psd.layers", ".nested");
        await mkdir(nested, { recursive: true, mode: 0o700 });
        const file = join(nested, "private sample.png");
        await writeFile(file, "fixture", { mode: 0o400 });
        expect(probe()).toBe("inputs-ok");
        if (unprivileged) {
          await chmod(file, 0o000);
          expect(probe()).toBe("");
          await chmod(file, 0o400);
        }
        await symlink(file, join(nested, "link"));
        expect(probe()).toBe("");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
