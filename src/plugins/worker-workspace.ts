import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { PluginWorker, workerInputPath } from "./plugin-worker";
import type { PluginActor } from "./plugin-types";

const run = promisify(execFile);

// stat observes an API-owned staged file through this very daemon. A rootful
// identity map (or a daemon running as a different user) is not evidence that
// a numeric host UID belongs to our rootless worker.
export function rootlessWorkspaceUid(output: string, serviceUid: number) {
  const [uid, fileOwner, ...lines] = output.trim().split(/\r?\n/);
  const ranges = lines.map((l) => l.trim().split(/\s+/));
  if (
    !uid ||
    !fileOwner ||
    !/^\d+$/.test(uid) ||
    !/^\d+$/.test(fileOwner) ||
    !ranges.length ||
    ranges.some((r) => r.length !== 3 || r.some((n) => !/^\d+$/.test(n)))
  )
    throw new Error("Invalid plugin worker UID mapping");
  if (!serviceUid || fileOwner !== "0" || Number(uid) === 0) return null;
  const map = ranges.map((r) => r.map(Number));
  if (
    !map.some(
      ([inside, outside, length]) =>
        inside === 0 && outside === serviceUid && length === 1,
    )
  )
    return null;
  for (const [inside, outside, length] of map as [number, number, number][]) {
    if (inside > 0 && Number(uid) >= inside && Number(uid) - inside < length) {
      const host = outside + Number(uid) - inside;
      if (
        host > 0 &&
        host < 0xffffffff &&
        host !== serviceUid &&
        host !== 65534
      )
        return host;
    }
  }
  throw new Error("Plugin worker UID is outside its rootless mapping");
}

export async function prepareEditorWorkspace(
  worker: PluginWorker,
  actor: PluginActor,
  cwd: string,
  writable: boolean,
  apiOwnedFile: string,
  employee?: { image: string; network: string },
) {
  const endpoint =
    process.env.PROBOXAI_PLUGIN_DOCKER_HOST ?? process.env.DOCKER_HOST;
  const localLinux =
    process.platform === "linux" &&
    (!endpoint || endpoint.startsWith("unix:///"));
  const uid = localLinux
    ? rootlessWorkspaceUid(
        await worker.text(
          actor,
          [
            "-ec",
            'id -u; stat -c %u -- "$1"; cat /proc/self/uid_map',
            "worker-identity",
            workerInputPath(apiOwnedFile),
          ],
          {
            entrypoint: "/bin/sh",
            mounts: [apiOwnedFile],
            ...(employee ? { employee } : {}),
          },
        ),
        process.geteuid!(),
      )
    : null;
  if (uid !== null) {
    try {
      await run(
        "python3",
        [
          "-I",
          resolve(__dirname, "../../deploy/worker-workspace-acl.py"),
          cwd,
          String(uid),
          writable ? "write" : "read",
        ],
        { timeout: 120_000, maxBuffer: 4096 },
      );
    } catch {
      throw new Error(
        "Could not prepare project access for the Image Editor worker. Check project ownership and POSIX ACL support.",
      );
    }
  }
  // Check the actual mount as the actual worker, including pre-provisioned
  // rootful installations. Do not turn an inaccessible directory into an MCP
  // INTERNAL_ERROR or start a turn with a silently different sandbox.
  try {
    await worker.text(
      actor,
      [
        "-ec",
        writable
          ? 'test -r . && test -x . && d=$(mktemp -d /workspace/.proboxai-write-XXXXXXXX) && rmdir -- "$d"'
          : "test -r /workspace && test -x /workspace",
      ],
      {
        entrypoint: "/bin/sh",
        cwd,
        writable,
        imageEditorWorkspace: true,
        ...(employee ? { employee } : {}),
      },
    );
  } catch {
    throw new Error(
      "The Image Editor worker cannot access the selected project directory in this session mode.",
    );
  }
}
