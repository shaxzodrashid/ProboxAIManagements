import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { PluginWorker, workerInputPath } from "../src/plugins/plugin-worker";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileId } from "../src/plugins/plugin-types";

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
    const cwd = await mkdtemp(join(tmpdir(), "probox-worker-mount-"));
    const input = join(cwd, "catalog.json");
    try {
      await writeFile(input, "fixture-model-catalog");
      const mounted = await worker.text(
        alice,
        [
          "-c",
          'test -f catalog.json && test -f /workspace/catalog.json && test ! -w /workspace/catalog.json && cat "$1"',
          "sh",
          workerInputPath(input),
        ],
        {
          entrypoint: "sh",
          cwd,
          mounts: [input],
          writable: false,
          imageEditorWorkspace: true,
        },
      );
      expect(mounted).toBe("fixture-model-catalog");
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
      await rm(cwd, { recursive: true, force: true });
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
