import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { LibraryCatalog } from "./library-catalog.service";
import { LibraryStorage } from "./library-storage";
import { inspectionParts, inspectionSummary } from "./library-inspection";
import { snapshotNotes } from "./library-metadata";
import { expiry, PinInput } from "./library.dto";
import {
  audit,
  availableRevision,
  conflict,
  entry,
  libraryAccess,
  missing,
  Tx,
} from "./library-policy";
import {
  checkpoint,
  prepareWorkspace,
  workspacePaths,
} from "./library-workspace";
@Injectable()
export class LibrarySessions {
  constructor(
    readonly catalog: LibraryCatalog,
    readonly storage: LibraryStorage,
  ) {}
  async validateNew(
    tx: Tx,
    a: string,
    p: string | undefined,
    taskId: string,
    jobId: string,
    ids: readonly string[],
  ) {
    if (!p) throw new BadRequestException("Select the project for this job");
    if (
      !(await libraryAccess(tx, a, p, "projects.files.write", true))
        .canStartSession
    )
      throw new ForbiddenException(
        "Managed execution requires an active project membership and department",
      );
    if ((await entry(tx, p, jobId)).kind !== "job") throw missing();
    if (
      !(await tx.taskBoardEntry.findFirst({
        where: {
          taskId,
          status: { board: { projectId: p } },
          task: { managerId: a },
        },
      }))
    )
      throw conflict("Choose a task on this project board assigned to you");
    if (ids.length > 10 || new Set(ids).size !== ids.length)
      throw new BadRequestException(
        "Choose up to ten distinct pinned revisions",
      );
    await this.inputBudget(tx, p, ids);
  }
  private async inputBudget(
    tx: Tx,
    p: string,
    ids: readonly string[],
    size = 0,
  ) {
    for (const id of ids) {
      const bundle = await inspectionSummary(tx, p, id);
      if (bundle)
        size += (await inspectionParts(tx, p, bundle)).reduce(
          (n, r) => n + r.size,
          0,
        );
      size += (await availableRevision(tx, p, id)).size;
    }
    if (size > 256 * 1024 * 1024)
      throw new BadRequestException("Pinned inputs exceed 256 MiB");
  }
  async bind(
    tx: Tx,
    a: string,
    p: string,
    s: string,
    jobId: string,
    ids: readonly string[],
  ) {
    await tx.libraryBinding.create({
      data: { projectId: p, sessionId: s, jobId, expiresAt: expiry() },
    });
    if (ids.length)
      await tx.libraryInput.createMany({
        data: await Promise.all(
          ids.map(async (revisionId) => ({
            inspectionRevisionId: (await inspectionSummary(tx, p, revisionId))
              ?.revisionId,
            notes: await snapshotNotes(tx, p, revisionId),
            projectId: p,
            sessionId: s,
            revisionId,
          })),
        ),
      });
    await audit(tx, p, jobId, a, "session.bound", {
      sessionId: s,
      inputRevisionIds: [...ids],
    });
  }
  async check(tx: Tx, a: string, p: string, s: string, checkTrash: boolean) {
    const rights = await libraryAccess(tx, a, p, "projects.files.write");
    if (!rights.canExecute)
      throw new ForbiddenException("Project membership required");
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
      include: { inputs: true },
    });
    if (!b) throw missing();
    if (checkTrash && b.expiresAt <= new Date())
      throw conflict("Workspace expired. Restart from pinned inputs.");
    if (checkTrash) {
      await entry(tx, p, b.jobId);
      for (const i of b.inputs) {
        await availableRevision(tx, p, i.revisionId);
        if (i.inspectionRevisionId)
          await inspectionSummary(tx, p, i.revisionId);
      }
    }
    return b;
  }
  async claim(tx: Tx, a: string, p: string, s: string) {
    await this.check(tx, a, p, s, true);
    return tx.libraryBinding.update({
      where: { sessionId: s },
      data: { generation: { increment: 1 }, expiresAt: expiry() },
      select: { generation: true },
    });
  }
  async prepare(
    a: string,
    p: string,
    s: string,
    key: string,
    generation: number,
    attachments: {
      id: string;
      sha256: string;
      size: number;
      name: string;
      load: () => Promise<Buffer>;
    }[] = [],
  ) {
    const { b, revs } = await this.catalog.scope(a, p, async (tx) => {
      const b = await this.check(tx, a, p, s, true);
      if (b.generation !== generation) throw conflict("Worker lease replaced");
      if (attachments.length) {
        const ids = b.inputs.map((i) => i.revisionId);
        if (
          ids.length + attachments.length > 10 ||
          attachments.some(
            (f) => ids.includes(f.id) || !/^[0-9a-f-]{36}$/.test(f.id),
          )
        )
          throw conflict("Invalid pinned inputs");
        await this.inputBudget(
          tx,
          p,
          ids,
          attachments.reduce((n, f) => n + f.size, 0),
        );
      }
      const revs = await Promise.all(
        b.inputs.map(async (i) => {
          const r = await availableRevision(tx, p, i.revisionId);
          const bundle = i.inspectionRevisionId
            ? await inspectionSummary(tx, p, i.revisionId)
            : null;
          if (!bundle) return { ...r, inspection: undefined };
          const [manifest, preview, map] = await inspectionParts(tx, p, bundle);
          const blob = (v: typeof r) => ({
            sha256: v.sha256,
            load: () => this.storage.verified(v.objectKey, v.sha256, v.size),
          });
          return {
            ...r,
            inspection: {
              sha: bundle.manifestSha,
              manifest: blob(manifest),
              preview: blob(preview),
              map: blob(map),
            },
          };
        }),
      );
      return { b, revs };
    });
    await prepareWorkspace(key, b.checkpoint, generation, [
      ...revs.map((r) => ({
        id: r.id,
        inspection: r.inspection,
        name: r.requestedName,
        sha256: r.sha256,
        load: () => this.storage.verified(r.objectKey, r.sha256, r.size),
        ...(r.size > 16 * 1024 ** 2
          ? { stream: () => this.storage.openStream(r.objectKey) }
          : {}),
      })),
      ...attachments,
    ]);
    return revs.map((r) => ({
      path: "inputs/" + r.id + "/" + r.requestedName,
      revisionId: r.id,
      sha256: r.sha256,
      layerNotes: b.inputs.find((i) => i.revisionId === r.id)?.notes ?? [],
    }));
  }
  async snapshot(key: string) {
    return checkpoint(workspacePaths(key).work);
  }
  async finish(
    tx: Tx,
    s: string,
    generation: number,
    value: Prisma.InputJsonObject,
  ) {
    return tx.libraryBinding.updateMany({
      where: { sessionId: s, generation },
      data: { checkpoint: value, expiresAt: expiry() },
    });
  }
  pin(a: string, p: string, s: string, d: PinInput) {
    return this.catalog.scope(
      a,
      p,
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ProboxAiSession" WHERE id=${s} FOR UPDATE`;
        const b = await this.check(tx, a, p, s, false);
        await entry(tx, p, b.jobId);
        const session = await tx.proboxAiSession.findUniqueOrThrow({
          where: { id: s },
        });
        if (
          !(await tx.user.count({
            where: {
              id: a,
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
          throw new ForbiddenException();
        if (
          !["COMPLETED", "INTERRUPTED", "FAILED"].includes(session.status) ||
          session.stopConfirmation !== "LOCAL_EXIT_OBSERVED"
        )
          throw conflict("Wait for the current turn to stop");
        const old = await availableRevision(tx, p, d.oldRevisionId),
          next = await availableRevision(tx, p, d.revisionId);
        if (
          old.entryId !== next.entryId ||
          !b.inputs.some((i) => i.revisionId === old.id)
        )
          throw conflict("Select another revision of the pinned file");
        await this.inputBudget(
          tx,
          p,
          b.inputs.map((i) =>
            i.revisionId === old.id ? next.id : i.revisionId,
          ),
        );
        await tx.libraryInput.update({
          where: { sessionId_revisionId: { sessionId: s, revisionId: old.id } },
          data: {
            revisionId: next.id,
            inspectionRevisionId:
              (await inspectionSummary(tx, p, next.id))?.revisionId ?? null,
            notes: await snapshotNotes(tx, p, next.id),
          },
        });
        await audit(tx, p, b.jobId, a, "session.input-changed", {
          sessionId: s,
          from: old.id,
          to: next.id,
        });
        return { revisionId: next.id };
      },
      "projects.files.write",
      true,
    );
  }
}
