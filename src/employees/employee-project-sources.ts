import { HttpException } from "@nestjs/common";
import type { ProjectEmployee } from "@prisma/client";
import { basename, join } from "node:path";
import type { PrismaService } from "../prisma/prisma.service";
import { WorkspacePathPolicy } from "../storage/workspace-path-policy.service";
import { ownedEmployee, ownerOf, type Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import {
  projectPathReader,
  visibleProjectPath,
} from "./employee-project-lookup";
import type { SearchHit, SourceRef } from "./employee-search";

type Scope = Pick<ProjectEmployee, "projectId" | "ownerId" | "workspaceId"> & {
  id?: string;
  capabilities?: string[];
};

async function authorizedRoot(tx: Tx, e: Scope, grants: Set<string>) {
  if (!e.capabilities?.includes("search")) return;
  return employeeProjectRoot(tx, e, grants);
}

export async function employeeProjectRoot(
  tx: Tx,
  e: Scope,
  grants: Set<string>,
) {
  if (!e.id || !grants.has("projects.files.read")) return;
  const project = await tx.project.findFirst({
    where: {
      id: e.projectId,
      workspaceId: e.workspaceId,
      status: "READY",
      archivedAt: null,
      department: { workspaceId: e.workspaceId, status: "ACTIVE" },
      members: { some: { userId: e.ownerId } },
      employees: { some: { id: e.id, ownerId: e.ownerId } },
    },
    select: { directoryName: true, department: { select: { homePath: true } } },
  });
  if (
    !project?.directoryName ||
    [".", ".."].includes(project.directoryName) ||
    /[\\/\0:]/.test(project.directoryName)
  )
    return;
  try {
    const home = new WorkspacePathPolicy().validateDepartmentHome(
      project.department.homePath,
    );
    return join(home, project.directoryName);
  } catch {
    return;
  }
}

// A stable opaque UUID identifies this name in this project. The private
// relative path is kept only on the receipt, never in the public id or URL.
function pathId(project: string, path: string) {
  const hex = fingerprint(["project_path", project, path]);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

export async function readTurnProjectPath(
  db: PrismaService,
  e: ProjectEmployee,
  input: { path?: unknown; offset?: unknown; metadataOnly?: unknown },
) {
  const unavailable = { result: { unavailable: true }, refs: [] };
  const { path, offset = 0, metadataOnly = false } = input;
  if (
    !visibleProjectPath(path) ||
    typeof metadataOnly !== "boolean" ||
    (metadataOnly && input.offset !== undefined) ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 2147483647
  )
    return unavailable;
  const current = () =>
    db.$transaction(
      async (tx) => {
        const { employee, grants } = await ownedEmployee(
          tx,
          ownerOf(e),
          e.projectId,
        );
        if (
          employee.id !== e.id ||
          employee.revision !== e.revision ||
          employee.paused
        )
          return;
        return authorizedRoot(tx, employee, grants);
      },
      { isolationLevel: "RepeatableRead" },
    );
  try {
    // Read bytes outside the worker fence. The worker revalidates the exact
    // receipt before the observation enters model context and again at commit.
    const root = await current();
    if (!root) return unavailable;
    const read = await projectPathReader(root);
    const lookup = await read?.(path, metadataOnly ? "metadata" : offset);
    if (!lookup?.result || (await current()) !== root) return unavailable;
    return {
      result: { scope: "project_directory", path, ...lookup.result },
      refs: [
        {
          type: "project_path",
          id: pathId(e.projectId, path),
          version: lookup.version,
          projectPath: {
            employeeId: e.id,
            path,
            ...(metadataOnly && lookup.kind === "file"
              ? { metadataOnly: true as const }
              : {}),
          },
        },
      ],
    };
  } catch (err) {
    if (!(err instanceof HttpException)) throw err;
    return unavailable;
  }
}

// Hydrate only previously observed names. No project files enter the search
// index and no source projection contains their bytes or an absolute path.
export async function projectPathSources(
  tx: Tx,
  e: Scope,
  grants: Set<string>,
  refs: SourceRef[],
): Promise<SearchHit[]> {
  // Check a shared path once per batch, accepting versions only from this
  // employee's validated receipts (including stale and current notes).
  const paths = new Map<string, Set<string>>();
  for (const r of refs) {
    if (
      r.type !== "project_path" ||
      !r.projectPath ||
      r.projectPath.employeeId !== e.id
    )
      continue;
    const { path } = r.projectPath;
    if (!visibleProjectPath(path) || pathId(e.projectId, path) !== r.id)
      continue;
    const versions = paths.get(path) ?? new Set<string>();
    versions.add(r.version);
    paths.set(path, versions);
  }
  if (!paths.size) return [];
  const root = await authorizedRoot(tx, e, grants);
  const read = root && (await projectPathReader(root));
  if (!read) return [];
  const hits: SearchHit[] = [];
  for (const [path, versions] of paths) {
    const file = await read(path);
    if (!file || !versions.has(file.version)) continue;
    hits.push({
      type: "project_path",
      id: pathId(e.projectId, path),
      version: file.version,
      title: path ? basename(path) : "Project files",
      excerpt:
        file.kind === "missing"
          ? "Path not found"
          : file.kind === "directory"
            ? "Project directory"
            : "Project file",
      at: file.at,
      href: "/projects/" + e.projectId + "/files",
    });
  }
  return hits;
}
