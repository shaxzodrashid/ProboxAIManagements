import { ConflictException } from "@nestjs/common";
import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { PluginActor } from "./plugin-types";
import { PluginWorker, workerInputPath } from "./plugin-worker";
import { stageWorkerInput } from "./worker-input";

function copyRollout(source: string, destination: string) {
  const fs: typeof import("node:fs") = require("node:fs");
  const path: typeof import("node:path") = require("node:path");
  const target = path.join(process.env.CODEX_HOME!, destination);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = target + "." + require("node:crypto").randomUUID();
  try {
    fs.copyFileSync(source, temporary);
    fs.chmodSync(temporary, 0o600);
    fs.linkSync(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// The session service supplies the saved native UUID after its task-manager and
// project checks. Mount only that session's regular rollout into the private worker.
export async function importPluginThread(
  worker: PluginWorker,
  actor: PluginActor,
  threadId: string,
) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      threadId,
    )
  )
    throw new ConflictException(
      "Legacy thread cannot be imported into a plugin profile",
    );
  const day = new Date(
    Number.parseInt(threadId.replaceAll("-", "").slice(0, 12), 16),
  );
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const root = await realpath(join(home, "sessions"));
  // Rollout directories use the host's calendar date. Cover timezone boundaries.
  for (const delta of [0, -86400000, 86400000]) {
    const parts = new Date(day.getTime() + delta)
      .toISOString()
      .slice(0, 10)
      .split("-");
    const folder = join(root, ...parts);
    const entries = await readdir(folder, { withFileTypes: true }).catch(
      () => [],
    );
    const entry = entries.find(
      (e) =>
        e.isFile() &&
        e.name.startsWith("rollout-") &&
        e.name.endsWith("-" + threadId + ".jsonl"),
    );
    if (!entry) continue;
    const file = await realpath(join(folder, entry.name));
    if (dirname(file) !== folder || !file.startsWith(root + sep))
      throw new ConflictException("Invalid rollout location");
    const dest = ["sessions", ...parts, basename(file)].join("/");
    const input = await stageWorkerInput(file);
    try {
      await worker.text(
        actor,
        [
          "-e",
          "(" + copyRollout.toString() + ")(process.argv[1],process.argv[2])",
          workerInputPath(input.path),
          dest,
        ],
        { entrypoint: "node", mounts: [input.path] },
      );
    } finally {
      await input.dispose();
    }
    return;
  }
  throw new ConflictException(
    "Existing Codex thread history is unavailable for plugin execution",
  );
}
