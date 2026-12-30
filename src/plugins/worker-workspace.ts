import { execFile } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { workspacePaths } from "../library/library-workspace";
import {
  type LaunchOptions,
  PluginWorker,
  workerInputPath,
} from "./plugin-worker";
import type { PluginActor } from "./plugin-types";
import { WorkerStartupError } from "./worker-startup";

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

export class ManagedInputPermissionError extends Error {
  constructor() {
    super("INPUT_PERMISSION_DENIED");
  }
}

async function grantAccess(path: string, uid: number, writable: boolean) {
  await run(
    "python3",
    [
      "-I",
      resolve(__dirname, "../../deploy/worker-workspace-acl.py"),
      path,
      String(uid),
      writable ? "write" : "read",
    ],
    { timeout: 120_000, maxBuffer: 4096 },
  );
}

// Check the bind as the worker, including retained inputs and nested PSD
// sidecars. Return only a fixed marker. Never include a path in a runner error.
const checkInputs = String.raw`
if test -d /workspace/inputs && find /workspace/inputs -exec sh -ec '
  for path do
    test ! -L "$path" || exit 1
    if test -d "$path"; then
      test -r "$path" && test -x "$path" || exit 1
    else
      test -f "$path" || exit 1
      : < "$path"
    fi
  done
' check-inputs {} + 2>/dev/null; then
  printf inputs-ok
fi`;

export async function prepareEditorWorkspace(
  worker: PluginWorker,
  actor: PluginActor,
  cwd: string,
  writable: boolean,
  apiOwnedFile: string,
  {
    employee,
    managedInputs,
  }: Pick<LaunchOptions, "employee" | "managedInputs"> = {},
) {
  if (managedInputs !== undefined) {
    const paths = workspacePaths(basename(dirname(cwd)));
    if (cwd !== paths.work || managedInputs !== paths.inputs)
      throw new Error("Invalid managed workspace");
  }
  const probe = {
    entrypoint: "/bin/sh",
    workspaceProbe: true,
    ...(employee ? { employee } : {}),
  };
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
          { ...probe, mounts: [apiOwnedFile] },
        ),
        process.geteuid!(),
      )
    : null;
  if (uid !== null) {
    try {
      await grantAccess(cwd, uid, writable);
    } catch {
      throw new Error(
        "Could not prepare project access for the media worker. Check project ownership and POSIX ACL support.",
      );
    }
    // This sibling is not covered by the work directory's ACL. Never grant
    // access to the workspace parent or inherit write access onto inputs.
    if (managedInputs) {
      try {
        await grantAccess(managedInputs, uid, false);
      } catch {
        throw new ManagedInputPermissionError();
      }
    }
  }
  const checkWorkspace = writable
    ? 'test -r . && test -x . && d=$(mktemp -d /workspace/.proboxai-write-XXXXXXXX) && rmdir -- "$d"'
    : "test -r /workspace && test -x /workspace";
  let result: string;
  try {
    result = await worker.text(
      actor,
      [
        "-ec",
        checkWorkspace + " || exit 1" + (managedInputs ? checkInputs : ""),
      ],
      {
        ...probe,
        cwd,
        writable,
        imageEditorWorkspace: true,
        managedInputs,
      },
    );
  } catch (error) {
    if (error instanceof WorkerStartupError) throw error;
    throw new Error(
      "The media worker cannot access the selected project directory in this session mode.",
    );
  }
  if (managedInputs && result !== "inputs-ok")
    throw new ManagedInputPermissionError();
}
