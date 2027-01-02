import type { ProjectEmployee } from "@prisma/client";
import { promises as fs } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaService } from "../src/prisma/prisma.service";
import {
  dependencyEvidence,
  mergeEvidence,
} from "../src/employees/employee-context-summary";
import { employeeProjectChanges } from "../src/employees/employee-project-files";
import { commitProjectMutation } from "../src/employees/employee-project-mutation";
import {
  mutationFile,
  mutationParents,
} from "../src/employees/employee-deletion-guard";
import { projectPublishIdentity } from "../src/employees/employee-project-lookup";
import {
  prepareProjectReceipts,
  type ProjectMutation,
} from "../src/employees/employee-project-receipts";
import { readTurnProjectPath } from "../src/employees/employee-project-sources";
import { refsJson } from "../src/employees/employee-search";
import { parseTurnResponse } from "../src/employees/employee-turn-contract";
import { validateEvidence } from "../src/employees/employee-turn-context";

describe("project write evidence", () => {
  const e = {
    id: "employee",
    ownerId: "owner",
    workspaceId: "workspace",
    projectId: "project",
    capabilities: ["search", "session"],
    revision: 1,
    paused: false,
  } as ProjectEmployee;
  const grants = new Set([
    "employees.manage-own",
    "projects.read",
    "projects.files.read",
  ]);
  const step = {
    id: "work",
    runId: "run",
    key: "demo",
    dependencies: [] as string[],
    sourceRefs: refsJson([]),
  };
  const continuation = { id: "plan", sourceRefs: refsJson([]) };
  const prerequisite = { sourceRefs: refsJson([]) };
  let home: string, root: string;
  const save = jest.fn(({ where, data }) => {
    const work = where.id === step.id ? step : continuation;
    expect(where).toMatchObject({
      id: work.id,
      runId: step.runId,
      sourceRefs: { equals: work.sourceRefs },
    });
    work.sourceRefs = data.sourceRefs;
    return { count: 1 };
  });
  const db = {
    $transaction: (fn: (tx: PrismaService) => unknown) => fn(db),
    $queryRaw: () => [{ permissions: [...grants] }],
    projectEmployee: { findUnique: () => e },
    project: {
      findFirst: () => ({
        directoryName: "project",
        department: { homePath: home },
      }),
      findUnique: () => ({ workspaceId: e.workspaceId, status: "READY" }),
    },
    projectLifecycleExecution: {
      create: () => ({ id: "execution" }),
      update: async () => ({}),
    },
    employeeWork: {
      findMany: ({ where }: any) => {
        if (where.key?.in) {
          expect(where).toMatchObject({
            runId: step.runId,
            key: { in: ["prior"] },
          });
          return [prerequisite];
        }
        expect(where).toMatchObject({
          runId: step.runId,
          kind: "plan",
          state: "queued",
          dependencies: { has: step.key },
        });
        return [continuation];
      },
      updateMany: save,
    },
  } as unknown as PrismaService;
  const observationsFor = async (paths: string[], metadataOnly: boolean) => {
    const observations = await Promise.all(
      paths.map((path) => readTurnProjectPath(db, e, { path, metadataOnly })),
    );
    const refs = refsJson(
      observations.flatMap((observation) => observation.refs),
    );
    expect(refs).toHaveLength(paths.length);
    return refs;
  };
  const observe = (...paths: string[]) => observationsFor(paths, false);
  const metadata = (...paths: string[]) => observationsFor(paths, true);
  const bind = async (...paths: string[]) => {
    const refs = await observe(...paths);
    step.sourceRefs = continuation.sourceRefs = refs;
    return refs;
  };
  const prepare = (change: ProjectMutation) =>
    prepareProjectReceipts(db, root, { e, grants, step }, change);
  const writer = (prepareChange = prepare) =>
    employeeProjectChanges(db, root, e.projectId, e.ownerId, async (tx) => {
      await validateEvidence(tx, e, grants, step.sourceRefs);
      return {
        workId: step.id,
        approved: [],
        deletionVersions: [],
        reviewedAt: null,
        canDelete: false,
        prepareChange,
      };
    });
  const published = async (path: string) =>
    projectPublishIdentity(await fs.lstat(join(root, path), { bigint: true }));
  beforeEach(async () => {
    home = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), "project-receipts-")),
    );
    root = join(home, "project");
    await fs.mkdir(root);
    jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: home,
    });
    save.mockClear();
    step.dependencies = [];
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("accepts an explicit metadata lookup and rejects ambiguous content requests", () => {
    const read = { tool: "file.lookup", path: "demo.html", metadataOnly: true };
    expect(parseTurnResponse(read)).toEqual(read);
    expect(
      parseTurnResponse({ ...read, metadataOnly: false, offset: 10 }),
    ).toMatchObject({ offset: 10 });
    for (const other of [
      { offset: 0 },
      { metadataOnly: "true" },
      { mode: "text" },
    ])
      expect(() => parseTurnResponse({ ...read, ...other })).toThrow();
  });

  it("cannot change a file that supplied content to a prior dependency", async () => {
    const path = "index.html";
    await fs.writeFile(join(root, path), "existing file");
    prerequisite.sourceRefs = await observe(path);
    step.dependencies = ["prior"];
    step.sourceRefs = continuation.sourceRefs = await metadata(path);
    await expect(prepare({ operation: "edit", path })).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    step.sourceRefs = continuation.sourceRefs = [];
    await expect(prepare({ operation: "trash", path })).rejects.toThrow(
      "SOURCE_CHANGED",
    );
  });

  it("keeps the running Session and its continuation current after mkdir, creation and an unrelated edit", async () => {
    await fs.writeFile(join(root, "other.txt"), "one\ntwo");
    const paths = ["", "demo", "demo/index.html", "demo/theme.css"];
    const earlier = await bind(...paths);
    const write = writer();
    for (const [operation, path, before, after] of [
      ["mkdir", "demo", "", ""],
      ["create", "demo/index.html", "", "<h1>demo</h1>"],
      ["create", "demo/theme.css", "", "h1 { color: blue; }"],
      ["edit", "demo/index.html", "demo", "headline"],
      ["edit", "other.txt", "one", "changed"],
    ]) {
      await write({ operation, path, before, after }, () => true);
      expect(step.sourceRefs).toEqual(await metadata(...paths));
      expect(continuation.sourceRefs).toEqual(step.sourceRefs);
    }
    await expect(validateEvidence(db, e, grants, earlier)).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    const current = step.sourceRefs;
    await fs.writeFile(join(root, "demo/index.html"), "external change");
    await expect(
      write(
        { operation: "create", path: "other.md", before: "", after: "new" },
        () => true,
      ),
    ).rejects.toThrow("SOURCE_CHANGED");
    expect(step.sourceRefs).toBe(current);
    expect(await fs.readdir(root)).not.toContain("other.md");
  });

  it("keeps content observed before dispatch immutable, even if the tool supplies a provenance flag", async () => {
    const path = "existing.html";
    await fs.writeFile(join(root, path), "original content");
    await bind("", path);
    const write = writer();
    const edit = {
      operation: "edit",
      path,
      before: "original",
      after: "other",
    };
    await expect(write(edit, () => true)).rejects.toThrow("SOURCE_CHANGED");
    await expect(
      write({ ...edit, metadataOnly: true }, () => true),
    ).rejects.toThrow();
    await expect(prepare({ operation: "trash", path })).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    expect(await fs.readFile(join(root, path), "utf8")).toBe(
      "original content",
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the stronger content receipt across either read order and dependency order", async () => {
    const path = "demo.html";
    await fs.writeFile(join(root, path), "<h1>old</h1>");
    const content = await observe(path);
    const preflight = await metadata(path);
    expect(preflight[0]?.projectPath).toEqual({
      employeeId: e.id,
      path,
      metadataOnly: true,
    });
    for (const [first, second] of [
      [content, preflight],
      [preflight, content],
    ] as const) {
      const refs = [...first];
      mergeEvidence(refs, second);
      expect(refs).toEqual(content);
      expect(dependencyEvidence([...first, ...second])).toEqual(content);
      step.sourceRefs = continuation.sourceRefs = refs;
      await expect(prepare({ operation: "edit", path })).rejects.toThrow(
        "SOURCE_CHANGED",
      );
    }
    step.sourceRefs = preflight;
    continuation.sourceRefs = content;
    await expect(prepare({ operation: "edit", path })).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    expect(preflight[0]?.projectPath?.metadataOnly).toBe(true);
    await fs.writeFile(join(root, path), "<h1>new</h1>");
    const changed = await metadata(path);
    expect(() => mergeEvidence(content, changed)).toThrow("SOURCE_CHANGED");
    expect(() => dependencyEvidence([...changed, ...content])).toThrow(
      "SOURCE_CHANGED",
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("preserves metadata-only preflight until the exact edit is verified by a new content lookup", async () => {
    const path = "demo.html";
    const source = "<h1>old</h1>";
    await fs.writeFile(join(root, path), source);
    const initial = await readTurnProjectPath(db, e, {
      path,
      metadataOnly: true,
    });
    expect(initial.result).toEqual({
      scope: "project_directory",
      path,
      metadataOnly: true,
      kind: "file",
      size: Buffer.byteLength(source),
    });
    for (const input of [
      { metadataOnly: "true" },
      { metadataOnly: true, offset: 0 },
    ])
      expect(await readTurnProjectPath(db, e, { path, ...input })).toEqual({
        result: { unavailable: true },
        refs: [],
      });
    const pinned = refsJson(initial.refs);
    step.sourceRefs = continuation.sourceRefs = pinned;
    const edit = { operation: "edit", path, before: "old", after: "new" };
    await writer()(edit, () => true);
    await expect(validateEvidence(db, e, grants, pinned)).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    expect(step.sourceRefs).toEqual(await metadata(path));
    expect(continuation.sourceRefs).toEqual(step.sourceRefs);
    const checked = await readTurnProjectPath(db, e, { path });
    expect(checked.result).toMatchObject({
      kind: "file",
      text: "<h1>new</h1>",
    });
    const final = [...continuation.sourceRefs];
    mergeEvidence(final, checked.refs);
    expect(final).toEqual(refsJson(checked.refs));
    expect(final[0]?.projectPath?.metadataOnly).toBeUndefined();
  });

  it("does not edit a same-size replacement swapped in after metadata validation", async () => {
    const path = "demo.html";
    await fs.writeFile(join(root, path), "<h1>old</h1>");
    step.sourceRefs = continuation.sourceRefs = await metadata(path);
    const write = writer(async (change) => {
      const refresh = await prepare(change);
      await fs.writeFile(join(root, "replaced"), "<h2>old</h2>");
      await fs.rename(join(root, "replaced"), join(root, path));
      return refresh;
    });
    await expect(
      write(
        { operation: "edit", path, before: "old", after: "new" },
        () => true,
      ),
    ).rejects.toThrow("Project file change not confirmed");
    expect(await fs.readFile(join(root, path), "utf8")).toBe("<h2>old</h2>");
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["create", "edit", "mkdir"] as const)(
    "does not publish %s into a replaced directory or follow its symlink",
    async (operation) => {
      await fs.mkdir(join(root, "src"));
      await fs.mkdir(join(home, "other"));
      const path = "src/a.txt";
      if (operation === "edit") await fs.writeFile(join(root, path), "one two");
      const parents = await mutationParents(root, path);
      const key =
        operation === "edit" ? (await mutationFile(root, path)).key : undefined;
      await expect(
        commitProjectMutation(
          { root, operation, path, parents, key, before: "one", after: "new" },
          async () => {
            await fs.rename(join(root, "src"), join(root, "old"));
            await fs.symlink(join(home, "other"), join(root, "src"));
          },
          () => true,
        ),
      ).rejects.toThrow();
      expect(await fs.readdir(join(home, "other"))).toEqual([]);
      expect(await fs.readdir(join(root, "old"))).toEqual(
        operation === "edit" ? ["a.txt"] : [],
      );
      if (operation === "edit")
        expect(await fs.readFile(join(root, "old/a.txt"), "utf8")).toBe(
          "one two",
        );
    },
  );

  it.each(["chmod", "rewrite", "revoke", "cancel"] as const)(
    "stops an edit at the final authorization boundary on %s",
    async (scenario) => {
      const path = "review.txt",
        file = join(root, path);
      await fs.writeFile(file, "one two", { mode: 0o600 });
      const { key, parents } = await mutationFile(root, path);
      let active = true;
      await expect(
        commitProjectMutation(
          {
            root,
            operation: "edit",
            path,
            parents,
            key,
            before: "one",
            after: "new",
          },
          async () => {
            if (scenario === "chmod") await fs.chmod(file, 0o400);
            if (scenario === "rewrite") await fs.writeFile(file, "one six");
            if (scenario === "revoke") throw new Error("revoked");
            if (scenario === "cancel") active = false;
          },
          () => active,
        ),
      ).rejects.toThrow();
      expect(await fs.readdir(root)).toEqual([path]);
      expect(await fs.readFile(file, "utf8")).toBe(
        scenario === "rewrite" ? "one six" : "one two",
      );
    },
  );

  it("does not overwrite an intervening create, or a private trash destination", async () => {
    const path = "user.txt",
      file = join(root, path);
    const parents = await mutationParents(root, path);
    await expect(
      commitProjectMutation(
        { root, operation: "create", path, parents, after: "new" },
        async () => fs.writeFile(file, "existing"),
        () => true,
      ),
    ).rejects.toThrow();
    await fs.mkdir(join(root, ".proboxai-trash"));
    const trash = "e".repeat(32);
    const destination = join(root, ".proboxai-trash", trash);
    const trashParents = await mutationParents(
      root,
      ".proboxai-trash/" + trash,
    );
    const { key } = await mutationFile(root, path);
    await expect(
      commitProjectMutation(
        { root, operation: "trash", path, parents, key, trash, trashParents },
        async () => fs.writeFile(destination, "prior"),
        () => true,
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe("existing");
    expect(await fs.readFile(destination, "utf8")).toBe("prior");
  });

  it.each(["create", "edit", "trash", "mkdir"] as const)(
    "reports an uncertain %s after publication if directory sync fails",
    async (operation) => {
      const path = "save.txt";
      const file = join(root, path);
      const parents = await mutationParents(root, path);
      if (operation === "edit" || operation === "trash")
        await fs.writeFile(file, "one two");
      const key = ["edit", "trash"].includes(operation)
        ? (await mutationFile(root, path)).key
        : undefined;
      const trash = "b".repeat(32);
      await fs.mkdir(join(root, ".proboxai-trash"));
      const trashParents = await mutationParents(
        root,
        ".proboxai-trash/" + trash,
      );
      const request = {
        root,
        parents,
        operation,
        path,
        key,
        before: "one",
        after: "new",
        trash,
        trashParents,
      };
      const proc = spawnSync(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          `
import os, runpy, stat, sys
sync=os.fsync
def fsync(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        raise OSError("Synthetic lost sync")
    sync(fd)
os.fsync=fsync
runpy.run_path(sys.argv[1],run_name="__main__")
`,
          join(__dirname, "../deploy/employee-browser/project_mutation.py"),
        ],
        {
          cwd: "/",
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          encoding: "utf8",
          timeout: 5000,
          input: JSON.stringify(request) + "\ngo\n",
        },
      );
      expect(proc.stdout).toBe("ready\n");
      // The macOS system launcher can warn about its own temp directory.
      // The helper must never include the request, fault, file or traceback.
      expect(proc.stderr).not.toMatch(
        /save\.txt|Traceback|Synthetic lost sync|one two/,
      );
      expect(proc.status).toBe(3);
      if (operation === "mkdir")
        expect((await fs.stat(file)).isDirectory()).toBe(true);
      else if (operation === "trash") {
        expect(
          await fs.readFile(join(root, ".proboxai-trash", trash), "utf8"),
        ).toBe("one two");
        expect(await fs.readdir(root)).toEqual([".proboxai-trash"]);
      } else
        expect(await fs.readFile(file, "utf8")).toBe(
          operation === "edit" ? "new two" : "new",
        );
    },
  );
  it("never adopts a generated file replaced while receipts are being refreshed", async () => {
    await fs.mkdir(join(root, "scratch"));
    const path = "scratch/output.txt";
    step.sourceRefs = continuation.sourceRefs = [];
    const write = writer(async () => async () => {
      await fs.writeFile(join(root, "replacement"), "other");
      await fs.rename(join(root, "replacement"), join(root, path));
    });
    await expect(
      write(
        { operation: "create", path, before: "", after: "build" },
        () => true,
      ),
    ).rejects.toThrow();
    await expect(
      write({ operation: "trash", path, before: "", after: "" }, () => true),
    ).rejects.toThrow("review required");
    expect(await fs.readFile(join(root, path), "utf8")).toBe("other");
  });

  it("distinguishes a direct Trash move from an unrelated root change", async () => {
    await fs.writeFile(join(root, "old.md"), "old");
    const preflight = await metadata("", "old.md");
    step.sourceRefs = continuation.sourceRefs = preflight;
    const trash = ".proboxai-trash";
    const created = await prepare({ operation: "mkdir", path: trash });
    await fs.mkdir(join(root, trash));
    await created!(await published(trash));
    const moved = await prepare({ operation: "trash", path: "old.md" });
    await fs.rename(join(root, "old.md"), join(root, trash, "old.md"));
    await moved!();
    expect(step.sourceRefs).toEqual(await observe("", "old.md"));
    await expect(validateEvidence(db, e, grants, preflight)).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    expect(continuation.sourceRefs).toEqual(step.sourceRefs);
  });

  it("can create a checked missing path in a large directory without trusting a truncated listing", async () => {
    await Promise.all(
      Array.from({ length: 130 }, (_, i) =>
        fs.writeFile(join(root, i + ".md"), "old"),
      ),
    );
    const path = "new.html";
    await bind("", path);
    await expect(prepare({ operation: "create", path })).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    await bind(path);
    const created = await prepare({ operation: "create", path });
    await fs.writeFile(join(root, path), "new");
    await created!(await published(path));
    expect(step.sourceRefs).toEqual(await metadata(path));
  });

  it.each(["sibling", "published file", "unrelated evidence"])(
    "rejects an outside change to %s during publication",
    async (target) => {
      await fs.mkdir(join(root, "demo"));
      await fs.writeFile(join(root, "input.txt"), "old");
      const before = await bind("demo", "demo/page.html", "input.txt");
      const path = "demo/page.html";
      const refresh = await prepare({ operation: "create", path });
      await fs.writeFile(join(root, path), "expected");
      const identity = await published(path);
      if (target === "published file") {
        await fs.writeFile(join(root, "new.html"), "replaced");
        await fs.rename(join(root, "new.html"), join(root, path));
      } else {
        await fs.writeFile(
          join(root, target === "sibling" ? "demo/extra" : "input.txt"),
          "outside",
        );
      }
      await expect(refresh!(identity)).rejects.toThrow("SOURCE_CHANGED");
      expect(save).not.toHaveBeenCalled();
      expect(step.sourceRefs).toBe(before);
    },
  );
});
