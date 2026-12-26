import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../src/auth/auth.types";
import { PrismaService } from "../src/prisma/prisma.service";
import { ArticlesService } from "../src/articles/articles.service";

// Synthetic transaction adapter: exercises the service boundaries without a socket.
// Real PostgreSQL isolation and migration parity require the separate fixture suite.
function fixture() {
  const projectId = randomUUID(),
    workspaceId = randomUUID(),
    ownerId = randomUUID();
  const actor: AuthenticatedUser = {
    id: ownerId,
    workspaceId,
    permissions: ["projects.read", "articles.create", "articles.edit"],
    roles: [],
    type: "access",
  };
  const grants = new Set(actor.permissions),
    members = new Set<string>([ownerId]);
  let active = true,
    archived = false,
    projectExists = true;
  const spaces = new Map<
    string,
    { forest: Prisma.JsonValue; revision: number }
  >();
  const journal: unknown[] = [];
  const tx = {
    $queryRaw: jest.fn(async () => []),
    articlePublicationSpace: {
      findUnique: jest.fn<Promise<{ forest: unknown } | null>, [unknown]>(
        async () => null,
      ),
    },
    user: {
      findFirst: jest.fn(async (args) =>
        args.where.id === actor.id &&
        args.where.workspaceId === workspaceId &&
        active &&
        grants.has(
          args.where.roleAssignments.some.role.permissions.some.permissionKey,
        )
          ? { id: actor.id }
          : null,
      ),
    },
    project: {
      findFirst: jest.fn(async (args) =>
        projectExists &&
        args.where.id === projectId &&
        args.where.workspaceId === workspaceId &&
        members.has(args.where.OR[0].creatorId)
          ? { archivedAt: archived ? new Date() : null, status: "READY" }
          : null,
      ),
    },
    articleDraftSpace: {
      findUnique: jest.fn(async (args) =>
        structuredClone(
          spaces.get(
            args.where.projectId_ownerId.projectId +
              ":" +
              args.where.projectId_ownerId.ownerId,
          ) ?? null,
        ),
      ),
    },
    $executeRaw: jest.fn(
      async (
        _sql,
        projectId,
        ownerId,
        _projectRefId,
        _ownerRefId,
        revision,
        json,
      ) => {
        const forest = JSON.parse(json);
        spaces.set(projectId + ":" + ownerId, { revision, forest });
        journal.push({ projectId, ownerId, revision, forest });
        return 1;
      },
    ),
  };
  let tail = Promise.resolve();
  const prisma = {
    $transaction: jest.fn((run) => {
      const result = tail.then(async () => {
        const before = structuredClone(spaces),
          count = journal.length;
        try {
          return await run(tx);
        } catch (error) {
          spaces.clear();
          for (const [key, value] of before) spaces.set(key, value);
          journal.splice(count);
          throw error;
        }
      });
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }),
  };
  const service = new ArticlesService(prisma as unknown as PrismaService);
  const create = (revision = 0) =>
    service.create(actor, projectId, revision, {
      id: randomUUID(),
      title: "Synthetic private draft",
      text: "Private synthetic content",
    });
  return {
    actor,
    projectId,
    workspaceId,
    grants,
    members,
    spaces,
    journal,
    tx,
    prisma,
    service,
    create,
    ban: () => {
      active = false;
    },
    archive: () => {
      archived = true;
    },
    removeProject: () => {
      projectExists = false;
    },
  };
}
describe("article draft authority and atomic preservation", () => {
  it("represents old projects with an empty revision-zero space without writing", async () => {
    const f = fixture();
    expect(await f.service.read(f.actor, f.projectId)).toEqual({
      format: 1,
      revision: 0,
      articles: [],
      readingOrder: [],
    });
    expect(f.spaces.size).toBe(0);
  });
  it("allows concurrent readers while serializing writers before checking grants", async () => {
    const f = fixture();
    await f.service.read(f.actor, f.projectId);
    await f.create();
    expect(
      f.tx.$queryRaw.mock.calls.map((args: unknown[]) => String(args[0])),
    ).toEqual([
      expect.stringContaining("FOR SHARE"),
      expect.stringContaining("FOR UPDATE"),
    ]);
    expect(f.tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      f.tx.user.findFirst.mock.invocationCallOrder[0]!,
    );
  });
  it("create grant alone permits creation but never editing or arrangement", async () => {
    const f = fixture();
    f.grants.delete("articles.edit");
    const s = await f.create();
    await expect(
      f.service.edit(f.actor, f.projectId, s.articles[0]!.id, 1, {
        title: "Changed",
        text: "",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.service.arrange(f.actor, f.projectId, 1, {
        articles: [{ id: s.articles[0]!.id, parentId: null }],
        readingOrder: s.readingOrder,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.service.remove(f.actor, f.projectId, s.articles[0]!.id, 1),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.journal.length).toBe(1);
  });
  it("edit grant alone permits existing owned edits but never creation", async () => {
    const f = fixture(),
      s = await f.create();
    f.grants.delete("articles.create");
    await expect(f.create(1)).rejects.toMatchObject({ status: 403 });
    expect(
      (
        await f.service.edit(f.actor, f.projectId, s.articles[0]!.id, 1, {
          title: "Changed",
          text: "",
        })
      ).revision,
    ).toBe(2);
  });
  it.each(["grant", "membership", "account", "workspace", "project"])(
    "rechecks %s after the caller's earlier authorization snapshot",
    async (kind) => {
      const f = fixture();
      const s = await f.create();
      if (kind === "grant") f.grants.clear();
      if (kind === "membership") f.members.clear();
      if (kind === "account") f.ban();
      if (kind === "workspace") f.actor.workspaceId = randomUUID();
      if (kind === "project") f.removeProject();
      await expect(f.create(1)).rejects.toBeDefined();
      await expect(
        f.service.read(f.actor, f.projectId, s.articles[0]!.id),
      ).rejects.toBeDefined();
      expect(f.journal.length).toBe(1);
    },
  );
  it("ignores read-all/manage-all as substitutes for membership", async () => {
    const f = fixture();
    f.actor.permissions.push("projects.read-all", "projects.manage-all");
    f.members.clear();
    await expect(f.create()).rejects.toMatchObject({ status: 404 });
  });
  it("isolates a private space even from another member with broad grants", async () => {
    const f = fixture(),
      s = await f.create();
    const original = f.actor.id;
    f.actor.id = randomUUID();
    f.members.add(f.actor.id);
    f.actor.permissions.push("projects.manage-all");
    const other = await f.service.read(f.actor, f.projectId);
    expect(other).toMatchObject({
      articles: [],
      readingOrder: [],
      revision: 0,
    });
    await expect(
      f.service.read(f.actor, f.projectId, s.articles[0]!.id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      f.service.edit(f.actor, f.projectId, s.articles[0]!.id, 0, {
        title: "Leak",
        text: "",
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      f.service.remove(f.actor, f.projectId, s.articles[0]!.id, 0),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.spaces.get(f.projectId + ":" + original)?.revision).toBe(1);
  });
  it("returns Previous/Next from explicit reading order and preserves content during reparenting", async () => {
    const f = fixture();
    const a = (await f.create()).articles[0]!,
      b = (await f.create(1)).articles[1]!;
    const arranged = await f.service.arrange(f.actor, f.projectId, 2, {
      articles: [
        { id: a.id, parentId: b.id },
        { id: b.id, parentId: null },
      ],
      readingOrder: [b.id, a.id],
    });
    expect(arranged.articles[0]).toEqual({ ...a, parentId: b.id });
    expect(await f.service.read(f.actor, f.projectId, b.id)).toMatchObject({
      previousId: null,
      nextId: a.id,
      revision: 3,
    });
    expect(await f.service.read(f.actor, f.projectId, a.id)).toMatchObject({
      previousId: b.id,
      nextId: null,
    });
  });
  it("rejects removal, hidden foreign parents, and cycles without changing content", async () => {
    const f = fixture(),
      s = await f.create(),
      id = s.articles[0]!.id;
    for (const dto of [
      { articles: [], readingOrder: [] },
      { articles: [{ id, parentId: randomUUID() }], readingOrder: [id] },
      { articles: [{ id, parentId: id }], readingOrder: [id] },
    ]) {
      await expect(
        f.service.arrange(f.actor, f.projectId, 1, dto),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(await f.service.read(f.actor, f.projectId)).toEqual(s);
    expect(f.journal.length).toBe(1);
  });
  it("creates and moves long articles atomically and keeps placement on text-only edits", async () => {
    const f = fixture();
    const parent = (await f.create()).articles[0]!;
    const id = randomUUID();
    const content = {
      title: "Long article",
      text: "Notes 🌲\n".repeat(30_000),
    };
    const grouped = await f.service.create(f.actor, f.projectId, 1, {
      id,
      ...content,
      parentId: parent.id.toUpperCase(),
    });
    expect(grouped.articles[1]).toEqual({
      ...content,
      id,
      parentId: parent.id,
    });
    expect(await f.service.read(f.actor, f.projectId)).toEqual(grouped);
    for (const parentId of [randomUUID(), parent.id, id]) {
      await expect(
        f.service.edit(f.actor, f.projectId, parent.id, 2, {
          title: "Invalid move",
          text: "",
          parentId,
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(await f.service.read(f.actor, f.projectId)).toEqual(grouped);
    const edited = await f.service.edit(f.actor, f.projectId, id, 2, {
      ...content,
      title: "Updated",
    });
    expect(edited.articles[1]!.parentId).toBe(parent.id);
    const root = await f.service.edit(f.actor, f.projectId, id, 3, {
      ...content,
      parentId: null,
    });
    expect(root.articles[1]!.parentId).toBeNull();
    expect(root.readingOrder).toEqual(grouped.readingOrder);
  });
  it("keeps a draft in a published group without copying it, even when that group is later removed", async () => {
    const f = fixture();
    const group = randomUUID();
    const id = randomUUID();
    const content = { title: "Draft", text: "Notes" };
    const published = f.tx.articlePublicationSpace.findUnique;
    published.mockResolvedValueOnce({
      forest: {
        format: 1,
        articles: [{ id: group, parentId: null }],
        readingOrder: [group],
      },
    });
    const saved = await f.service.create(f.actor, f.projectId, 0, {
      id,
      ...content,
      publishedParentId: group.toUpperCase(),
    });
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: f.projectId } }),
    );
    expect(saved.articles).toEqual([
      { id, ...content, parentId: null, publishedParentId: group },
    ]);
    const child = randomUUID();
    await f.service.create(f.actor, f.projectId, 1, {
      id: child,
      ...content,
      parentId: id,
    });
    await f.service.edit(f.actor, f.projectId, id, 2, {
      ...content,
      title: "New title",
      publishedParentId: group,
    });
    expect(published).toHaveBeenCalledTimes(1);
    const removed = await f.service.remove(f.actor, f.projectId, id, 3);
    expect(removed.articles).toEqual([
      { id: child, ...content, parentId: null, publishedParentId: group },
    ]);
    await f.service.edit(f.actor, f.projectId, child, 4, {
      ...content,
      publishedParentId: null,
    });
    expect(await f.service.read(f.actor, f.projectId, child)).toHaveProperty(
      "publishedParentId",
      null,
    );
  });
  it("rejects missing, conflicting, cyclic and excessively deep published groups atomically", async () => {
    const f = fixture();
    const original = await f.create();
    const id = original.articles[0]!.id;
    const readingOrder = Array.from({ length: 8 }, () => randomUUID());
    const published = f.tx.articlePublicationSpace.findUnique;
    published.mockResolvedValue({
      forest: {
        format: 1,
        readingOrder,
        articles: readingOrder.map((key, i) => ({
          id: key,
          parentId: readingOrder[i - 1] ?? null,
        })),
      },
    });
    for (const draft of [
      { id: randomUUID(), parentId: id, publishedParentId: readingOrder[0] },
      { id: readingOrder[1]!, publishedParentId: readingOrder[2] },
      { id: randomUUID(), publishedParentId: randomUUID() },
      { id: randomUUID(), publishedParentId: readingOrder[7] },
    ]) {
      await expect(
        f.service.create(f.actor, f.projectId, 1, {
          ...draft,
          title: "Invalid",
          text: "",
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(await f.service.read(f.actor, f.projectId)).toEqual(original);
    await f.service.edit(f.actor, f.projectId, id, 1, {
      title: "Valid",
      text: "",
      publishedParentId: readingOrder[6],
    });
    expect(await f.service.read(f.actor, f.projectId, id)).toHaveProperty(
      "publishedParentId",
      readingOrder[6],
    );
  });
  it("removes only the requested group and promotes its children without disturbing other relationships or reading order", async () => {
    const f = fixture();
    const root = randomUUID(),
      group = randomUUID(),
      a = randomUUID(),
      b = randomUUID(),
      leaf = randomUUID();
    const nodes = [
      { id: root, parentId: null },
      { id: group, parentId: root },
      { id: a, parentId: group },
      { id: b, parentId: group },
      { id: leaf, parentId: a },
    ];
    for (const [revision, node] of nodes.entries())
      await f.service.create(f.actor, f.projectId, revision, {
        ...node,
        title: node.id,
        text: "Contents",
      });
    const before = await f.service.arrange(f.actor, f.projectId, 5, {
      articles: nodes,
      readingOrder: [b, group, leaf, root, a],
    });
    await expect(
      f.service.remove(f.actor, f.projectId, group, 5),
    ).rejects.toMatchObject({ status: 409 });
    expect(await f.service.read(f.actor, f.projectId)).toEqual(before);
    const result = await f.service.remove(f.actor, f.projectId, group, 6);
    expect(result).toMatchObject({
      revision: 7,
      articles: [
        { id: root, parentId: null },
        { id: a, parentId: root },
        { id: b, parentId: root },
        { id: leaf, parentId: a },
      ],
      readingOrder: [b, leaf, root, a],
    });
    expect(f.journal[5]).toMatchObject({
      forest: { articles: before.articles },
    });
    await expect(
      f.service.remove(f.actor, f.projectId, group, 7),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.journal).toHaveLength(7);
    const promoted = await f.service.remove(f.actor, f.projectId, root, 7);
    expect(promoted.articles.map((node) => node.parentId)).toEqual([
      null,
      null,
      a,
    ]);
  });
  it("retains a revision after removing the last draft and rolls back failed deletion writes", async () => {
    const f = fixture();
    const before = await f.create();
    const id = before.articles[0]!.id;
    f.tx.$executeRaw.mockRejectedValueOnce(
      new Error("synthetic persistence failure"),
    );
    await expect(
      f.service.remove(f.actor, f.projectId, id, 1),
    ).rejects.toThrow();
    expect(await f.service.read(f.actor, f.projectId)).toEqual(before);
    expect(await f.service.remove(f.actor, f.projectId, id, 1)).toEqual({
      format: 1,
      revision: 2,
      articles: [],
      readingOrder: [],
    });
    expect(await f.create(2)).toMatchObject({ revision: 3 });
  });
  it("sends the full draft only once and rejects a conflicting retained revision", async () => {
    const f = fixture();
    const before = await f.create();
    const [sql, ...params] = f.tx.$executeRaw.mock.calls[0]!;
    expect(
      params.filter((v) => String(v).includes("Private synthetic content")),
    ).toHaveLength(1);
    expect(sql.join("?")).toContain('INSERT INTO "ArticleDraftRevision"');
    f.tx.$executeRaw.mockResolvedValueOnce(0);
    await expect(f.create(1)).rejects.toMatchObject({
      status: 409,
      response: { code: "CONSTRAINT_CONFLICT", action: "articleDrafts" },
    });
    expect(await f.service.read(f.actor, f.projectId)).toEqual(before);
  });
  it("admits one concurrent writer and leaves the stale writer's content unapplied", async () => {
    const f = fixture(),
      s = await f.create(),
      id = s.articles[0]!.id;
    const results = await Promise.allSettled([
      f.service.edit(f.actor, f.projectId, id, 1, {
        title: "First",
        text: "one",
      }),
      f.service.edit(f.actor, f.projectId, id, 1, {
        title: "Second",
        text: "two",
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(f.journal.length).toBe(2);
  });
  it("rolls back the draft snapshot if revision preservation fails", async () => {
    const f = fixture(),
      s = await f.create();
    f.tx.$executeRaw.mockRejectedValueOnce(
      new Error("synthetic persistence failure"),
    );
    await expect(
      f.service.edit(f.actor, f.projectId, s.articles[0]!.id, 1, {
        title: "Lost",
        text: "",
      }),
    ).rejects.toThrow();
    expect(await f.service.read(f.actor, f.projectId)).toEqual(s);
    expect(f.journal.length).toBe(1);
  });
  it("retains read access but blocks new writes after project archival", async () => {
    const f = fixture(),
      s = await f.create();
    f.archive();
    expect(await f.service.read(f.actor, f.projectId)).toEqual(s);
    await expect(f.create(1)).rejects.toMatchObject({ status: 409 });
    await expect(
      f.service.remove(f.actor, f.projectId, s.articles[0]!.id, 1),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("does not expose dependency metadata through recognized read availability failures", async () => {
    const f = fixture();
    f.prisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientInitializationError(
        "secret connection path",
        "fixture",
        "P1001",
      ),
    );
    await expect(f.service.read(f.actor, f.projectId)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({
        code: "READ_DEPENDENCY_UNAVAILABLE",
      }),
    });
  });
});
