import { ConflictException, ForbiddenException } from "@nestjs/common";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PrismaService } from "../prisma/prisma.service";
import { DurableFileDeletion } from "../projects/durable-file-deletion";
import { fencedProjectFilesystem } from "../projects/project-lifecycle-lock";
import type { Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import { commitProjectMutation } from "./employee-project-mutation";
import type {
  ProjectMutation,
  prepareProjectReceipts,
} from "./employee-project-receipts";
import {
  mutationFile,
  mutationParents,
  validDeletionPath,
  verifyDeletionTargets,
} from "./employee-deletion-guard";

// The Session's shell and every project bind mount remain read-only. Only
// this handler, owned by the server, can publish a project file change.
export const projectChangeTool = {
  type: "function",
  name: "project_change",
  description:
    "Change one file inside the current project. Use create for a new UTF-8 file, mkdir for one new directory, edit to replace one exact, unique passage, or trash for one approved file or a disposable build/scratch file you just created. Use empty strings for unused before and after fields. Read the file first. No overwrites, erasing a file by editing, credentials, links, directory moves or recursive deletes. Report an unconfirmed result instead of assuming success.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["operation", "path", "before", "after"],
    properties: {
      operation: { type: "string", enum: ["create", "edit", "mkdir", "trash"] },
      path: {
        type: "string",
        description: "Exact project-relative file or directory",
      },
      before: {
        type: "string",
        description: "Unique original text for edit only",
      },
      after: {
        type: "string",
        description: "New content for create, or replacement text for edit",
      },
    },
  },
};

type Authority = {
  workId: string;
  approved: string[];
  deletionVersions: string[];
  reviewedAt: Date | null;
  canDelete: boolean;
  prepareChange: (
    change: ProjectMutation,
  ) => ReturnType<typeof prepareProjectReceipts>;
};

export type ProjectChange = (
  input: unknown,
  active: () => boolean,
) => Promise<void>;

const changed = () =>
  new ConflictException("Project file change not confirmed");
const denied = () => new ForbiddenException("Project file review required");
const maxBytes = 2 * 1024 * 1024;

function parse(input: unknown): ProjectMutation & {
  before: string;
  after: string;
} {
  const request = input as Record<string, unknown>;
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).length !== 4
  )
    throw denied();
  const { operation, path, before, after } = request;
  if (
    !validDeletionPath(path) ||
    typeof before !== "string" ||
    typeof after !== "string" ||
    /\p{Cs}/u.test(before) ||
    /\p{Cs}/u.test(after) ||
    before.includes("\0") ||
    after.includes("\0") ||
    Buffer.byteLength(before) + Buffer.byteLength(after) > maxBytes ||
    (operation !== "edit" && before !== "") ||
    (operation === "edit" && (!before || before === after)) ||
    ((operation === "mkdir" || operation === "trash") && after !== "") ||
    (operation !== "mkdir" &&
      operation !== "create" &&
      operation !== "edit" &&
      operation !== "trash")
  )
    throw denied();
  return { operation, path, before, after };
}

// One instance per native turn. A directory name alone is never evidence
// that a file is disposable. Lose this record on restart and require review.
export function employeeProjectChanges(
  db: PrismaService,
  root: string,
  projectId: string,
  ownerId: string,
  authorize: (tx: Tx) => Promise<Authority>,
): ProjectChange {
  const generated = new Map<string, string>();
  const journal = new DurableFileDeletion(db);
  return async (input, active) => {
    const { operation, path, before, after } = parse(input);
    const file = join(root, path);
    if (!active()) throw denied();
    const check = async (tx: Tx, workId?: string) => {
      const authority = await authorize(tx);
      if (!active() || (workId && workId !== authority.workId)) throw denied();
      return authority;
    };
    await fencedProjectFilesystem(db, projectId, async () => {
      try {
        if (operation !== "trash") {
          const result = await db.$transaction(async (tx) => {
            const authority = await check(tx);
            if (authority.approved.includes(path)) throw denied();
            const prior =
              operation === "edit" ? await mutationFile(root, path) : undefined;
            const parents =
              prior?.parents ?? (await mutationParents(root, path));
            const refresh = await authority.prepareChange({ operation, path });
            const published = await commitProjectMutation(
              {
                root,
                path,
                operation,
                before,
                after,
                parents,
                key: prior?.key,
              },
              async () => {
                const current = await check(tx, authority.workId);
                if (current.approved.includes(path)) throw denied();
              },
              active,
            );
            await refresh?.(published.published);
            if (operation === "mkdir") return;
            const current = await mutationFile(root, path);
            if (
              current.key !== published.key ||
              current.parents.join("/") !== parents.join("/")
            )
              throw changed();
            if (
              prior
                ? generated.get(path) === prior.version
                : /^(?:build|dist|out|scratch|\.scratch)\//.test(path)
            )
              return current.version;
          });
          // Register only our verified publication, after the receipt commits.
          // A write during refresh cannot become somebody else's cleanup grant.
          if (result) generated.set(path, result);
          else generated.delete(path);
          return;
        }
        const authorizeTrash = async (tx: Tx) => {
          const scope = await check(tx);
          const current = await mutationFile(root, path);
          const index = scope.approved.indexOf(path);
          if (index !== -1) {
            if (
              !scope.canDelete ||
              scope.deletionVersions[index] !== current.version
            )
              throw denied();
            await verifyDeletionTargets(root, [path], scope.reviewedAt, [
              current.version,
            ]);
          } else {
            if (generated.get(path) !== current.version) throw denied();
            const protectedTypes = await tx.projectProtectedFileType.findMany({
              where: { projectId },
              select: { extension: true },
            });
            if (
              protectedTypes.some(({ extension }) =>
                path.toLowerCase().endsWith(extension.toLowerCase()),
              )
            )
              throw denied();
          }
          const refresh = await scope.prepareChange({
            operation: "trash",
            path,
          });
          if (!active()) throw denied();
          return {
            ...current,
            workId: scope.workId,
            refresh,
          };
        };
        const initial = await db.$transaction(authorizeTrash);
        const trash = join(root, ".proboxai-trash");
        let staleEvidence = false;
        let trashParents: string[] = [];
        const paths = {
          source: async () => {
            if ((await mutationFile(root, path)).version !== initial.version)
              throw changed();
            return file;
          },
          trash: async (tx: Tx) => {
            try {
              await lstat(trash);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
              const scope = await check(tx, initial.workId);
              const change = {
                operation: "mkdir" as const,
                path: ".proboxai-trash",
              };
              const refresh = await scope.prepareChange(change);
              const result = await commitProjectMutation(
                { ...change, root, parents: initial.parents.slice(0, 1) },
                async () => {
                  await check(tx, initial.workId);
                },
                active,
              );
              await refresh?.(result.published);
            }
            trashParents = await mutationParents(root, ".proboxai-trash/item");
            if (trashParents[0] !== initial.parents[0]) throw changed();
            return trash;
          },
          move: async (tx: Tx, source: string, destination: string) => {
            if (
              source !== file ||
              destination !== join(trash, basename(destination))
            )
              throw changed();
            await commitProjectMutation(
              {
                root,
                path,
                operation,
                parents: initial.parents,
                key: initial.key,
                trash: basename(destination),
                trashParents,
              },
              async () => {
                const scope = await authorizeTrash(tx);
                if (
                  scope.version !== initial.version ||
                  scope.workId !== initial.workId
                )
                  throw changed();
              },
              active,
            );
          },
          beforeMove: async (tx: Tx) => {
            const current = await authorizeTrash(tx);
            if (
              current.version !== initial.version ||
              current.workId !== initial.workId ||
              !active()
            )
              throw changed();
            // Once the journal has verified the move, never roll it back
            // merely because unrelated evidence changed during the rename.
            return async () => {
              try {
                await current.refresh?.();
              } catch (error) {
                if (
                  !(error instanceof ConflictException) ||
                  error.message !== "SOURCE_CHANGED"
                )
                  throw error;
                staleEvidence = true;
              }
            };
          },
        };
        // The separately reviewed list replaces an extension-only prompt.
        // Reuse the native journal and its recoverable project trash. There is
        // no permanent removal primitive or directory operation in this tool.
        const id = fingerprint([
          "employee-trash-v1",
          initial.workId,
          path,
          initial.version,
        ]);
        const operationId = [
          id.slice(0, 8),
          id.slice(8, 12),
          "8" + id.slice(13, 16),
          "8" + id.slice(17, 20),
          id.slice(20, 32),
        ].join("-");
        const prepared = await journal.prepare(
          projectId,
          ownerId,
          path,
          operationId,
          paths,
          new Set(),
        );
        if (!prepared.created) throw changed();
        await journal.execute(prepared.op, paths);
        generated.delete(path);
        if (staleEvidence) throw changed();
      } catch (err) {
        // Ordinary validation failures are known non-writes. Don't leave an
        // abandoned project lifecycle fence after a missing file or conflict.
        if (
          [
            "ENOENT",
            "ENOTDIR",
            "EEXIST",
            "EISDIR",
            "ELOOP",
            "EPERM",
            "EACCES",
          ].includes((err as NodeJS.ErrnoException)?.code ?? "") ||
          (err instanceof TypeError &&
            (err as NodeJS.ErrnoException).code ===
              "ERR_ENCODING_INVALID_ENCODED_DATA")
        )
          throw changed();
        throw err;
      }
    });
  };
}
