import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { link } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { measure } from "./library-stream";
import { Readable } from "node:stream";
import { createReadStream, createWriteStream, constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import * as path from "node:path";
import {
  isWithin,
  WorkspacePathPolicy,
} from "../storage/workspace-path-policy.service";
import { MAX_BYTES } from "./library.dto";
import { hash, label } from "./library-policy";
class WorkspaceCheckpointError extends ConflictException {
  constructor(
    readonly stage: "unsafe_entry" | "workspace_limit" | "workspace_changed",
  ) {
    super(
      "Workspace checkpoint unavailable or changed. Restart a new session from pinned inputs.",
    );
  }
}
const invalid = (
  stage: WorkspaceCheckpointError["stage"] = "workspace_changed",
) => new WorkspaceCheckpointError(stage);

// Pass only fixed categories to Session history. Native errors may contain
// absolute paths, private filenames or decoder output.
export function verificationStage(error: unknown, media: boolean) {
  if (error instanceof WorkspaceCheckpointError) return error.stage;
  if (error instanceof BadRequestException) return "unsupported_entry";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM") return "access_denied";
  if (code === "ENOENT") return "file_missing";
  if (code === "ELOOP") return "unsafe_entry";
  return media && !code ? "media_validation" : "read_failed";
}
export function workspacePaths(id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw invalid();
  const root =
    process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT ??
    path.join(homedir(), ".proboxai", "managed-workspaces");
  if (
    !path.isAbsolute(root) ||
    new WorkspacePathPolicy()
      .allowedRoots()
      .some((r) => isWithin(r, root) || isWithin(root, r))
  )
    throw new ServiceUnavailableException(
      "Configure a private managed workspace root outside engineering roots",
    );
  const home = path.join(root, id);
  return {
    root,
    home,
    work: path.join(home, "work"),
    inputs: path.join(home, "inputs"),
  };
}
async function exact(p: string) {
  const real = await realpath(p);
  if (path.relative(real, p) !== "") throw invalid("unsafe_entry");
  return real;
}
export async function withOutput<T>(
  root: string,
  relative: string,
  use: (stream: Readable) => Promise<T>,
) {
  if (
    typeof relative !== "string" ||
    relative.length > 512 ||
    path.isAbsolute(relative) ||
    relative.includes("\\") ||
    relative
      .split("/")
      .some((s) => !s || s === "." || s === ".." || label(s) !== s)
  )
    throw new BadRequestException("Select one regular file in the workspace");
  await exact(root);
  const parts = relative.split("/");
  if (parts[0]?.toLowerCase() === "inputs")
    throw new BadRequestException("Select a work output");
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    if ((await lstat(target)).isSymbolicLink()) throw invalid("unsafe_entry");
  }
  await exact(target);
  const st = await lstat(target);
  if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BYTES)
    throw new BadRequestException("Output is not a supported regular file");
  const fd = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = await fd.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.dev !== st.dev ||
      before.ino !== st.ino ||
      before.size !== st.size
    )
      throw invalid();
    async function* verifiedChunks() {
      yield* fd.createReadStream({ autoClose: false });
      const end = await fd.stat();
      if (end.size !== st.size || end.mtimeMs !== st.mtimeMs) throw invalid();
    }
    return await use(Readable.from(verifiedChunks()));
  } finally {
    await fd.close();
  }
}
export async function readOutput(root: string, relative: string) {
  return withOutput(root, relative, async (source) => {
    const parts: Buffer[] = [];
    for await (const part of source) parts.push(Buffer.from(part));
    return Buffer.concat(parts);
  });
}

// A delegated media revision starts in a fresh workspace with a pinned
// export. This receipt cannot substitute for a directory hash on resume.
export function mediaCheckpoint(output: {
  name: string;
  size: number;
  sha256: string;
}) {
  return { schema: 2, scope: "media-output", output } as const;
}

// Schema 1 can also include a media export from an older worker.
export function checkpointOutput(value: Prisma.JsonValue, name: string) {
  const output =
    value && typeof value === "object" && !Array.isArray(value)
      ? value.output
      : null;
  if (
    !output ||
    typeof output !== "object" ||
    Array.isArray(output) ||
    output.name !== name ||
    typeof output.size !== "number" ||
    !Number.isSafeInteger(output.size) ||
    output.size <= 0 ||
    output.size > MAX_BYTES ||
    typeof output.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(output.sha256)
  )
    return null;
  return { name, size: output.size, sha256: output.sha256 };
}

export function isMediaCheckpoint(value: unknown) {
  return (
    !!value &&
    typeof value === "object" &&
    (("scope" in value && value.scope === "media-output") ||
      ("schema" in value && value.schema === 2))
  );
}

export async function checkpoint(root: string) {
  await exact(root);
  const dig = createHash("sha256");
  let files = 0,
    bytes = 0,
    entries = 0;
  async function walk(prefix: string, depth: number) {
    if (depth > 48) throw invalid("workspace_limit");
    const names = await readdir(path.join(root, prefix), {
      withFileTypes: true,
    });
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const f of names) {
      if (++entries > 4096) throw invalid("workspace_limit");
      const rel = prefix ? prefix + "/" + f.name : f.name;
      if (rel === "inputs") continue;
      if (f.isSymbolicLink()) throw invalid("unsafe_entry");
      if (f.isDirectory()) {
        dig.update(JSON.stringify(["dir", rel]));
        await walk(rel, depth + 1);
        continue;
      }
      if (!f.isFile()) throw invalid("unsafe_entry");
      const size = (await lstat(path.join(root, rel))).size;
      if (size > MAX_BYTES || bytes + size > 4 * 1024 ** 3)
        throw invalid("workspace_limit");
      const measured = await withOutput(root, rel, (stream) => measure(stream));
      if (measured.size !== size) throw invalid();
      files++;
      bytes += size;
      dig.update(JSON.stringify([rel, size, measured.sha256]));
    }
  }
  await walk("", 0);
  return { schema: 1, sha256: dig.digest("hex"), files, bytes };
}
type VerifiedInput = {
  sha256: string;
  load: () => Promise<Buffer>;
  stream?: () => Promise<Readable>;
};
async function writePinned(target: string, i: VerifiedInput) {
  if (i.stream) {
    const current = await lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (current) {
      if (
        !current.isFile() ||
        (await measure(createReadStream(target))).sha256 !== i.sha256
      )
        throw invalid();
      return;
    }
    const temp = target + "." + randomUUID();
    try {
      const actual = await measure(
        await i.stream(),
        createWriteStream(temp, { flags: "wx", mode: 0o444 }),
      );
      if (actual.sha256 !== i.sha256) throw invalid();
      await link(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
    return;
  }
  let existed = true;
  const existing = await readFile(target).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    existed = false;
    return Buffer.alloc(0);
  });
  if (existed) {
    if (hash(existing) !== i.sha256) throw invalid();
    return;
  }
  const bytes = await i.load();
  if (hash(bytes) !== i.sha256) throw invalid();
  await writeFile(target, bytes, { flag: "wx", mode: 0o444 });
}
export async function prepareWorkspace(
  key: string,
  previous: unknown,
  generation: number,
  inputs: {
    id: string;
    name: string;
    sha256: string;
    load: () => Promise<Buffer>;
    stream?: () => Promise<Readable>;
    inspection?: {
      sha: string;
      manifest: VerifiedInput;
      preview: VerifiedInput;
      map: VerifiedInput;
    };
  }[],
) {
  const { root, home, work, inputs: area } = workspacePaths(key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await exact(root);
  if (generation === 1) {
    await mkdir(home, { mode: 0o700 });
    await mkdir(work, { mode: 0o700 });
  } else {
    if (
      !previous ||
      typeof previous !== "object" ||
      isMediaCheckpoint(previous) ||
      !("sha256" in previous)
    )
      throw invalid();
    if ((await checkpoint(work)).sha256 !== previous.sha256) throw invalid();
  }
  await exact(home);
  await exact(work);
  // The worker never sees the parent or this input source. It receives an additional read-only bind.
  await mkdir(area, { recursive: true, mode: 0o755 });
  await exact(area);
  const wanted = new Set(inputs.map((i) => i.id));
  for (const old of await readdir(area)) {
    if (!wanted.has(old))
      await rm(path.join(area, old), { recursive: true, force: true });
  }
  for (const i of inputs) {
    const dir = path.join(area, i.id);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await exact(dir);
    const target = path.join(dir, label(i.name));
    await writePinned(target, i);
    if (i.inspection) {
      const b = i.inspection;
      if (!/^[a-f0-9]{64}$/.test(b.sha)) throw invalid();
      const bundle = target + ".layers",
        revision = path.join(bundle, b.sha);
      await mkdir(revision, { recursive: true, mode: 0o755 });
      await exact(revision);
      await writePinned(path.join(revision, "manifest.json"), b.manifest);
      await writePinned(path.join(revision, "preview.png"), b.preview);
      await writePinned(path.join(revision, "pick-map.u16.gz"), b.map);
      const pointer = Buffer.from(JSON.stringify({ revision_id: b.sha }));
      await writePinned(path.join(bundle, "current.json"), {
        sha256: hash(pointer),
        load: async () => pointer,
      });
    }
  }
  return work;
}
