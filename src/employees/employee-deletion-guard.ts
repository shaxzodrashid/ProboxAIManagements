import { ForbiddenException } from "@nestjs/common";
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
              reserved.flatMap((name) => [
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

/** A launch-time check of declared paths. The runner must still enforce writes at the point of use. */
export async function verifyDeletionTargets(
  root: string,
  paths: readonly string[],
  reviewedAt: Date | null,
) {
  const changed = () => new ForbiddenException("Project file review changed");
  if (
    !reviewedAt ||
    !Number.isFinite(reviewedAt.getTime()) ||
    !isAbsolute(root) ||
    !paths.length ||
    paths.length > 20 ||
    !paths.every(validDeletionPath)
  )
    throw changed();
  try {
    if ((await realpath(root)) !== root) throw changed();
    for (const relative of paths) {
      const parts = relative.split("/");
      let cursor = root;
      for (const part of parts.slice(0, -1)) {
        cursor = join(cursor, part);
        if (!(await lstat(cursor)).isDirectory()) throw changed();
      }
      const file = join(cursor, parts[parts.length - 1]!);
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        Math.floor(Math.max(stat.ctimeMs, stat.mtimeMs)) >
          reviewedAt.getTime() ||
        (await realpath(file)) !== file
      )
        throw changed();
    }
  } catch {
    // Do not return host paths, filesystem details, or which targets exist.
    throw changed();
  }
}
