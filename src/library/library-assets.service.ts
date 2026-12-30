import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import type { LibraryIntent } from "@prisma/client";
import { LibraryCatalog } from "./library-catalog.service";
import { inspectionSummary } from "./library-inspection";
import { LibraryStorage } from "./library-storage";
import { Approval, expiry, SelectExport, UploadIntent } from "./library.dto";
import {
  audit,
  availableRevision,
  conflict,
  canSelectOutput,
  entry,
  hash,
  label,
  missing,
  nameKey,
  publicRevision,
  Tx,
} from "./library-policy";
import { snapshot, type MediaFile } from "./library-stream";
import { readFile } from "node:fs/promises";
import {
  checkpointOutput,
  isMediaCheckpoint,
  withOutput,
  workspacePaths,
} from "./library-workspace";
const stageKey = (id: string) => "staging/" + id;
export const revisionKey = (id: string) => "revisions/" + id;
const receipt = (i: LibraryIntent) => ({
  id: i.id,
  requestId: i.requestId,
  state: i.state,
  name: i.name,
  sha256: i.sha256,
  size: i.size,
  expiresAt: i.expiresAt,
  revisionId: i.state === "saved" ? i.id : null,
});

@Injectable()
export class LibraryAssets {
  constructor(
    readonly catalog: LibraryCatalog,
    readonly storage: LibraryStorage,
  ) {}
  private async intent(tx: Tx, a: string, p: string, id: string) {
    const i = await tx.libraryIntent.findFirst({
      where: { id, actorId: a, projectId: p },
    });
    if (!i) throw missing();
    if (
      i.state !== "saved" &&
      (i.state === "expired" || i.expiresAt <= new Date())
    )
      throw conflict("Staged export expired");
    return i;
  }
  async uploadSize(a: string, p: string, id: string) {
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        const intent = await this.intent(tx, a, p, id);
        if (intent.sessionId)
          throw conflict("Use the selected workspace output");
        return intent.size;
      },
      "projects.files.write",
      true,
    );
  }
  private async fence(
    tx: Tx,
    a: string,
    p: string,
    s: string,
    g: number,
    requireStopped: boolean,
  ) {
    await tx.$queryRaw`SELECT id FROM "ProboxAiSession" WHERE id=${s} FOR SHARE`;
    const b = await tx.libraryBinding.findFirst({
      where: {
        projectId: p,
        sessionId: s,
        session: {
          creatorId: a,
          task: {
            managerId: a,
            boardEntry: { status: { board: { projectId: p } } },
          },
        },
      },
      include: { session: true },
    });
    if (!b || !b.session.managedWorkspaceId) throw missing();
    if (
      !(await tx.user.count({
        where: {
          id: a,
          status: "OPEN",
          roleAssignments: {
            some: {
              role: {
                permissions: { some: { permissionKey: "sessions.manage" } },
              },
            },
          },
        },
      }))
    )
      throw new ForbiddenException("Session permission required");
    if (b.generation !== g) throw conflict("The workspace generation changed");
    if (requireStopped && !canSelectOutput(b))
      throw conflict("Select an output from a retained, stopped workspace");
    return {
      jobId: b.jobId,
      key: b.session.managedWorkspaceId,
      checkpoint: b.checkpoint,
    };
  }
  private async register(
    a: string,
    p: string,
    d: UploadIntent,
    source?: { sessionId: string; generation: number; relativePath: string },
  ) {
    const name = label(d.name);
    const fingerprint = hash(
      JSON.stringify([
        d.folderId,
        d.originalPath ?? null,
        d.fileId ?? null,
        name,
        d.sha256,
        d.size,
        source?.sessionId ?? null,
        source?.generation ?? null,
        source?.relativePath ?? null,
      ]),
    );
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        if (source) {
          const f = await this.fence(
            tx,
            a,
            p,
            source.sessionId,
            source.generation,
            true,
          );
          if (f.jobId !== d.folderId) throw missing();
        }
        const old = await tx.libraryIntent.findUnique({
          where: {
            projectId_actorId_requestId: {
              projectId: p,
              actorId: a,
              requestId: d.requestId,
            },
          },
        });
        if (old) {
          if (old.fingerprint !== fingerprint)
            throw conflict(
              "Operation key already describes a different export",
            );
          return receipt(await this.intent(tx, a, p, old.id));
        }
        const folder = await entry(tx, p, d.folderId, !!source);
        if (folder.kind === "file") throw conflict("Choose a folder");
        if (d.fileId) {
          const file = await entry(tx, p, d.fileId);
          if (file.kind !== "file" || file.parentId !== folder.id)
            throw missing();
        }
        return receipt(
          await tx.libraryIntent.create({
            data: {
              projectId: p,
              folderId: folder.id,
              actorId: a,
              requestId: d.requestId,
              name,
              sha256: d.sha256,
              size: d.size,
              fileId: d.fileId,
              originalPath: d.originalPath,
              fingerprint,
              ...source,
              expiresAt: expiry(),
            },
          }),
        );
      },
      "projects.files.write",
      true,
    );
  }
  begin(a: string, p: string, d: UploadIntent) {
    return this.register(a, p, d);
  }
  async select(
    a: string,
    p: string,
    s: string,
    d: SelectExport,
    revisionOfFile?: string,
  ) {
    const f = await this.catalog.scope(
      a,
      p,
      (tx) => this.fence(tx, a, p, s, d.generation, true),
      "projects.files.write",
      true,
    );
    const scoped = isMediaCheckpoint(f.checkpoint);
    const expected = scoped
      ? checkpointOutput(f.checkpoint, d.relativePath)
      : null;
    if (scoped && !expected) throw conflict("Select the verified media export");
    return withOutput(workspacePaths(f.key).work, d.relativePath, (stream) =>
      snapshot(stream, async (data) => {
        const digest = data.sha256;
        if (
          expected &&
          (expected.sha256 !== digest || expected.size !== data.size)
        )
          throw conflict("The verified media export changed");
        const saved = await this.register(
          a,
          p,
          {
            folderId: f.jobId,
            requestId: d.requestId,
            name: d.relativePath.split("/").at(-1)!,
            fileId: revisionOfFile,
            sha256: digest,
            size: data.size,
          },
          {
            sessionId: s,
            generation: d.generation,
            relativePath: d.relativePath,
          },
        );
        if (saved.state === "saved") return saved;
        return this.upload(
          a,
          p,
          saved.id,
          data.size <= 16 * 1024 ** 2 ? await readFile(data.path) : data,
          true,
        );
      }),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") throw missing();
      throw error;
    });
  }
  async upload(
    a: string,
    p: string,
    id: string,
    bytes: Buffer | MediaFile,
    fromWorkspace = false,
  ) {
    const i = await this.catalog.scope(
      a,
      p,
      (tx) => this.intent(tx, a, p, id),
      "projects.files.write",
      true,
    );
    if (i.sessionId && !fromWorkspace)
      throw conflict("Use the selected workspace output");
    const size = Buffer.isBuffer(bytes) ? bytes.length : bytes.size;
    const sha = Buffer.isBuffer(bytes) ? hash(bytes) : bytes.sha256;
    if (size !== i.size || sha !== i.sha256)
      throw new BadRequestException(
        "Size or SHA-256 does not match the intent",
      );
    if (i.state === "saved") return receipt(i);
    if (Buffer.isBuffer(bytes))
      await this.storage.createVerified(stageKey(id), bytes, i.sha256);
    else await this.storage.createFile(stageKey(id), bytes);
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        const cur = await this.intent(tx, a, p, id);
        if (cur.state === "saved") return receipt(cur);
        if (cur.sessionId)
          await this.fence(tx, a, p, cur.sessionId, cur.generation!, false);
        const f = await entry(tx, p, cur.folderId, true);
        return receipt(
          await tx.libraryIntent.update({
            where: { id },
            data: { state: f.trashDepth ? "held" : "verified" },
          }),
        );
      },
      "projects.files.write",
      true,
    );
  }
  lookup(a: string, p: string, requestId: string) {
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        const i = await tx.libraryIntent.findUnique({
          where: {
            projectId_actorId_requestId: {
              projectId: p,
              actorId: a,
              requestId,
            },
          },
        });
        if (!i) throw missing();
        if (i.state === "saved") await availableRevision(tx, p, i.id);
        return receipt(i);
      },
      "projects.files.write",
      true,
    );
  }
  async save(
    a: string,
    p: string,
    id: string,
    beforeCommit?: (
      tx: Tx,
      intent: LibraryIntent,
    ) => Promise<
      void | ((file: { id: string; updatedAt: Date }) => Promise<void>)
    >,
  ) {
    const prepare = (tx: Tx) => this.intent(tx, a, p, id);
    const i = await this.catalog.scope(
      a,
      p,
      prepare,
      "projects.files.write",
      true,
    );
    if (i.state === "saved") {
      await this.catalog.scope(a, p, (tx) => availableRevision(tx, p, id));
      return receipt(i);
    }
    if (i.state === "pending")
      throw conflict("Upload and verify the selected bytes before saving");
    try {
      if (i.size > 16 * 1024 ** 2) {
        await snapshot(
          await this.storage.openStream(stageKey(id)),
          async (file) => {
            if (file.sha256 !== i.sha256 || file.size !== i.size)
              throw conflict("Staged object checksum changed");
            await this.storage.createFile(revisionKey(id), file);
          },
        );
      } else {
        const bytes = await this.storage.verified(
          stageKey(id),
          i.sha256,
          i.size,
        );
        await this.storage.createVerified(revisionKey(id), bytes, i.sha256);
      }
    } catch (error) {
      const prior = await this.catalog.scope(
        a,
        p,
        async (tx) => {
          const current = await prepare(tx);
          if (current.state !== "saved") return null;
          await availableRevision(tx, p, id);
          return receipt(current);
        },
        "projects.files.write",
        true,
      );
      if (prior) return prior;
      throw error;
    }
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        const cur = await prepare(tx);
        if (cur.state === "saved") {
          await availableRevision(tx, p, id);
          return receipt(cur);
        }
        if (cur.sessionId)
          await this.fence(tx, a, p, cur.sessionId, cur.generation!, false);
        const publishReceipt = await beforeCommit?.(tx, cur);
        const dest = await entry(tx, p, cur.folderId, true);
        if (dest.trashDepth)
          return receipt(
            await tx.libraryIntent.update({
              where: { id },
              data: { state: "held" },
            }),
          );
        let fileId = cur.fileId;
        if (fileId) {
          const f = await entry(tx, p, fileId);
          if (f.parentId !== dest.id || f.kind !== "file")
            throw conflict("The file moved. Select the destination again.");
        } else {
          let n = cur.name;
          if (
            await tx.libraryEntry.findFirst({
              where: {
                projectId: p,
                parentId: dest.id,
                nameKey: nameKey(n),
                trashedAt: null,
              },
            })
          ) {
            if (!cur.sessionId)
              throw conflict(
                "This name exists. Choose a different name or upload a revision to that file.",
              );
            const dot = n.lastIndexOf("."),
              ext = dot > 0 ? n.slice(dot, dot + 17) : "";
            const stem = (dot > 0 ? n.slice(0, dot) : n).slice(0, 102);
            const candidates = [
              ...Array.from(
                { length: 15 },
                (_, i) => stem + " (" + (i + 2) + ")" + ext,
              ),
              stem + " (" + cur.id.slice(0, 8) + ")" + ext,
            ];
            const siblings = await tx.libraryEntry.findMany({
              where: {
                projectId: p,
                parentId: dest.id,
                trashedAt: null,
                nameKey: { in: candidates.map(nameKey) },
              },
              select: { nameKey: true },
            });
            const used = new Set(siblings.map((x) => x.nameKey));
            n =
              candidates.find((candidate) => !used.has(nameKey(candidate))) ??
              stem + " (" + cur.id + ")" + ext;
          }
          const f = await tx.libraryEntry.create({
            data: {
              projectId: p,
              parentId: dest.id,
              kind: "file",
              originalPath: cur.originalPath,
              name: n,
              nameKey: nameKey(n),
              ownerId: a,
              ancestors: [...dest.ancestors, dest.id],
            },
          });
          fileId = f.id;
        }
        const job =
          dest.kind === "job"
            ? dest
            : await tx.libraryEntry.findFirst({
                where: {
                  id: { in: dest.ancestors },
                  projectId: p,
                  kind: "job",
                },
                orderBy: { createdAt: "desc" },
              });
        await tx.libraryRevision.create({
          data: {
            id,
            projectId: p,
            entryId: fileId,
            jobId: job?.id,
            sessionId: cur.sessionId,
            requestedName: cur.name,
            sha256: cur.sha256,
            size: cur.size,
            authorId: a,
            objectKey: revisionKey(id),
          },
        });
        const published = await tx.libraryEntry.update({
          where: { id: fileId },
          data: { updatedAt: new Date() },
          select: { id: true, updatedAt: true },
        });
        await audit(tx, p, fileId, a, "revision.saved", {
          revisionId: id,
          requestId: cur.requestId,
          jobId: job?.id ?? null,
          sha256: cur.sha256,
        });
        // A managed employee receipt and the revision it identifies must
        // become visible together, even if the worker dies just after commit.
        if (publishReceipt) await publishReceipt(published);
        return receipt(
          await tx.libraryIntent.update({
            where: { id },
            data: { state: "saved" },
          }),
        );
      },
      "projects.files.write",
      true,
    );
  }
  approve(a: string, p: string, jobId: string, d: Approval) {
    const slot = nameKey(label(d.slot));
    return this.catalog.scope(
      a,
      p,
      async (tx, rights) => {
        if (!rights.canApprove)
          throw new ForbiddenException("Project reviewer permission required");
        if ((await entry(tx, p, jobId)).kind !== "job") throw missing();
        const rev = await availableRevision(tx, p, d.revisionId);
        if (rev.jobId !== jobId) throw missing();
        const prior = await tx.libraryApproval.findUnique({
          where: {
            projectId_actorId_requestId: {
              projectId: p,
              actorId: a,
              requestId: d.requestId,
            },
          },
        });
        if (prior) {
          if (
            prior.jobId !== jobId ||
            prior.slot !== slot ||
            prior.revisionId !== rev.id ||
            prior.version !== d.expectedVersion + 1
          )
            throw conflict("Approval key already used");
          return prior;
        }
        const key = { projectId: p, jobId, slot };
        const old = await tx.librarySlot.findUnique({
          where: { projectId_jobId_slot: key },
        });
        if ((old?.version ?? 0) !== d.expectedVersion)
          throw conflict("Approval changed. Review the current version.");
        const data = {
          ...key,
          version: d.expectedVersion + 1,
          revisionId: rev.id,
          actorId: a,
          approvedAt: new Date(),
        };
        await tx.librarySlot.upsert({
          where: { projectId_jobId_slot: key },
          create: data,
          update: data,
        });
        const approval = await tx.libraryApproval.create({
          data: {
            ...key,
            revisionId: rev.id,
            actorId: a,
            requestId: d.requestId,
            version: data.version,
          },
        });
        await audit(tx, p, jobId, a, "revision.approved", {
          slot,
          version: data.version,
          revisionId: rev.id,
        });
        return approval;
      },
      "projects.files.write",
      true,
    );
  }
  async thumbnailSource(a: string, p: string, id: string) {
    const r = await this.catalog.scope(a, p, (tx) =>
      availableRevision(tx, p, id),
    );
    return {
      name: r.requestedName,
      size: r.size,
      sha256: r.sha256,
      open: () => this.storage.openStream(r.objectKey),
      // Reuse the worker's small PNG on a cold cache. Old or still-pending
      // revisions without one can be rendered from their verified source.
      raster: async () => {
        const preview = await this.catalog.db.libraryPreview.findUnique({
          where: { revisionId: r.id },
        });
        const key = preview?.objectKey;
        if (preview?.state !== "ready" || !key) return;
        const digest = key.split("/").at(-1);
        if (
          !digest ||
          !/^[a-f0-9]{64}$/.test(digest) ||
          key !== `previews/${r.id}/${digest}`
        )
          return;
        const length = (await this.storage.headObject(key)).ContentLength;
        if (!length || length > 3 * 1024 ** 2 || length >= r.size) return;
        const bytes = await this.storage.getObject(key);
        if (bytes.length !== length || hash(bytes) !== digest) throw missing();
        return bytes;
      },
    };
  }
  async streamDownload(
    a: string,
    p: string,
    id: string,
    send: (file: MediaFile, name: string) => Promise<void>,
  ) {
    const access = () =>
      this.catalog.scope(a, p, (tx) => availableRevision(tx, p, id));
    const r = await access();
    await snapshot(await this.storage.openStream(r.objectKey), async (file) => {
      if (file.sha256 !== r.sha256 || file.size !== r.size)
        throw conflict("Stored object checksum changed");
      await access();
      await send(file, r.requestedName);
    });
  }
  async download(a: string, p: string, id: string, preview = false) {
    const read = async (tx: Tx) => {
      const r = await availableRevision(tx, p, id);
      if (preview) {
        if (r.requestedName.toLowerCase().endsWith(".psd")) {
          const b = await inspectionSummary(tx, p, id);
          if (!b) throw missing();
          const part = await availableRevision(tx, p, b.previewId);
          return { r, key: part.objectKey, pinned: part };
        }
        const pv = await tx.libraryPreview.findUnique({
          where: { revisionId: id },
        });
        if (!pv?.objectKey) throw missing();
        return { r, key: pv.objectKey };
      }
      return { r, key: r.objectKey };
    };
    const { r, key, pinned } = await this.catalog.scope(a, p, read);
    const bytes = pinned
      ? await this.storage.verified(key, pinned.sha256, pinned.size)
      : preview
        ? await this.storage.getObject(key)
        : await this.storage.verified(key, r.sha256, r.size);
    await this.catalog.scope(a, p, read);
    return { bytes, name: r.requestedName };
  }
  revisions(a: string, p: string, id: string) {
    return this.catalog.scope(a, p, async (tx) => {
      await availableRevision(tx, p, id);
      return tx.libraryRevision.findUnique({
        where: { id },
        select: publicRevision,
      });
    });
  }
}
