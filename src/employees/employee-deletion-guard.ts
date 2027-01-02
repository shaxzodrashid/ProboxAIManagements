import { ForbiddenException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, matchesGlob, posix } from "node:path";

// Neither a general Session permission nor deletion review grants access to
// credentials, the application's trash, or runner control files.
const reserved = [
  ".env",
  ".env.*",
  "*.env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "auth.json",
  ".auth*",
  "credential",
  "credential.*",
  ".credential*",
  "credentials",
  "credentials.*",
  "secret",
  "secret.*",
  ".secret*",
  "secrets",
  "secrets.*",
  "token",
  "token.*",
  "tokens",
  "tokens.*",
  "password",
  "password.*",
  "passwords",
  "passwords.*",
  "api-key.*",
  "api_key.*",
  "apikey.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.kdbx",
  "*.jks",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  "id_dsa*",
  ".ssh",
  ".aws",
  ".azure",
  ".docker",
  ".kube",
  ".gnupg",
  ".git",
  ".agents",
  ".codex",
  ".proboxai*",
].flatMap((pattern) =>
  pattern.startsWith("*.")
    ? [pattern, "." + pattern, pattern.slice(1)]
    : pattern.startsWith(".") && !pattern.includes("*")
      ? [pattern, pattern + ".*"]
      : [pattern],
);

// Use the CLI's named, restricted filesystem policy for delegated Sessions.
// Its legacy read-only sandbox alone permits reads outside the project.
export const projectPermissionId = "probox_project";
export function projectPermissionConfig(linuxCli?: string) {
  // Bubblewrap re-execs this helper inside the restricted namespace. Only
  // the runner supplies it. Never grant its parent or interpret a glob.
  if (
    linuxCli !== undefined &&
    (!/^\/(?:[\w@.+-]+\/)*bin\/codex$/.test(linuxCli) ||
      posix.normalize(linuxCli) !== linuxCli)
  )
    throw new Error("Invalid project CLI executable");
  return {
    default_permissions: projectPermissionId,
    permissions: {
      [projectPermissionId]: {
        filesystem: {
          ":minimal": "read",
          ...(linuxCli ? { [linuxCli]: "read" } : {}),
          // The macOS sandbox includes these shared scratch roots by default.
          // Deny them explicitly, including for reads through project links.
          "/private/tmp": "deny",
          "/private/var/tmp": "deny",
          ":workspace_roots": {
            ".": "read",
            // Linux expands deny globs to regular files. Matching a directory
            // name alone leaves its children (for example .ssh/config) visible.
            ...Object.fromEntries(
              // The native Linux glob matcher is case-sensitive. Use ASCII
              // character classes as well as the plain names used on macOS.
              reserved
                .flatMap((name) => [
                  name,
                  name.replace(
                    /[a-z]/g,
                    (c) => "[" + c + c.toUpperCase() + "]",
                  ),
                ])
                .flatMap((name) => [
                  ["**/" + name, "deny"],
                  ["**/" + name + "/**", "deny"],
                ]),
            ),
          },
        },
        network: { enabled: false },
      },
    },
    shell_environment_policy: {
      include_only: [
        "PATH",
        "HOME",
        "LANG",
        "LC_*",
        "TERM",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
      ],
    },
  };
}

export function validDeletionPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= 240 &&
    !/[\\:*?"<>|\p{C}]/u.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          !!part &&
          part.trim() === part &&
          !part.endsWith(".") &&
          !reserved.some((pattern) => matchesGlob(part.toLowerCase(), pattern)),
      )
  );
}

const changed = () => new ForbiddenException("Project file review changed");
export const mutationRevision = (s: BigIntStats) =>
  [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.mode, s.nlink].join(":");

// Directory ctime/mtime can change when a different approved sibling is moved.
// Bind identity and permissions for every ancestor, and the full revision for
// the target. The publisher reopens this same chain using directory handles.
export async function mutationParents(root: string, path: string) {
  if (!isAbsolute(root) || (await realpath(root)) !== root) throw changed();
  const parents: string[] = [];
  let cursor = root;
  for (const part of ["", ...path.split("/").slice(0, -1)]) {
    if (part) cursor = join(cursor, part);
    const stat = await lstat(cursor, { bigint: true });
    if (!stat.isDirectory()) throw changed();
    parents.push([stat.dev, stat.ino, stat.mode].join(":"));
  }
  if ((await realpath(cursor)) !== cursor) throw changed();
  return parents;
}

export async function mutationFile(root: string, path: string) {
  if (!validDeletionPath(path)) throw changed();
  const parents = await mutationParents(root, path);
  const file = join(root, path);
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (await realpath(file)) !== file)
    throw changed();
  const key = mutationRevision(stat);
  const version = createHash("sha256")
    .update(JSON.stringify([root, path, parents, key]))
    .digest("hex");
  return {
    parents,
    key,
    version,
    size: Number(stat.size),
    changedAt: Math.floor(
      Math.max(
        Number(stat.ctimeNs / 1000000n),
        Number(stat.mtimeNs / 1000000n),
      ),
    ),
  };
}

// Only opaque versions leave this boundary. A missing target, broken link,
// inaccessible directory or changed file must not reveal host details.
export async function captureDeletionVersions(
  root: string | undefined,
  paths: readonly string[],
  reviewedAt?: Date,
) {
  if (
    !root ||
    !paths.length ||
    paths.length > 20 ||
    new Set(paths).size !== paths.length
  )
    throw changed();
  try {
    const versions: string[] = [];
    for (const path of paths) {
      const file = await mutationFile(root, path);
      if (reviewedAt && file.changedAt > reviewedAt.getTime()) throw changed();
      versions.push(file.version);
    }
    return versions;
  } catch {
    throw changed();
  }
}

export async function verifyDeletionTargets(
  root: string,
  paths: readonly string[],
  reviewedAt: Date | null,
  expected: readonly string[],
) {
  if (
    !reviewedAt ||
    !Number.isFinite(reviewedAt.getTime()) ||
    expected?.length !== paths.length
  )
    throw changed();
  const versions = await captureDeletionVersions(root, paths, reviewedAt);
  if (versions.some((version, index) => version !== expected[index]))
    throw changed();
}
