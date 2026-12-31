import { ConflictException, ForbiddenException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PrismaService } from "../prisma/prisma.service";
import { DurableFileDeletion } from "../projects/durable-file-deletion";
import { fencedProjectFilesystem } from "../projects/project-lifecycle-lock";
import type { Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import {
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
  reviewedAt: Date | null;
  canDelete: boolean;
};

export type ProjectChange = (
  input: unknown,
  active: () => boolean,
) => Promise<void>;

const changed = () =>
  new ConflictException("Project file change not confirmed");
const denied = () => new ForbiddenException("Project file review required");
const maxBytes = 2 * 1024 * 1024;

function parse(input: unknown) {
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

async function directory(root: string, target: string) {
  if (
    (await realpath(root)) !== root ||
    (await realpath(target)) !== target ||
    !(await lstat(target)).isDirectory()
  )
    throw denied();
}

async function revision(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (await realpath(file)) !== file)
    throw denied();
  return {
    key: [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":"),
    size: Number(stat.size),
    mode: Number(stat.mode) & 0o777,
  };
}

// Write to a private sibling first. Publish a create with link(2) so an
// intervening create cannot be overwritten, even after our last check.
async function publish(
  root: string,
  file: string,
  text: string,
  active: () => boolean,
  prior?: Awaited<ReturnType<typeof revision>>,
) {
  const tmp = join(dirname(file), ".proboxai-edit-" + randomUUID());
  const out = await open(tmp, "wx", 0o600);
  let moved = false;
  try {
    try {
      await out.writeFile(text, "utf8");
      if (prior) await out.chmod(prior.mode);
      await out.sync();
    } finally {
      await out.close();
    }
    await directory(root, dirname(file));
    if (prior && (await revision(file)).key !== prior.key) throw changed();
    if (!active()) throw changed();
    if (prior) {
      await rename(tmp, file);
      moved = true;
    } else {
      await link(tmp, file);
    }
  } finally {
    if (!moved) await unlink(tmp);
  }
}

async function edit(
  root: string,
  file: string,
  before: string,
  after: string,
  active: () => boolean,
) {
  const prior = await revision(file);
  if (prior.size > maxBytes) throw denied();
  const src = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let content: string;
  try {
    const bytes = await src.readFile();
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } finally {
    await src.close();
  }
  const start = content.indexOf(before);
  if (
    content.includes("\0") ||
    start < 0 ||
    content.lastIndexOf(before) !== start
  )
    throw changed();
  const next =
    content.slice(0, start) + after + content.slice(start + before.length);
  if (
    !next.trim() ||
    Buffer.byteLength(next) > maxBytes ||
    (before.trim() === content.trim() && !after.includes(before.trim()))
  )
    throw denied();

  await publish(root, file, next, active, prior);
  return prior.key;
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
    const check = async (tx: Tx) => {
      const authority = await authorize(tx);
      await directory(root, dirname(file));
      if (!active()) throw denied();
      return authority;
    };
    await fencedProjectFilesystem(db, projectId, async () => {
      try {
        if (operation !== "trash") {
          await db.$transaction(async (tx) => {
            const authority = await check(tx);
            // Never rewrite a target and then consume its original approval.
            if (authority.approved.includes(path)) throw denied();
            if (operation === "mkdir") {
              await mkdir(file);
              return;
            }
            if (operation === "edit") {
              const prior = await edit(root, file, before, after, active);
              if (generated.get(path) === prior)
                generated.set(path, (await revision(file)).key);
              return;
            }
            await publish(root, file, after, active);
            if (/^(?:build|dist|out|scratch|\.scratch)\//.test(path))
              generated.set(path, (await revision(file)).key);
          });
          return;
        }
        const authorizeTrash = async (tx: Tx) => {
          const scope = await check(tx);
          const current = await revision(file);
          const approved = scope.approved.includes(path) && scope.canDelete;
          if (approved) {
            await verifyDeletionTargets(root, [path], scope.reviewedAt);
          } else {
            if (generated.get(path) !== current.key) throw denied();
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
          if (!active()) throw denied();
          return { key: current.key, workId: scope.workId };
        };
        const initial = await db.$transaction(authorizeTrash);
        const trash = join(root, ".proboxai-trash");
        const paths = {
          source: async () => {
            await directory(root, dirname(file));
            if ((await revision(file)).key !== initial.key) throw changed();
            return file;
          },
          trash: async () => {
            await mkdir(trash, { mode: 0o700 }).catch(
              (err: NodeJS.ErrnoException) => {
                if (err.code !== "EEXIST") throw err;
              },
            );
            await directory(root, trash);
            return trash;
          },
          beforeMove: async (tx: Tx) => {
            const current = await authorizeTrash(tx);
            await directory(root, trash);
            if (
              current.key !== initial.key ||
              current.workId !== initial.workId ||
              !active()
            )
              throw changed();
          },
        };
        // The separately reviewed list replaces an extension-only prompt.
        // Reuse the native journal and its recoverable project trash. There is
        // no permanent removal primitive or directory operation in this tool.
        const id = fingerprint([
          "employee-trash-v1",
          initial.workId,
          path,
          initial.key,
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
