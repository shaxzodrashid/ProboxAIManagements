import { Logger } from "@nestjs/common";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const logger = new Logger("PluginWorkerInput");

export async function stageWorkerInput(source: string) {
  // The service and its rootless Docker daemon may have separate /tmp mounts.
  const root = join(homedir(), ".proboxai");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "worker-input-"));
  const path = join(dir, "input");
  const dispose = async () => {
    try {
      await rm(path, { force: true });
      await rmdir(dir);
    } catch {
      logger.warn("Could not clean up a staged plugin worker input");
    }
  };
  try {
    // mkdtemp restricts host traversal to the service user. Docker mounts only
    // the copy, which its namespaced non-root worker needs to be able to read.
    await copyFile(source, path, constants.COPYFILE_EXCL);
    await chmod(path, 0o644);
    return { path, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
