import "reflect-metadata";
import assert = require("node:assert/strict");
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { Test } from "@nestjs/testing";
import { ValidationPipe } from "@nestjs/common";
import { PrismaService } from "../src/prisma/prisma.service";
import { LibraryCatalog } from "../src/library/library-catalog.service";
import { LibraryStorage } from "../src/library/library-storage";
import { LibraryAssets } from "../src/library/library-assets.service";
import { LibrarySessions } from "../src/library/library-sessions.service";
import { LibraryWorker } from "../src/library/library-worker";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { ProjectPluginsController } from "../src/plugins/project-plugins.controller";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { PluginPackages } from "../src/plugins/plugin-packages";
import { PluginConnections } from "../src/plugins/plugin-connections";
import { LibraryController } from "../src/library/library.controller";
import { JwtAuthGuard, PermissionsGuard } from "../src/auth/auth.guards";
import { SessionsService } from "../src/sessions/sessions.service";
import {
  ProboxAiRunner,
  type RunnerOptions,
} from "../src/sessions/proboxai-runner.service";
import { SessionEventsService } from "../src/sessions/session-events.service";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { workspacePaths } from "../src/library/library-workspace";
import { hash } from "../src/library/library-policy";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { ProjectsService } from "../src/projects/projects.service";
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import type { Request, Response, NextFunction } from "express";
import sharpModule = require("sharp");
const sharp = sharpModule as unknown as typeof sharpModule.default;
const uuid = randomUUID;
async function until<T>(fn: () => Promise<T | undefined>) {
  for (let n = 0; n < 600; n++) {
    const value = await fn();
    if (value) return value;
    await wait(100);
  }
  throw new Error("Fixture timed out");
}
async function main() {
  if (process.env.LIBRARY_FIXTURE !== "isolated")
    throw Error("Use the isolated test launcher");
  const db = new PrismaService(),
    catalog = new LibraryCatalog(db),
    store = new LibraryStorage(),
    assets = new LibraryAssets(catalog, store),
    bindings = new LibrarySessions(catalog, store),
    worker = new LibraryWorker(db, store);
  const w = await db.workspace.create({ data: { slug: uuid() } });
  const user = async (n: string) =>
    db.user.create({
      data: {
        workspaceId: w.id,
        phoneNumber: n,
        fullName: "Fixture",
        status: "OPEN",
      },
    });
  const a = (await user("+998000000001")).id,
    outsider = (await user("+998000000002")).id;
  const grants = [
    "projects.read",
    "projects.files.read",
    "projects.files.write",
    "projects.files.delete",
    "projects.update",
    "sessions.create",
    "sessions.manage",
    "sessions.read",
  ];
  const r = await db.role.create({
    data: { workspaceId: w.id, key: "fixture", name: "Fixture" },
  });
  for (const key of grants) {
    await db.permission.upsert({
      where: { key },
      update: {},
      create: { key, name: key, description: key, category: "test" },
    });
    await db.rolePermission.create({
      data: { roleId: r.id, permissionKey: key },
    });
  }
  for (const userId of [a, outsider])
    await db.userRoleAssignment.create({
      data: { userId, workspaceId: w.id, roleId: r.id },
    });
  const dep = await db.department.create({
    data: {
      workspaceId: w.id,
      slug: "pilot",
      name: "Pilot",
      homePath: process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOT!,
    },
  });
  const project = await db.project.create({
    data: {
      departmentId: dep.id,
      workspaceId: w.id,
      name: "Procare fixture",
      directoryName: "procare",
      creatorId: outsider,
      members: { create: { userId: a } },
    },
  });
  const p = project.id;
  const other = (await user("+998000000003")).id;
  await db.userRoleAssignment.create({
    data: { userId: other, workspaceId: w.id, roleId: r.id },
  });
  const board = await db.taskBoard.findUniqueOrThrow({
      where: { projectId: p },
    }),
    column = await db.taskBoardStatus.findFirstOrThrow({
      where: { boardId: board.id },
      orderBy: { position: "asc" },
    });
  async function task(n: string) {
    return db.task.create({
      data: {
        workspaceId: w.id,
        managerId: a,
        creatorId: a,
        title: n,
        description: n,
        boardEntry: { create: { boardId: board.id, statusId: column.id } },
      },
    });
  }
  const tasks = await Promise.all([task("Uzbek design"), task("Uzbek review")]);
  const module = await Test.createTestingModule({
    controllers: [LibraryController, ProjectPluginsController],
    providers: [
      { provide: LibraryCatalog, useValue: catalog },
      { provide: PrismaService, useValue: db },
      ProjectPlugins,
      PluginWorker,
      PluginPackages,
      PluginConnections,
      { provide: LibraryAssets, useValue: assets },
      { provide: LibrarySessions, useValue: bindings },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate: () => true })
    .overrideGuard(PermissionsGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.use(
    (req: Request & { user?: object }, _res: Response, next: NextFunction) => {
      req.user = { id: req.get("x-fixture-actor") ?? a };
      next();
    },
  );
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, "127.0.0.1");
  const base = (await app.getUrl()) + "/projects/" + p + "/library";
  async function http(path: string, method = "GET", body?: unknown, actor = a) {
    return fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", "x-fixture-actor": actor },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  try {
    assert.equal((await http("", "POST", {})).status, 201);
    const initialRoot = await (await http("")).json();
    assert.equal(initialRoot.root.id, p);
    assert.equal(initialRoot.root.name, "Library");
    assert.equal(initialRoot.root.icon, "library");
    assert.equal(initialRoot.canCustomize, true);
    assert.ok(browserProxyAllowed("PATCH", "projects/" + p + "/library"));
    const appearance = {
      name: "Design studio",
      icon: "palette",
      expectedUpdatedAt: initialRoot.root.updatedAt,
    };
    assert.equal(
      (await http("", "PATCH", { ...appearance, icon: "https://example.com" }))
        .status,
      400,
    );
    assert.equal(
      (await http("", "PATCH", { ...appearance, projectId: p })).status,
      400,
    );
    assert.equal((await http("", "PATCH", appearance, other)).status, 404);
    await db.rolePermission.deleteMany({
      where: { roleId: r.id, permissionKey: "projects.update" },
    });
    assert.equal((await (await http("")).json()).canCustomize, false);
    assert.equal((await http("", "PATCH", appearance)).status, 403);
    await db.rolePermission.create({
      data: { roleId: r.id, permissionKey: "projects.update" },
    });
    assert.equal((await http("", "PATCH", appearance)).status, 200);
    assert.equal((await http("", "PATCH", appearance)).status, 200);
    assert.equal(
      (await http("", "PATCH", { ...appearance, name: "Stale" })).status,
      409,
    );
    const customRoot = await (await http("")).json();
    assert.equal(customRoot.root.name, appearance.name);
    assert.equal(customRoot.root.icon, appearance.icon);
    assert.equal(customRoot.root.id, p);
    const identityReader = new ProjectsService(
      db,
      undefined!,
      undefined!,
      undefined!,
    );
    const identity = await identityReader.get(
      { id: a, workspaceId: w.id, permissions: grants, roles: [] },
      p,
    );
    assert.deepEqual(identity.libraryIdentity, {
      name: appearance.name,
      icon: appearance.icon,
    });
    assert.ok(!("libraryEntries" in identity));
    await db.rolePermission.deleteMany({
      where: { roleId: r.id, permissionKey: "projects.files.read" },
    });
    const revoked = await identityReader.get(
      { id: a, workspaceId: w.id, permissions: grants, roles: [] },
      p,
    );
    assert.ok(!("libraryIdentity" in revoked));
    await db.rolePermission.create({
      data: { roleId: r.id, permissionKey: "projects.files.read" },
    });
    assert.equal(
      (await http("/entries/" + p, "PATCH", { action: "trash" })).status,
      409,
    );
    assert.equal(
      (
        await http("", "PATCH", {
          name: "Marketing",
          icon: "megaphone",
          expectedUpdatedAt: customRoot.root.updatedAt,
        })
      ).status,
      200,
    );
    assert.equal((await http("", "GET", undefined, other)).status, 404);
    const campaign = await catalog.create(a, p, {
        kind: "campaign",
        parentId: p,
        name: "Battery",
      }),
      job = await catalog.create(a, p, {
        kind: "job",
        parentId: campaign.id,
        name: "Uzbek Story",
        language: "uz",
        channel: "Instagram",
        assetType: "Story",
      }),
      archive = await catalog.create(a, p, {
        kind: "folder",
        parentId: p,
        name: "Winter",
      });
    await assert.rejects(
      catalog.create(a, p, {
        kind: "folder",
        parentId: campaign.id,
        name: "uzbek story",
      }),
      /already exists/,
    );
    await assert.rejects(
      catalog.change(a, p, campaign.id, { action: "move", parentId: job.id }),
    );
    async function upload(
      name: string,
      data: Buffer,
      folderId: string,
      fileId?: string,
    ) {
      const i = await assets.begin(a, p, {
        requestId: uuid(),
        folderId,
        fileId,
        name,
        size: data.length,
        sha256: hash(data),
      });
      await assets.upload(a, p, i.id, data);
      return assets.save(a, p, i.id);
    }
    const psd = Buffer.alloc(40 + 4 * 4 * 3);
    psd.write("8BPS");
    psd.writeUInt16BE(1, 4);
    psd.writeUInt16BE(3, 12);
    psd.writeUInt32BE(4, 14);
    psd.writeUInt32BE(4, 18);
    psd.writeUInt16BE(8, 22);
    psd.writeUInt16BE(3, 24);
    psd.fill(94, 40);
    const source = await upload("battery.psd", psd, p);
    const layerId = "lyr_" + uuid();
    assert.equal(
      (
        await http("/revisions/" + source.id + "/notes", "POST", {
          layerId,
          note: "Preserve the original palette",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await http("/jobs/" + job.id + "/references", "POST", {
          kind: "task",
          resourceId: tasks[0]!.id,
        })
      ).status,
      201,
    );
    const bytesA = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "#ffee77" },
    })
      .png()
      .toBuffer();
    const raw = Buffer.alloc(32),
      gz = gzipSync(raw);
    const inspectionJson = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        document_id: "prj_" + uuid(),
        export_id: "exp_" + uuid(),
        source_revision: 7,
        psd_sha256: hash(psd),
        width: 4,
        height: 4,
        alpha_threshold: 16,
        preview: { sha256: hash(bytesA) },
        pick_map: {
          encoding: "gzip-u16le-row-major",
          sha256: hash(gz),
          decoded_sha256: hash(raw),
        },
        layers: [
          { id: layerId, name: "Artwork", ordinal: 1, bounds: [0, 0, 4, 4] },
        ],
      }),
    );
    const mi = await upload("manifest.json", inspectionJson, p),
      pi = await upload("preview.png", bytesA, p),
      mp = await upload("pick-map.u16.gz", gz, p);
    const parts = { manifestId: mi.id, previewId: pi.id, mapId: mp.id };
    assert.equal(
      (
        await http("/revisions/" + source.id + "/inspection", "POST", {
          ...parts,
          mapId: pi.id,
        })
      ).status,
      400,
    );
    assert.equal(
      (await http("/revisions/" + source.id + "/inspection", "POST", parts))
        .status,
      201,
    );
    assert.equal(
      hash((await assets.download(a, p, source.id, true)).bytes),
      hash(bytesA),
    );
    assert.equal(
      (
        await http("/revisions/" + source.id + "/notes", "POST", {
          layerId: "unlisted",
          note: "Invalid layer",
        })
      ).status,
      400,
    );
    const first = await upload("approved.png", bytesA, job.id),
      approveKey = uuid(),
      approval = {
        revisionId: first.id,
        expectedVersion: 0,
        slot: "Story",
        requestId: approveKey,
      };
    await assets.approve(a, p, job.id, approval);
    const held = new Map<string, () => void>();
    let runnerError: unknown;
    const aborted = new Set<string>();
    const runner = {
      stopObservation: () => "LOCAL_EXIT_OBSERVED",
      abort: (id: string) => {
        aborted.add(id);
        held.get(id)?.();
      },
      start: async (o: RunnerOptions) => {
        try {
          assert.equal(await o.beforeSpawn!(), true);
          const paths = workspacePaths(o.managedWorkspaceId!);
          assert.equal(paths.work, o.cwd);
          const pinned = join(paths.inputs, source.id, "battery.psd");
          assert.equal(hash(await readFile(pinned)), hash(psd));
          const pointer = JSON.parse(
            await readFile(join(pinned + ".layers", "current.json"), "utf8"),
          );
          assert.equal(pointer.revision_id, hash(inspectionJson));
          assert.equal(
            hash(
              await readFile(
                join(
                  pinned + ".layers",
                  pointer.revision_id,
                  "pick-map.u16.gz",
                ),
              ),
            ),
            hash(gz),
          );
          assert.ok(o.prompt.includes("Preserve the original palette"));
          await new Promise<void>((ok) => held.set(o.sessionId, ok));
          if (aborted.has(o.sessionId)) return -1;
          if (process.env.PROBOXAI_TEST_EDITOR_PYTHON) {
            await promisify(execFile)(
              process.env.PROBOXAI_TEST_EDITOR_PYTHON,
              [resolve("test/managed-editor-fixture.py"), o.cwd, pinned],
              { timeout: 90000 },
            );
          } else await writeFile(join(o.cwd, "poster.png"), bytesA);
          return 0;
        } catch (e) {
          runnerError = e;
          throw e;
        }
      },
    } as unknown as ProboxAiRunner;
    const sessions = new SessionsService(
      db,
      runner,
      new SessionEventsService(),
      new ModelCatalogService(),
      undefined,
      bindings,
    );
    const make = (taskId: string) =>
      sessions.create(a, {
        jobId: job.id,
        projectId: p,
        taskId,
        sandbox: "workspace-write",
        prompt: "Render the pinned design",
        inputRevisionIds: [source.id],
      });
    const [one, two] = await Promise.all(tasks.map((t) => make(t.id)));
    assert.ok(one && two);
    assert.notEqual(one.cwd, two.cwd);
    await until(async () => held.size === 2);
    await catalog.change(a, p, campaign.id, {
      action: "move",
      parentId: archive.id,
    });
    for (const done of held.values()) done();
    await until(async () => {
      if (runnerError) throw runnerError;
      return (
        (await db.proboxAiSession.count({
          where: { id: { in: [one.id, two.id] }, status: "COMPLETED" },
        })) === 2
      );
    });
    const listed = await sessions.list(
      { id: a, workspaceId: w.id, permissions: grants, roles: [] },
      { projectId: p, limit: 100 },
    );
    assert.equal(listed.items.length, 2);
    const keys = [uuid(), uuid()];
    const exports = await Promise.all(
      [one, two].map((s, n) =>
        assets.select(a, p, s.id, {
          generation: 1,
          relativePath: "poster.png",
          requestId: keys[n]!,
        }),
      ),
    );
    const drafts = await Promise.all(
      exports.map((i) => assets.save(a, p, i.id)),
    );
    assert.notEqual(drafts[0]!.id, drafts[1]!.id);
    assert.equal((await assets.save(a, p, drafts[0]!.id)).id, drafts[0]!.id);
    assert.equal(
      (await assets.lookup(a, p, keys[0]!)).revisionId,
      drafts[0]!.id,
    );
    const d = await catalog.details(a, p, job.id);
    assert.equal(d.slots[0]!.revision?.id, first.id);
    assert.equal(d.slots[0]!.revision?.sha256, hash(bytesA));
    assert.equal(d.breadcrumb[1]!.id, archive.id);
    const approvedFile = await db.libraryRevision.findUniqueOrThrow({
      where: { id: first.id },
    });
    const newer = await upload(
      "approved.png",
      await sharp(bytesA).negate().png().toBuffer(),
      job.id,
      approvedFile.entryId,
    );
    assert.notEqual(newer.id, first.id);
    const approvedList = await catalog.list(a, p, { view: "approved" });
    const pinnedFile = approvedList.items.find(
      (f) => f.id === approvedFile.entryId,
    );
    assert.equal(pinnedFile?.revisions[0]?.id, newer.id);
    assert.equal(pinnedFile?.approvedRevisionId, first.id);
    assert.notEqual(pinnedFile?.coverRevisionId, newer.id);
    assert.equal(pinnedFile?.parentName, job.name);
    const races = await Promise.allSettled(
      drafts.map((i) =>
        assets.approve(a, p, job.id, {
          requestId: uuid(),
          revisionId: i.id,
          expectedVersion: 1,
          slot: "Story",
        }),
      ),
    );
    assert.equal(races.filter((x) => x.status === "fulfilled").length, 1);
    await assets.approve(a, p, job.id, approval);
    assert.equal((await catalog.details(a, p, job.id)).slots[0]!.version, 2);
    const recover = await assets.select(a, p, one.id, {
      generation: 1,
      relativePath: "poster.png",
      requestId: uuid(),
    });
    await catalog.change(a, p, campaign.id, { action: "trash" });
    assert.equal((await assets.save(a, p, recover.id)).state, "held");
    const recovery = await catalog.recovery(a, p);
    assert.ok(recovery.sessions.some((s) => s.sessionId === one.id));
    assert.ok(recovery.pending.some((i) => i.id === recover.id && !i.canSave));
    assert.equal(
      (await http("/revisions/" + first.id + "/download")).status,
      404,
    );
    await assert.rejects(make(tasks[0]!.id));
    await catalog.change(a, p, campaign.id, { action: "restore" });
    assert.equal((await assets.lookup(a, p, recover.requestId)).state, "held");
    assert.equal((await assets.save(a, p, recover.id)).state, "saved");
    await assert.rejects(
      assets.select(a, p, one.id, {
        generation: 0,
        relativePath: "poster.png",
        requestId: uuid(),
      }),
    );
    await assert.rejects(assets.download(other, p, source.id));
    const queued = await assets.select(a, p, two.id, {
      generation: 1,
      relativePath: "poster.png",
      requestId: uuid(),
    });
    const revoking = await make(tasks[0]!.id);
    await until(async () => held.has(revoking.id));
    await db.projectMember.delete({
      where: { projectId_userId: { projectId: p, userId: a } },
    });
    assert.equal(
      (
        await sessions.list(
          { id: a, workspaceId: w.id, permissions: grants, roles: [] },
          { limit: 100 },
        )
      ).items.length,
      0,
    );
    await until(async () => {
      const s = await db.proboxAiSession.findUniqueOrThrow({
        where: { id: revoking.id },
      });
      return (
        s.status === "INTERRUPTED" && s.recoveryReason === "AUTHORIZATION_LOST"
      );
    });
    assert.ok(aborted.has(revoking.id));
    await assert.rejects(assets.save(a, p, queued.id));
    await db.projectMember.create({ data: { projectId: p, userId: a } });
    assert.equal(
      (await catalog.details(a, p, job.id)).sessions.find(
        (s) => s.sessionId === revoking.id,
      )?.canSelectOutput,
      false,
    );
    // A later turn must verify the retained workspace. A missing checkpoint cannot claim success.
    await catalog.change(a, p, campaign.id, {
      action: "edit",
      name: "Battery",
    });
    const generation = await db.libraryBinding.findUniqueOrThrow({
      where: { sessionId: one.id },
    });
    assert.ok(generation.checkpoint);
    await bindings
      .prepare(
        a,
        p,
        one.id,
        (await db.proboxAiSession.findUniqueOrThrow({ where: { id: one.id } }))
          .managedWorkspaceId!,
        1 + generation.generation,
      )
      .then(
        () => assert.fail("stale lease accepted"),
        () => undefined,
      );
    const key = (
      await db.proboxAiSession.findUniqueOrThrow({ where: { id: one.id } })
    ).managedWorkspaceId!;
    held.delete(one.id);
    await sessions.acceptFollowUp(
      a,
      one.id,
      "Render another draft after the move",
      uuid(),
    );
    await until(async () => held.has(one.id));
    held.get(one.id)!();
    await until(async () => {
      if (runnerError) throw runnerError;
      return (
        (await db.proboxAiSession.findUniqueOrThrow({ where: { id: one.id } }))
          .status === "COMPLETED"
      );
    });
    const second = await db.libraryBinding.findUniqueOrThrow({
      where: { sessionId: one.id },
    });
    assert.equal(second.generation, generation.generation + 1);
    await bindings.prepare(a, p, one.id, key, second.generation);
    await assert.rejects(
      assets.select(a, p, one.id, {
        requestId: uuid(),
        relativePath: "poster.png",
        generation: generation.generation,
      }),
    );
    await writeFile(join(one.cwd, "uncheckpointed.txt"), "new bytes");
    await assert.rejects(
      bindings.prepare(a, p, one.id, key, second.generation),
      /checkpoint/,
    );
    const nested = await catalog.create(a, p, {
      kind: "folder",
      parentId: job.id,
      name: "Nested",
    });
    await catalog.change(a, p, nested.id, { action: "trash" });
    await catalog.change(a, p, campaign.id, { action: "trash" });
    await catalog.change(a, p, campaign.id, { action: "restore" });
    await assert.rejects(catalog.details(a, p, nested.id));
    await catalog.create(a, p, {
      kind: "folder",
      parentId: job.id,
      name: "Nested",
    });
    await assert.rejects(
      catalog.change(a, p, nested.id, { action: "restore" }),
      /exists/,
    );
    assert.equal(
      (
        await catalog.change(a, p, nested.id, {
          action: "restore",
          name: "Recovered Nested",
        })
      ).id,
      nested.id,
    );
    const future = await assets.select(a, p, two.id, {
      requestId: uuid(),
      relativePath: "poster.png",
      generation: 1,
    });
    const raced = await Promise.all([
      assets.save(a, p, future.id),
      catalog.change(a, p, campaign.id, { action: "trash" }),
    ]);
    assert.ok(["saved", "held"].includes(raced[0].state));
    await assert.rejects(assets.download(a, p, future.id));
    await catalog.change(a, p, campaign.id, { action: "restore" });
    assert.equal((await assets.save(a, p, future.id)).state, "saved");
    const project2 = await db.project.create({
      data: {
        departmentId: dep.id,
        workspaceId: w.id,
        name: "Second",
        directoryName: "second",
        creatorId: a,
        members: { create: { userId: a } },
      },
    });
    await catalog.enable(a, project2.id);
    await assert.rejects(
      catalog.change(a, p, nested.id, {
        action: "move",
        parentId: project2.id,
      }),
    );
    await assert.rejects(assets.download(a, project2.id, source.id));
    await worker.tick();
    const preview = await http("/revisions/" + first.id + "/preview");
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/png");
    const bad = await assets.begin(a, p, {
      requestId: uuid(),
      folderId: p,
      name: "bad",
      size: 4,
      sha256: hash("test"),
    });
    await assert.rejects(assets.upload(a, p, bad.id, Buffer.from("nope")));
    await assert.rejects(assets.save(a, p, bad.id));
    assert.equal(
      browserProxyAllowed(
        "POST",
        "projects/" + p + "/library/intents/" + bad.id + "/bytes",
      ),
      true,
    );
    assert.equal(
      browserProxyAllowed("DELETE", "projects/" + p + "/library"),
      false,
    );
    {
      const bytes = Buffer.alloc(65 * 1024 ** 2, 0x35);
      const expected = hash(bytes);
      const intent = await assets.begin(a, p, {
        requestId: uuid(),
        folderId: p,
        name: "large-media.mp4",
        size: bytes.length,
        sha256: expected,
      });
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)]), "large-media.mp4");
      const sent = await fetch(base + "/intents/" + intent.id + "/bytes", {
        method: "POST",
        body: form,
        headers: { "x-fixture-actor": a },
      });
      assert.equal(sent.status, 201, await sent.text());
      const saved = await assets.save(a, p, intent.id);
      const reopened = await http(
        "/revisions/" + saved.revisionId + "/download",
      );
      assert.equal(reopened.status, 200);
      assert.equal(hash(Buffer.from(await reopened.arrayBuffer())), expected);
      console.log(
        "65 MiB authenticated Project Files upload, save and download passed",
      );
    }
    {
      await db.projectPlugin.create({
        data: {
          projectId: p,
          selector: "video@video-local",
          version: "0.1.0",
          inventory: {},
        },
      });
      const url = (await app.getUrl()) + "/projects/" + p + "/plugins/video";
      const call = (
        path: string,
        method: string,
        payload?: unknown,
        actor = a,
      ) =>
        fetch(url + path, {
          method,
          headers: {
            "x-fixture-actor": actor,
            "Content-Type": "application/json",
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
      assert.equal(
        (await call("/policy", "GET", undefined, other)).status,
        404,
      );
      const viewer = await user("+998000000004");
      await db.projectMember.create({
        data: { projectId: p, userId: viewer.id },
      });
      assert.equal(
        (await call("/policy", "GET", undefined, viewer.id)).status,
        403,
      );
      const policy = {
        session_cap: 200000,
        monthly_cap: 500000,
        threshold: 100000,
      };
      assert.equal((await call("/policy", "PUT", policy)).status, 200);
      assert.equal(
        (await (await call("/policy", "GET")).json()).policy.session_cap,
        policy.session_cap,
      );
      const key = "d".repeat(64);
      const pending = JSON.stringify({
        state: "pending",
        expires: Date.now() / 1000 + 60,
        bound_micros: 150000,
        quote_id: key,
      });
      await db.$executeRaw`INSERT INTO video_records VALUES (${p},'quote',${key},${pending})`;
      assert.equal(
        (await call("/quotes/" + key + "/confirm", "POST", {})).status,
        201,
      );
      assert.equal(
        (await call("/quotes/" + key + "/confirm", "POST", {})).status,
        409,
      );
      console.log(
        "Video budget manager authorization, settings readback and single-use spend confirmation passed",
      );
    }
    const s3 = new S3Client({
      endpoint: process.env.MINIO_ENDPOINT,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.MINIO_ACCESS_KEY!,
        secretAccessKey: process.env.MINIO_SECRET_KEY!,
      },
    });
    const multipart = { Bucket: store.bucket(), Key: "fixture-multipart" };
    const m = await s3.send(new CreateMultipartUploadCommand(multipart));
    const part = await s3.send(
      new UploadPartCommand({
        ...multipart,
        UploadId: m.UploadId,
        PartNumber: 1,
        Body: psd,
      }),
    );
    await s3.send(
      new CompleteMultipartUploadCommand({
        ...multipart,
        UploadId: m.UploadId,
        MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
      }),
    );
    assert.equal(
      hash(
        Buffer.from(
          await (
            await s3.send(new GetObjectCommand(multipart))
          ).Body!.transformToByteArray(),
        ),
      ),
      hash(psd),
    );
    s3.destroy();
    console.log(
      "PASS two board-linked sessions, pinned PSD, move during execution, independent drafts, immutable approval, lost response, approval race, Trash/restore, stale generation, revoked access, failed verification, preview, multipart SHA-256",
    );
    const importRoot = process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOT!;
    await writeFile(join(importRoot, "sample.png"), bytesA);
    const manifest = join(importRoot, "batch.json");
    await writeFile(
      manifest,
      JSON.stringify({
        sourceRoot: ".",
        projectId: p,
        folders: [
          {
            parent: "",
            originalPath: "winter-legacy",
            kind: "job",
            name: "Legacy sample",
          },
        ],
        files: [
          {
            parent: "winter-legacy",
            source: "sample.png",
            originalPath: "winter-legacy/sample.png",
            name: "sample.png",
            size: bytesA.length,
            sha256: hash(bytesA),
            approval: { slot: "sample", expectedVersion: 0 },
          },
        ],
      }),
    );
    const runImport = () =>
      promisify(execFile)(
        process.execPath,
        ["scripts/import-project-library.mjs", manifest, "--apply"],
        {
          env: {
            ...process.env,
            PROBOXAI_API_BASE: base.slice(0, base.indexOf("/projects/")),
            PROBOXAI_IMPORT_TOKEN: "fixture-import",
          },
        },
      );
    await runImport();
    await runImport();
    assert.equal(
      await db.libraryEntry.count({
        where: { projectId: p, originalPath: "winter-legacy/sample.png" },
      }),
      1,
    );
    console.log(
      "PASS checksum-verified import and replay, pinned PSD manifest/preview/pick map, layer notes, follow-up from checkpoint, active revocation, nested restore, concurrent Trash/save, cross-project denial",
    );
    if (process.argv.includes("--browser")) {
      const frontend = process.env.PROBOXAI_TEST_FRONTEND;
      if (!frontend) throw Error("Set PROBOXAI_TEST_FRONTEND");
      const run = await promisify(execFile)(
        process.execPath,
        ["scripts/test-marketing-browser.mjs"],
        {
          cwd: frontend,
          env: {
            ...process.env,
            LIBRARY_FIXTURE_ORIGIN: await app.getUrl(),
            LIBRARY_FIXTURE_PROJECT: p,
          },
          timeout: 90000,
        },
      );
      console.log(run.stdout);
    }
    if (process.argv.includes("--scale")) {
      await db.$executeRaw`INSERT INTO "LibraryEntry"(id,"projectId","parentId",kind,name,"nameKey",ancestors,"ownerId","updatedAt") SELECT gen_random_uuid()::text,${p},${p},'job','Campaign '||g,'campaign '||g,ARRAY[${p}]::text[],${a},now() FROM generate_series(1,10000) g`;
      await db.$executeRaw`INSERT INTO "LibraryEntry"(id,"projectId","parentId",kind,name,"nameKey",ancestors,"ownerId","updatedAt") SELECT gen_random_uuid()::text,${p},id,'file','story.png','story.png',ARRAY[${p},id],${a},now() FROM "LibraryEntry" WHERE kind='job' AND "nameKey" LIKE 'campaign %' AND "parentId"=${p}`;
      await db.$executeRaw`INSERT INTO "LibraryRevision"(id,"projectId","entryId","jobId","requestedName",sha256,size,"objectKey","authorId") SELECT gen_random_uuid()::text,${p},e.id,e."parentId",'story.png',repeat('a',64),4,gen_random_uuid()::text,${a} FROM "LibraryEntry" e CROSS JOIN generate_series(1,10) WHERE e.name='story.png'`;
      await worker.tick();
      const lag = await db.$queryRaw<
        { pending: number; lag: number | null }[]
      >`SELECT count(*) FILTER(WHERE "processedAt" IS NULL)::int AS pending,round((max(extract(epoch FROM ("processedAt"-"createdAt")))*1000)::numeric)::float8 AS lag FROM "LibraryEvent" WHERE "projectId"=${p}`;
      console.log("Outbox after drain", lag[0]);
      let locked!: () => void;
      const acquired = new Promise<void>((ok) => {
        locked = ok;
      });
      const holder = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Project" WHERE id=${p} FOR NO KEY UPDATE`;
        locked();
        await wait(60);
      });
      await acquired;
      const lockStart = performance.now();
      await catalog.scope(a, p, async () => true, "projects.files.write", true);
      await holder;
      console.log(
        "Metadata commit with 60ms guard contention",
        Math.round(performance.now() - lockStart) + "ms",
      );
      await db.$executeRaw`ANALYZE "LibraryEntry"`;
      await db.$executeRaw`ANALYZE "LibraryRevision"`;
      for (const [label, path] of [
        ["browse", "/entries?view=children&limit=40"],
        ["search", "/entries?view=search&q=Campaign&limit=40"],
      ]) {
        const measure = async () => {
          const start = performance.now();
          const res = await http(path!);
          assert.equal(res.status, 200);
          assert.equal((await res.json()).items.length, 40);
          return performance.now() - start;
        };
        const cold: number[] = [],
          warm: number[] = [];
        for (let sample = 0; sample < 20; sample++) {
          await db.$disconnect();
          const restart = spawnSync(
            "pg_ctl",
            [
              "-D",
              process.env.LIBRARY_FIXTURE_PG!,
              "-l",
              join(process.env.LIBRARY_FIXTURE_PG!, "../pg.log"),
              "-m",
              "fast",
              "-w",
              "restart",
            ],
            { stdio: "ignore", windowsHide: true },
          );
          assert.equal(restart.status, 0);
          await db.$connect();
          cold.push(await measure());
        }
        for (let sample = 0; sample < 25; sample++) warm.push(await measure());
        const p95 = (times: number[]) =>
          times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!;
        const c = p95(cold),
          w = p95(warm),
          target = label === "browse" ? 300 : 500;
        console.log(
          label +
            " cold p95 " +
            c.toFixed(1) +
            "ms (20 PostgreSQL restarts, OS cache uncontrolled), warm p95 " +
            w.toFixed(1) +
            "ms (25 HTTP requests)",
        );
        assert.ok(c < target && w < target);
      }
    }
  } finally {
    await app.close();
    await db.$disconnect();
  }
}
void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
