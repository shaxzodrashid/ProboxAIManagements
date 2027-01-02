import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectEmployee } from "@prisma/client";
import type { PrismaService } from "../src/prisma/prisma.service";
import { readTurnProjectPath } from "../src/employees/employee-project-sources";
import {
  refsJson,
  searchSources,
  sourceReceipt,
  type SourceRef,
} from "../src/employees/employee-search";
import { memoryVisibility } from "../src/employees/employee-sources";
import { validateEvidence } from "../src/employees/employee-turn-context";
import {
  projectPathReader,
  visibleProjectPath,
} from "../src/employees/employee-project-lookup";

describe("read-only project directory observations", () => {
  const previous = process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;
  let home: string, root: string;
  let read: NonNullable<Awaited<ReturnType<typeof projectPathReader>>>;

  beforeEach(async () => {
    home = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), "employee-files-")),
    );
    root = join(home, "project");
    await fs.mkdir(root);
    process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = home;
    read = (await projectPathReader(root))!;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (previous === undefined)
      delete process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;
    else process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = previous;
    await fs.rm(home, { recursive: true, force: true });
  });

  it("does not read outside the selected directory or create missing paths", async () => {
    const outside = join(home, "outside.md");
    await fs.writeFile(outside, "private");
    await fs.link(outside, join(root, "hardlink.md"));
    await fs.symlink(outside, join(root, "softlink.md"));
    await fs.symlink(home, join(root, "linked"));
    await fs.writeFile(join(root, ".env"), "hidden");
    await fs.mkdir(join(root, "credentials"));
    await fs.writeFile(join(root, "README.md"), "visible");
    for (const path of [
      "../outside.md",
      "..",
      ".",
      outside,
      "x\\y",
      "x/../y",
      "x//y",
      ".env",
      ".git/config",
      "credentials/config",
      "access-token.txt",
      "private.key",
      ".proboxai-trash/x",
      "a\0b",
      "x".repeat(241),
    ]) {
      expect(visibleProjectPath(path)).toBe(false);
      expect(await read(path, 0)).toBeUndefined();
    }
    for (const path of [
      "linked/outside.md",
      "softlink.md",
      "hardlink.md",
      "README.md/child",
    ])
      expect(await read(path, 0)).toBeUndefined();
    expect((await read("", 0))?.result).toEqual({
      kind: "directory",
      entries: [{ name: "README.md", kind: "file" }],
      nextOffset: null,
      limited: false,
    });
    const missing = await read("absent/file.txt", 0);
    expect(missing?.result).toEqual({ kind: "missing" });
    await expect(fs.stat(join(root, "absent"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await fs.mkdir(join(root, "absent"));
    await fs.writeFile(join(root, "absent/file.txt"), "new");
    expect((await read("absent/file.txt"))?.version).not.toBe(missing?.version);
    expect(await projectPathReader(join(root, "linked"))).toBeUndefined();
    expect(await projectPathReader(tmpdir())).toBeUndefined();
  });

  it("bounds listings and verifies named files beyond the listing budget", async () => {
    await Promise.all(
      Array.from({ length: 130 }, (_, i) =>
        fs.writeFile(join(root, i + ".txt"), String(i)),
      ),
    );
    const first = await read("", 0);
    expect(first?.result).toMatchObject({
      kind: "directory",
      nextOffset: 20,
      limited: true,
    });
    expect((await read("", 20))?.result).toMatchObject({ nextOffset: 40 });
    expect((await read("129.txt", 0))?.result).toMatchObject({ text: "129" });
    await fs.writeFile(join(root, "new.txt"), "");
    expect((await read(""))?.version).not.toBe(first?.version);
  });

  it("checks file identity without fetching bytes or following links for a metadata preflight", async () => {
    await fs.writeFile(join(root, "page.html"), "private source");
    await fs.symlink(join(root, "page.html"), join(root, "linked.html"));
    const open = fs.open;
    const readBytes = jest.fn(async () => {
      throw new Error("Unexpected byte read");
    });
    jest.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
      const handle = await open(file, ...args);
      jest.spyOn(handle, "read").mockImplementation(readBytes);
      return handle;
    });
    const preflight = await read("page.html", "metadata");
    expect(preflight?.result).toEqual({
      kind: "file",
      metadataOnly: true,
      size: 14,
    });
    expect(preflight?.version).toBe((await read("page.html"))?.version);
    expect(await read("linked.html", "metadata")).toBeUndefined();
    expect(await read(".env", "metadata")).toBeUndefined();
    expect(readBytes).not.toHaveBeenCalled();
  });

  it("redacts before slicing text, skips binary and oversized data, and invalidates same-size replacements", async () => {
    const file = join(root, "demo.md");
    await fs.writeFile(file, "a".repeat(5999) + "🤖\nBearer fixture-value");
    const first = await read("demo.md", 0);
    expect(first?.result).toMatchObject({
      kind: "file",
      text: "a".repeat(5999),
      nextOffset: 5999,
    });
    const next = await read("demo.md", 5999);
    expect(next?.result).toMatchObject({
      text: "🤖\nBearer [REDACTED]",
      nextOffset: null,
    });
    expect(next?.version).toBe(first?.version);
    expect((await read("demo.md"))?.result).toBeUndefined();
    const replacement = join(root, "new.md");
    await fs.writeFile(
      replacement,
      Buffer.alloc((await fs.stat(file)).size, 65),
    );
    await fs.rename(replacement, file);
    expect((await read("demo.md"))?.version).not.toBe(first?.version);
    for (const bytes of [Buffer.from("a\0b"), Buffer.from([0xff, 0xff])]) {
      await fs.writeFile(file, bytes);
      expect((await read("demo.md", 0))?.result).toMatchObject({
        metadataOnly: "binary",
      });
    }
    await fs.writeFile(file, Buffer.alloc(128 * 1024 + 1));
    expect((await read("demo.md", 0))?.result).toMatchObject({
      metadataOnly: "too_large",
    });
  });

  it("withholds credential assignments before pagination and offline rendering", async () => {
    const file = "config.js";
    for (const assignment of [
      'const config = { clientSecret: "fixture" }',
      "refreshToken: |\n  fixture",
      "const privateKey = `fixture`",
      'window["api_key"] = "fixture"',
      "export DEMO_SERVICE_ACCESS_TOKEN=fixture",
      "PRODUCTION_DB_PASSWORD = fixture",
      "AWS_SECRET_ACCESS_KEY=fixture",
      "authorization: Basic fixture",
      'const cfg = {"token":"fixture"}',
      "password=fixture",
    ]) {
      await fs.writeFile(
        join(root, file),
        "a".repeat(6000) + "\n" + assignment,
      );
      for (const offset of [0, 6000, "check"] as const)
        expect(await read(file, offset)).toBeUndefined();
    }
  });

  it("revalidates the employee, file and private note receipts before sending or displaying evidence", async () => {
    const e = {
      id: "employee",
      ownerId: "owner",
      workspaceId: "workspace",
      projectId: "project",
      capabilities: ["search"],
      revision: 1,
      paused: false,
    } as ProjectEmployee;
    const grants = new Set([
      "employees.manage-own",
      "projects.read",
      "projects.files.read",
    ]);
    const directory = {
      directoryName: "project",
      department: { homePath: home },
    };
    const project = jest.fn(async () => directory);
    const notes: { id: string; sourceRefs: SourceRef[] }[] = [];
    const db = {
      $transaction: (fn: (tx: PrismaService) => unknown) => fn(db),
      $queryRaw: (query: TemplateStringsArray) =>
        query.join("").includes('FROM "EmployeeMemory"')
          ? notes
          : [{ permissions: [...grants] }],
      projectEmployee: { findUnique: () => e },
      project: { findFirst: project },
    } as unknown as PrismaService;
    await fs.mkdir(join(root, "demo"));
    const path = "demo/index.html";
    await fs.writeFile(join(root, path), "<h1>Project text</h1>");
    const lookup = () => readTurnProjectPath(db, e, { path });
    const file = await lookup();
    expect(file.result).toMatchObject({ path, text: "<h1>Project text</h1>" });
    const refs = refsJson(file.refs);
    expect(refs).toHaveLength(1);
    expect(JSON.stringify(refs)).not.toContain("Project text");
    const hits = () => searchSources(db, e, grants, { q: "" }, refs);
    const sources = await hits();
    expect(sources).toMatchObject([
      {
        type: "project_path",
        title: "index.html",
        href: "/projects/project/files",
      },
    ]);
    expect(JSON.stringify(sources)).not.toContain("demo/");
    expect(JSON.stringify(sources)).not.toContain("projectPath");
    expect(
      await searchSources(db, { ...e, id: "other" }, grants, { q: "" }, refs),
    ).toEqual([]);
    expect(
      await searchSources(db, e, grants, { q: "" }, [
        { ...refs[0]!, version: "stale" },
        { ...refs[0]!, projectPath: { employeeId: "other", path } },
      ]),
    ).toEqual([]);
    notes.push({ id: "derived", sourceRefs: refs.map(sourceReceipt) });
    const visible = async () =>
      (await memoryVisibility(db, e, grants)).sql.values.at(-1);
    expect(await visible()).toEqual(["derived"]);
    project.mockImplementationOnce(async () => {
      grants.delete("projects.files.read");
      return directory;
    });
    expect(await lookup()).toEqual({ refs: [], result: { unavailable: true } });
    expect(await hits()).toEqual([]);
    expect(await visible()).toEqual([]);
    grants.add("projects.files.read");
    await expect(
      validateEvidence(db, e, grants, refs),
    ).resolves.toBeUndefined();
    await fs.writeFile(
      join(root, path),
      '<script>const cfg = {"token":"sensitive"}</script>',
    );
    await expect(validateEvidence(db, e, grants, refs)).rejects.toThrow(
      "SOURCE_CHANGED",
    );
    expect(await visible()).toEqual([]);
    expect(await lookup()).toEqual({ refs: [], result: { unavailable: true } });
  });

  it("never follows a parent swapped to an external symlink between stat and open", async () => {
    const dir = join(root, "demo");
    await fs.mkdir(dir);
    await fs.writeFile(join(dir, "file.txt"), "local");
    await fs.writeFile(join(home, "file.txt"), "foreign");
    const open = fs.open;
    let swapped = false;
    jest.spyOn(fs, "open").mockImplementation(async (path, ...args) => {
      if (!swapped && String(path).endsWith("/file.txt")) {
        swapped = true;
        await fs.rename(dir, join(root, "before"));
        await fs.symlink(home, dir);
      }
      return open(path, ...args);
    });
    expect(await read("demo/file.txt", 0)).toBeUndefined();
    expect(swapped).toBe(true);
  });

  it("rejects a lookup if the directory name changes while its descriptor remains open", async () => {
    const dir = join(root, "demo");
    await fs.mkdir(dir);
    await fs.writeFile(join(dir, "file.txt"), "old");
    const opendir = fs.opendir;
    jest.spyOn(fs, "opendir").mockImplementationOnce(async (...args) => {
      const handle = await opendir(...args);
      await fs.rename(dir, join(root, "previous"));
      await fs.mkdir(dir);
      await fs.writeFile(join(dir, "file.txt"), "new");
      return handle;
    });
    expect(await read("demo", 0)).toBeUndefined();
  });
});
