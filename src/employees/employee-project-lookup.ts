import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { historyRedactor, historyText } from "../sessions/session-history";
import { WorkspacePathPolicy } from "../storage/workspace-path-policy.service";
import { fingerprint } from "./employee-contract";
import { validDeletionPath } from "./employee-deletion-guard";

const policy = new WorkspacePathPolicy();
const maxBytes = 128 * 1024;
const maxEntries = 128;
const pageSize = 20;

// Use at least the same exclusions as the project change tool. Hidden
// entries and names containing recognizable credentials are never listed.
export function visibleProjectPath(
  value: unknown,
  redact = historyText,
): value is string {
  return (
    value === "" ||
    (validDeletionPath(value) &&
      !/(?:^|\/)\./u.test(value) &&
      !/(?:^|[/_.-])(?:credentials?|secrets?|tokens?|passwords?|api[_-]?keys?)(?:[/_.-]|$)/iu.test(
        value,
      ) &&
      redact(value) === value)
  );
}

// Linux: resolve each name at an already-open parent descriptor. On macOS
// O_NOFOLLOW_ANY (sys/fcntl.h, not exported by node:fs) covers every
// component in a single open. Never fall back to following intermediate links.
const flags =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW);
function directoryPath(dir: FileHandle, name: string) {
  return process.platform === "linux" ? "/proc/self/fd/" + dir.fd : name;
}

async function openRoot(root: string) {
  if (process.platform === "darwin")
    return open(root, flags | constants.O_DIRECTORY);
  if (process.platform !== "linux") throw new Error();
  let dir = await open("/", flags | constants.O_DIRECTORY);
  for (const segment of root.split("/").filter(Boolean)) {
    const parent = dir;
    try {
      dir = await open(
        join(directoryPath(parent, root), segment),
        flags | constants.O_DIRECTORY,
      );
    } finally {
      await parent.close();
    }
  }
  return dir;
}

const identity = (s: BigIntStats) => [s.dev, s.ino].join(":");
const revision = (s: BigIntStats) =>
  [identity(s), s.ctimeNs, s.mtimeNs, s.size, s.mode, s.nlink].join(":");
// A successful publish changes the link count and ctime. Record the
// remaining identity on the private descriptor before the publish.
export const projectPublishIdentity = (s: BigIntStats) =>
  [identity(s), s.mtimeNs, s.size, s.mode].join(":");

async function list(directory: string, path: string, offset: number) {
  const entries: { name: string; kind: string }[] = [];
  const redact = historyRedactor();
  let scanned = 0;
  for await (const entry of await opendir(directory)) {
    if (++scanned > maxEntries) break;
    const name = entry.name;
    if (
      !visibleProjectPath(path ? path + "/" + name : name, redact) ||
      (!entry.isDirectory() && !entry.isFile())
    )
      continue;
    const stat = await lstat(join(directory, name));
    if (stat.isDirectory()) entries.push({ name, kind: "directory" });
    else if (stat.isFile() && stat.nlink === 1)
      entries.push({ name, kind: "file" });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const next = offset + pageSize;
  return {
    kind: "directory",
    entries: entries.slice(offset, next),
    nextOffset: next < entries.length ? next : null,
    limited: scanned > maxEntries,
  };
}

// A writer can advance a directory listing only if its own entry is the
// sole change. Keep the comparison bounded and private, including hidden
// siblings in the fingerprint without returning their names to the model.
type DirectoryComparison = {
  changing: string;
  listed: boolean;
  movingToTrash?: boolean;
};
async function compareDirectory(
  directory: string,
  { changing, listed, movingToTrash }: DirectoryComparison,
  parents: string[],
  stat: BigIntStats,
) {
  const siblings: string[] = [];
  if (!changing || [".", ".."].includes(changing) || /[/\\]/.test(changing))
    throw new Error();
  const target = await lstat(join(directory, changing), { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return;
      throw error;
    },
  );
  // An exact negative lookup did not observe the parent listing. Keep it
  // independent of both the number and state of unrelated siblings.
  if (listed) {
    for await (const entry of await opendir(directory)) {
      if (entry.name === changing) continue;
      if (siblings.length >= maxEntries) throw new Error();
      const item = await lstat(join(directory, entry.name), { bigint: true });
      // A root-level Trash move also updates the contents of this private
      // directory. Its identity and permissions must still be unchanged.
      const key =
        movingToTrash && entry.name === ".proboxai-trash" && item.isDirectory()
          ? [identity(item), item.mode, item.uid, item.gid].join(":")
          : revision(item);
      siblings.push(JSON.stringify([entry.name, key]));
    }
  }
  return {
    target: !target
      ? undefined
      : target.isDirectory()
        ? "directory"
        : target.isFile() && target.nlink === 1n
          ? "file"
          : "other",
    published: target && projectPublishIdentity(target),
    fingerprint: fingerprint([
      parents,
      [stat.mode, stat.uid, stat.gid].join(":"),
      siblings.sort(),
    ]),
  };
}

type ReadMode = number | "check" | "metadata" | DirectoryComparison;

async function textPage(
  handle: FileHandle,
  size: number,
  offset: number | "check",
) {
  const file = { kind: "file", size };
  if (size > maxBytes) return { ...file, metadataOnly: "too_large" };
  const bytes = Buffer.alloc(size + 1);
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
  if (bytesRead !== size) throw new Error();
  const data = bytes.subarray(0, size);
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch {
    return { ...file, metadataOnly: "binary" };
  }
  if (decoded.includes("\0")) return { ...file, metadataOnly: "binary" };
  // A value may be multiline or contain escaped quotes. Don't try to
  // redact part of a program or config file. Match credential suffixes
  // so clientSecret, refresh_token and prefixed env keys are covered too.
  if (
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|secret|(?:api|private|access)[_-]?key|token|authorization|(?:database|db)[_-]?url)["'`\]]*\s*(?::|=(?![=>]))/iu.test(
      decoded,
    )
  )
    throw new Error();
  // Redact before pagination so secrets split across pages cannot leak.
  const safe = historyText(decoded);
  // Never run a modified program. Reject sensitive input instead of
  // rewriting it and claiming to have checked the owner's actual files.
  if (offset === "check") {
    if (safe !== decoded) throw new Error();
    return { ...file, text: decoded };
  }
  const text = safe
    .slice(offset, offset + 6000)
    .replace(/[\uD800-\uDBFF]$/u, "");
  const next = offset + text.length;
  return {
    ...file,
    offset,
    text,
    nextOffset: next < safe.length ? next : null,
  };
}

// Omitting offset probes identity and readability only, without loading
// file contents during evidence checks in a database transaction.
async function observe(root: string, path: string, offset?: ReadMode) {
  if (!visibleProjectPath(path)) throw new Error();
  const { normalized, target } = policy.resolveProjectRelative(
    root,
    path,
    true,
  );
  if (normalized !== path) throw new Error();
  let handle = await openRoot(root);
  try {
    let cursor = root;
    let stat = await handle.stat({ bigint: true });
    const chain = [revision(stat)];
    const parents = [identity(stat)];
    for (const part of path ? path.split("/") : []) {
      if (!stat.isDirectory()) throw new Error();
      const file = join(directoryPath(handle, cursor), part);
      cursor = join(cursor, part);
      const before = await lstat(file, { bigint: true }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return null;
      });
      if (!before)
        return {
          kind: "missing",
          at: stat.mtime.toISOString(),
          version: fingerprint([root, path, cursor, parents, "missing"]),
          chain,
          result: { kind: "missing" },
        };
      if (!before.isDirectory() && (!before.isFile() || before.nlink !== 1n))
        throw new Error();
      const parent = handle;
      handle = await open(
        file,
        flags | (before.isDirectory() ? constants.O_DIRECTORY : 0),
      );
      await parent.close();
      stat = await handle.stat({ bigint: true });
      if (revision(before) !== revision(stat)) throw new Error();
      chain.push(revision(stat));
      if (stat.isDirectory()) parents.push(identity(stat));
    }
    const directory = stat.isDirectory();
    if (directory && offset === "check") throw new Error();
    const comparison =
      directory && typeof offset === "object"
        ? await compareDirectory(
            directoryPath(handle, target),
            offset,
            parents,
            stat,
          )
        : undefined;
    const result =
      offset === undefined || typeof offset === "object"
        ? undefined
        : offset === "metadata"
          ? directory
            ? { kind: "directory", metadataOnly: true }
            : { kind: "file", metadataOnly: true, size: Number(stat.size) }
          : directory && typeof offset === "number"
            ? await list(directoryPath(handle, target), path, offset)
            : await textPage(handle, Number(stat.size), offset);
    if (revision(stat) !== revision(await handle.stat({ bigint: true })))
      throw new Error();
    return {
      kind: directory ? "directory" : "file",
      published: projectPublishIdentity(stat),
      at: stat.mtime.toISOString(),
      version: fingerprint([root, path, parents, revision(stat)]),
      chain,
      comparison,
      result,
    };
  } finally {
    await handle.close();
  }
}

export async function projectPathReader(root: string) {
  const checked = await policy.executionDirectory(root, false);
  if (!checked.valid || checked.normalizedPath !== root) return;
  return async (path: string, offset?: ReadMode) => {
    try {
      const observation = await observe(root, path, offset);
      if (offset !== undefined) {
        // A stable descriptor alone does not prove the name still refers to
        // it. Walk from the project again, including on a negative lookup.
        const after = await observe(root, path);
        if (
          after.version !== observation.version ||
          after.chain.join("/") !== observation.chain.join("/")
        )
          return;
      }
      return observation;
    } catch {
      // Never disclose local paths, errno details, or a false "missing".
      return;
    }
  };
}
