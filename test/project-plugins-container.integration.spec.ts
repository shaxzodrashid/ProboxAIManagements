import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { PluginWorker, workerInputPath } from "../src/plugins/plugin-worker";
import { access, chmod, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os = require("node:os");
import { dirname, join } from "node:path";
import { profileId } from "../src/plugins/plugin-types";
import { importPluginThread } from "../src/plugins/plugin-history";
import { stageWorkerInput } from "../src/plugins/worker-input";

const image = process.env.PROBOXAI_PLUGIN_TEST_IMAGE;
(image ? it : it.skip)(
  "mounts only the current user's project profile in a real Linux container",
  async () => {
    const previous = process.env.PROBOXAI_PLUGIN_IMAGE;
    process.env.PROBOXAI_PLUGIN_IMAGE = image;
    const alice = { projectId: randomUUID(), userId: randomUUID() };
    const bob = { ...alice, userId: randomUUID() },
      anotherProject = { ...alice, projectId: randomUUID() };
    const worker = new PluginWorker(),
      actors = [alice, bob, anotherProject];
    const probe = (actor: typeof alice, command: string) =>
      worker.text(actor, ["-c", command], { entrypoint: "sh" });
    const root = await mkdtemp(join(os.tmpdir(), "probox-worker-mount-"));
    const cwd = join(root, "workspace");
    const input = join(root, "catalog.json");
    const codexHome = join(root, ".codex");
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    const homedir = jest.spyOn(os, "homedir").mockReturnValue(root);
    try {
      await mkdir(cwd);
      await chmod(cwd, 0o755);
      await writeFile(join(cwd, "workspace-file"), "fixture");
      await writeFile(input, "fixture-model-catalog", { mode: 0o600 });
      const catalog = await stageWorkerInput(input);
      try {
        const mounted = await worker.text(
          alice,
          [
            "-c",
            'test -f workspace-file && test -f /workspace/workspace-file && test ! -w /workspace && cat "$1"',
            "sh",
            workerInputPath(catalog.path),
          ],
          {
            entrypoint: "sh",
            cwd,
            mounts: [catalog.path],
            writable: false,
            imageEditorWorkspace: true,
          },
        );
        expect(mounted).toBe("fixture-model-catalog");
      } finally {
        await catalog.dispose();
      }
      await expect(access(catalog.path)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const thread = "01890f3a-89f0-71e2-8a0b-0123456789ab";
      const date = new Date(
        parseInt(thread.replaceAll("-", "").slice(0, 12), 16),
      )
        .toISOString()
        .slice(0, 10)
        .replaceAll("-", "/");
      const destination = `sessions/${date}/rollout-fixture-${thread}.jsonl`;
      const native = join(codexHome, destination);
      await mkdir(dirname(native), { recursive: true });
      await writeFile(native, '{"type":"session_meta"}\n', { mode: 0o600 });
      await importPluginThread(worker, alice, thread);
      await expect(
        worker.text(
          alice,
          [
            "-c",
            'file="$CODEX_HOME/$1"; test "$(stat -c %a "$file")" = 600 && cat "$file"',
            "sh",
            destination,
          ],
          { entrypoint: "sh" },
        ),
      ).resolves.toBe('{"type":"session_meta"}\n');
      await expect(
        worker.text(
          bob,
          ["-c", 'test ! -f "$CODEX_HOME/$1"', "sh", destination],
          { entrypoint: "sh" },
        ),
      ).resolves.toBe("");
      await probe(
        alice,
        'set -eu; test ! -S /var/run/docker.sock; mkdir -p "$CODEX_HOME"; umask 077; echo alice-fixture > "$CODEX_HOME/fixture-identity"',
      );
      await probe(
        bob,
        'set -eu; test ! -f "$CODEX_HOME/fixture-identity"; mkdir -p "$CODEX_HOME"; echo bob-fixture > "$CODEX_HOME/fixture-identity"',
      );
      await probe(anotherProject, 'test ! -f "$CODEX_HOME/fixture-identity"');
      expect(
        (await probe(alice, 'cat "$CODEX_HOME/fixture-identity"')).trim(),
      ).toBe("alice-fixture");
      expect(
        (await probe(bob, 'cat "$CODEX_HOME/fixture-identity"')).trim(),
      ).toBe("bob-fixture");
    } finally {
      homedir.mockRestore();
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
      if (previous === undefined) delete process.env.PROBOXAI_PLUGIN_IMAGE;
      else process.env.PROBOXAI_PLUGIN_IMAGE = previous;
      for (const actor of actors)
        execFileSync(
          "docker",
          ["volume", "rm", "--force", "probox-plugin-" + profileId(actor)],
          { stdio: "ignore" },
        );
    }
  },
  90000,
);
