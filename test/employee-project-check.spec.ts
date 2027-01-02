import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaService } from "../src/prisma/prisma.service";
import * as runner from "../src/employees/employee-check-runner";
import {
  employeeProjectChecks,
  employeeProjectBuilds,
  type ProjectCheck,
} from "../src/employees/employee-project-check";

describe("delegated static project checks", () => {
  const input = {
    entry: "demo/index.html",
    files: ["demo/style.css", "demo/action.js"],
    button: "Show",
    message: "Shown",
  };
  const contents = [
    "<button>Show</button>",
    "body { color: #111 }",
    "document.title='demo'",
  ];
  const evidence = JSON.stringify({ kind: "static_web", passed: true });
  let home: string, root: string;
  let render: jest.SpiedFunction<typeof runner.runProjectCheck>;
  let check: ProjectCheck;
  let active: boolean;
  let allowed: boolean;
  let inTransaction: boolean;
  const alive = () => active;
  const authorize = jest.fn(async () => {
    if (!allowed) throw new Error("revoked");
    return { workId: "work" };
  });
  const db = {
    async $transaction(fn: typeof authorize) {
      inTransaction = true;
      try {
        return await fn();
      } finally {
        inTransaction = false;
      }
    },
  } as unknown as PrismaService;

  beforeEach(async () => {
    active = allowed = true;
    authorize.mockClear();
    home = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), "employee-check-")),
    );
    root = join(home, "project");
    jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: home,
      PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON: "/fixture/python",
    });
    await fs.mkdir(join(root, "demo"), { recursive: true });
    for (const [i, path] of [input.entry, ...input.files].entries())
      await fs.writeFile(join(root, path), contents[i]!);
    render = jest.spyOn(runner, "runProjectCheck").mockResolvedValue(evidence);
    check = employeeProjectChecks(db, root, authorize);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("checks exactly the submitted HTML, CSS and JS in memory without a database lock or host paths", async () => {
    await fs.writeFile(join(root, "demo/ignored.js"), "private");
    render.mockImplementationOnce(async (snapshot, current) => {
      expect(inTransaction).toBe(false);
      expect(current()).toBe(true);
      expect(snapshot).toEqual({
        ...input,
        files: [input.entry, ...input.files].map((path, i) => ({
          path,
          text: contents[i],
        })),
      });
      expect(JSON.stringify(snapshot)).not.toContain(home);
      return evidence;
    });
    await expect(check(input, alive)).resolves.toBe(evidence);
    expect(authorize).toHaveBeenCalledTimes(3);
    const negative = JSON.stringify({ kind: "static_web", passed: false });
    render.mockResolvedValueOnce(negative);
    await expect(
      check({ ...input, button: "", message: "" }, alive),
    ).resolves.toBe(negative);
    expect(await fs.readFile(join(root, input.entry), "utf8")).toBe(
      contents[0],
    );
  });

  it("rejects malformed requests, hidden paths, credentials, links and arbitrary commands", async () => {
    const outside = join(home, "foreign.js");
    await fs.writeFile(outside, "private");
    await fs.symlink(outside, join(root, "linked.js"));
    await fs.link(outside, join(root, "hard.js"));
    for (const invalid of [
      null,
      { ...input, command: "npm run build" },
      { ...input, button: "" },
      { ...input, message: "" },
      { ...input, message: "line\nbreak" },
      { ...input, entry: "/demo/index.html" },
      { ...input, entry: "demo/index.js" },
      { ...input, entry: "demo/../demo/index.html" },
      { ...input, files: Array.from({ length: 12 }, (_, i) => i + ".js") },
      { ...input, files: ["demo/action.js", "demo/action.js"] },
      ...[
        ".env.js",
        "credentials.js",
        "secret.js",
        "linked.js",
        "hard.js",
        "missing.js",
        "../foreign.js",
        "demo/index.html",
        "demo/data.json",
      ].map((file) => ({ ...input, files: [file] })),
    ])
      await expect(check(invalid, alive)).rejects.toThrow();
    for (const bytes of [
      "const password='sensitive';",
      'const cfg = {"apiKey": "sensitive"}',
      Buffer.from([0xff]),
      Buffer.from("x\0y"),
      Buffer.alloc(128 * 1024 + 1, 65),
    ]) {
      await fs.writeFile(join(root, input.files[1]!), bytes);
      await expect(check(input, alive)).rejects.toThrow();
    }
    expect(render).not.toHaveBeenCalled();
  });

  it("bounds combined file size including the entry", async () => {
    const files = Array.from({ length: 4 }, (_, i) => i + ".js");
    for (const name of files)
      await fs.writeFile(join(root, name), Buffer.alloc(128 * 1024, 97));
    await expect(check({ ...input, files }, alive)).rejects.toThrow();
    expect(render).not.toHaveBeenCalled();
  });
  it("allows only fixed build recipes with explicitly selected non-sensitive source files", async () => {
    jest.spyOn(runner, "projectBuildsEnabled").mockReturnValue(true);
    const build = employeeProjectBuilds(db, root, authorize);
    const job = jest
      .spyOn(runner, "runProjectBuild")
      .mockResolvedValue("verified");
    const request = {
      entry: "demo/action.js",
      recipe: "node-test",
      files: ["demo/style.css"],
    };
    await expect(build(request, alive)).resolves.toBe("verified");
    expect(job).toHaveBeenCalledWith(
      {
        ...request,
        files: [
          { path: request.entry, text: contents[2] },
          { path: request.files[0], text: contents[1] },
        ],
      },
      alive,
    );
    await fs.symlink(join(root, request.entry), join(root, "alias.js"));
    await fs.writeFile(join(root, "config.js"), "const password='excluded';");
    for (const bad of [
      { recipe: "npm install" },
      { entry: "../main.js" },
      { command: "node" },
      { recipe: "python-build" },
      { files: ["demo/action.js"] },
      { files: [".env.js"] },
      { files: ["config.js"] },
      { files: ["alias.js"] },
    ])
      await expect(build({ ...request, ...bad }, alive)).rejects.toThrow();
    expect(job).toHaveBeenCalledTimes(1);
  });
  it.each(["modified", "revoked", "cancelled"])(
    "discards a build if its inputs or authority changed in flight (%s)",
    async (change) => {
      jest.spyOn(runner, "projectBuildsEnabled").mockReturnValue(true);
      const build = employeeProjectBuilds(db, root, authorize);
      const job = jest
        .spyOn(runner, "runProjectBuild")
        .mockImplementation(async () => {
          expect(inTransaction).toBe(false);
          if (change === "modified")
            await fs.writeFile(join(root, "demo/action.js"), "changed");
          if (change === "revoked") allowed = false;
          if (change === "cancelled") active = false;
          return "stale";
        });
      await expect(
        build(
          { entry: "demo/action.js", recipe: "node-build", files: [] },
          alive,
        ),
      ).rejects.toThrow();
      expect(job).toHaveBeenCalledTimes(1);
    },
  );

  it("does not invoke a disabled renderer, inactive turn or revoked assignment", async () => {
    active = false;
    await expect(check(input, alive)).rejects.toThrow();
    active = true;
    allowed = false;
    await expect(check(input, alive)).rejects.toThrow();
    allowed = true;
    delete process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON;
    await expect(check(input, alive)).rejects.toThrow();
    expect(render).not.toHaveBeenCalled();
  });

  it.each(["revoked", "interrupted", "changed", "missing"])(
    "discards the renderer result when the assignment or an input is %s",
    async (reason) => {
      render.mockImplementationOnce(async () => {
        if (reason === "revoked") allowed = false;
        if (reason === "interrupted") active = false;
        if (reason === "changed")
          await fs.writeFile(join(root, input.files[0]!), "changed");
        if (reason === "missing") await fs.unlink(join(root, input.entry));
        return evidence;
      });
      await expect(check(input, alive)).rejects.toThrow();
      expect(render).toHaveBeenCalledTimes(1);
    },
  );
});
