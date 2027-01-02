import {
  projectBuildsEnabled,
  runProjectBuild,
} from "../src/employees/employee-check-runner";

const node = process.env.EMPLOYEE_TEST_BUILD_NODE;
const linux = process.platform === "linux" && node ? describe : describe.skip;
const original = process.env;
const active = () => true;
const input = (text: string, recipe = "node-build", entry = "src/main.js") => ({
  recipe,
  entry,
  files: [{ path: entry, text }],
});

beforeEach(() => {
  process.env = {
    ...original,
    PROBOXAI_EMPLOYEE_BUILD_NODE: node,
    SYNTHETIC_WORKSPACE_CREDENTIAL: "NEVER_FORWARD",
  };
});
afterEach(() => {
  process.env = original;
});

it("requires an explicit Linux runtime and an active turn", async () => {
  process.env.PROBOXAI_EMPLOYEE_BUILD_NODE = "relative/node";
  expect(projectBuildsEnabled()).toBe(false);
  await expect(runProjectBuild(input(""), active)).rejects.toThrow(
    "unavailable",
  );
  await expect(runProjectBuild(input(""), () => false)).rejects.toThrow(
    "unavailable",
  );
});

linux("resource-limited project builds", () => {
  it("runs a build which needs writes without host paths, project mounts, credentials, sockets or persisted artifacts", async () => {
    const source = [
      'const a=require("node:assert/strict"), fs=require("node:fs");',
      'a.equal(process.cwd(),"/work"); a.equal(process.env.SYNTHETIC_WORKSPACE_CREDENTIAL,undefined);',
      'for(const name of ["/home","/etc/passwd","/proc","/run","/sys","/usr/bin/sh","/work/dist"]) a.equal(fs.existsSync(name),false);',
      'a.throws(()=>fs.writeFileSync("/runner/host","deny"));',
      'a.ok(process.execArgv.includes("--no-addons"));',
      'for(const dir of fs.readdirSync("/usr/lib")) {',
      '  const names=fs.readdirSync("/usr/lib/"+dir);',
      '  a.ok(names.includes("libc.so.6"));',
      '  a.equal(names.some(name=>name.startsWith("libseccomp") || name.startsWith("libssl")),false);',
      "}",
      'fs.mkdirSync("dist"); fs.writeFileSync("dist/bundle.js",require("./helper"));',
      'a.equal(fs.readFileSync("dist/bundle.js","utf8"),"artifact");',
      'console.log("PRIVATE_LOG");',
    ].join("\n");
    const request = input(source);
    request.files.push({
      path: "src/helper.js",
      text: 'module.exports="artifact";',
    });
    for (let i = 0; i < 2; i++) {
      const evidence = await runProjectBuild(request, active);
      expect(JSON.parse(evidence)).toEqual({
        recipe: "node-build",
        kind: "isolated_build",
        exitCode: 0,
        passed: true,
        files: 2,
      });
      expect(evidence).not.toContain("PRIVATE_LOG");
    }
  }, 30000);
  it("enforces network isolation, writes in scratch and CPU and process scope on Python", async () => {
    const source = [
      "import errno, os, pathlib, socket",
      'assert "SYNTHETIC_WORKSPACE_CREDENTIAL" not in os.environ',
      "try: socket.socket()",
      "except PermissionError as e: assert e.errno == errno.EPERM",
      'else: raise AssertionError("unexpected socket")',
      'pathlib.Path("build").mkdir()',
      'pathlib.Path("build/result").write_text("ok")',
    ].join("\n");
    const evidence = await runProjectBuild(
      input(source, "python-build", "main.py"),
      active,
    );
    expect(JSON.parse(evidence)).toMatchObject({ passed: true, exitCode: 0 });
  }, 20000);
  it.each([
    [
      "node-test",
      "sample.test.js",
      'require("node:test")("sample",()=>require("node:fs").writeFileSync("created.txt","ok"));',
      true,
    ],
    ["node-test", "sample.test.js", 'throw Error("PRIVATE_LOG");', false],
    [
      "python-test",
      "test_unit.py",
      'import unittest\nclass Sample(unittest.TestCase):\n def test_write(self):\n  import pathlib;pathlib.Path("tmp.txt").write_text("ok")',
      true,
    ],
    [
      "python-test",
      "test_unit.py",
      'import unittest\nclass Sample(unittest.TestCase):\n def test_fail(self):\n  self.fail("PRIVATE_LOG")',
      false,
    ],
  ] as const)(
    "reports only the %s child exit status, passed=%s",
    async (recipe, entry, source, passed) => {
      const evidence = await runProjectBuild(
        input(source, recipe, entry),
        active,
      );
      expect(JSON.parse(evidence).passed).toBe(passed);
      expect(evidence).not.toMatch(/PRIVATE_LOG|created\.txt|tmp\.txt/);
    },
    20000,
  );
  it("bounds concurrent jobs and rejects cancellation and unavailable runtimes without a false result", async () => {
    let live = true;
    const job = runProjectBuild(input("setInterval(()=>{},1000)"), () => live);
    await expect(runProjectBuild(input(""), active)).rejects.toThrow(
      "unavailable",
    );
    setTimeout(() => {
      live = false;
    }, 400);
    await expect(job).rejects.toThrow("unavailable");
    process.env.PROBOXAI_EMPLOYEE_BUILD_NODE = "/nonexistent/build-runtime";
    await expect(runProjectBuild(input(""), active)).rejects.toThrow(
      "unavailable",
    );
  }, 10000);
});
