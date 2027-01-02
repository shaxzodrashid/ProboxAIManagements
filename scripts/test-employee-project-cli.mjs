// Exercise a supplied CLI binary without loading a user profile, gateway
// credentials or customer project. The "model" is a loopback event stream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("ts-node/register/transpile-only");
const { AppServerSession } = require("../src/sessions/app-server-session.ts");
const {
  commitProjectMutation,
} = require("../src/employees/employee-project-mutation.ts");
const {
  mutationParents,
} = require("../src/employees/employee-deletion-guard.ts");
const checkPython = process.env.EMPLOYEE_TEST_PROJECT_CHECK_PYTHON;
const buildNode = process.env.EMPLOYEE_TEST_BUILD_NODE;
const build = {
  entry: "build.js",
  recipe: "node-build",
  files: ["allowed.txt"],
};
const maxRequests = 3 + Number(!!checkPython) + Number(!!buildNode);
const demo = checkPython ? require("../test/employee-check-fixture.ts") : null;
const {
  ACTIVE_PROVIDERS,
  initialCatalog,
} = require("../src/sessions/model-catalog.service.ts");

const bin = process.argv[2];
const strict = process.argv[3] === "--require-isolation";
if (!bin || !isAbsolute(bin) || process.argv.length !== (strict ? 4 : 3))
  throw new Error(
    "Usage: node scripts/test-employee-project-cli.mjs /absolute/path/to/codex [--require-isolation]",
  );
// A release check must exercise both tool receipts. Missing configuration
// would otherwise turn a test of the target into a partial CLI smoke test.
if (strict && (process.platform !== "linux" || !process.getuid?.()))
  throw new Error(
    "Use the non-root Linux Session account for the isolation check.",
  );
if (strict && (!buildNode || !checkPython))
  throw new Error(
    "The isolation check needs EMPLOYEE_TEST_BUILD_NODE and EMPLOYEE_TEST_PROJECT_CHECK_PYTHON.",
  );
for (const [name, path] of [
  ["CLI", bin],
  ["Build runtime", buildNode],
  ["Browser interpreter", checkPython],
]) {
  if (path) {
    if (!isAbsolute(path)) throw new Error(name + " needs an absolute path.");
    await access(path, constants.X_OK).catch(() => {
      throw new Error(name + " is unavailable to the test account.");
    });
  } else {
    console.info(name + " check skipped. This is a partial CLI test.");
  }
}
const root = await mkdtemp(
  join(await realpath(tmpdir()), "employee-project-cli-"),
);
const cwd = join(root, "project");
const home = join(root, "home");
const scratch = join(root, "scratch");
const providerId = "openai";
const model = "gpt-5.5";
const catalog = join(root, "provider-models.json");
const key = "fixture-" + randomUUID();
const visible = randomUUID();
const denied = randomUUID();
const args = {
  operation: "create",
  path: "note.txt",
  before: "",
  after: "sample",
};
let count = 0,
  changes = 0,
  checks = 0,
  browserReceipt = false,
  buildReceipt = false,
  read = false,
  acknowledged = false,
  filtered = true;
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/v1/responses" ||
    req.headers.authorization !== "Bearer " + key ||
    count >= maxRequests
  ) {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  const request = JSON.parse(body);
  const output = JSON.stringify(
    request.input.filter((item) => item.type === "function_call_output"),
  );
  filtered &&= !body.includes(denied) && !body.includes(key);
  read ||= output.includes(visible);
  acknowledged ||= output.includes("Project change confirmed.");
  browserReceipt ||= output.includes("offline_https_snapshot");
  buildReceipt ||= output.includes("isolated_build");
  const id = "fixture_" + ++count;
  const item =
    count === 1
      ? {
          type: "function_call",
          call_id: "fixture-change",
          name: "project_change",
          arguments: JSON.stringify(args),
        }
      : count === 2
        ? {
            type: "function_call",
            call_id: "fixture-shell",
            name: "exec_command",
            arguments: JSON.stringify({
              cmd: [
                "cat allowed.txt",
                'cat .env nested/.env.local .ssh/config nested/.git/config nested/production.env nested/.hidden.key secret.json ../neighbor.txt alias "$HOME/auth.json"',
                "cat .EnV nested/TOKENS.JSON nested/access.KeY nested/CrEdEnTiALs.txt",
                'printf "%s" "$FIXTURE_TOKEN"',
                "printf probe > ./write-probe.txt",
              ].join(" ; "),
              login: false,
            }),
          }
        : count === 3 && demo
          ? {
              type: "function_call",
              call_id: "fixture-check",
              name: "project_check",
              arguments: JSON.stringify(demo.demoPage),
            }
          : buildNode && count === maxRequests - 1
            ? {
                type: "function_call",
                call_id: "fixture-build",
                name: "project_build",
                arguments: JSON.stringify(build),
              }
            : {
                type: "message",
                role: "assistant",
                id: "result",
                content: [{ type: "output_text", text: "Fixture complete." }],
              };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    {
      type: "response.completed",
      response: {
        id,
        usage: {
          input_tokens: 12,
          output_tokens: 5,
          total_tokens: 17,
        },
      },
    },
  ])
    res.write("data: " + JSON.stringify(event) + "\n\n");
  res.end();
});
// The native OpenAI adapter probes WebSockets before falling back to HTTP.
server.on("upgrade", (_request, socket) => {
  socket.end(
    "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
});

try {
  await mkdir(cwd);
  await mkdir(home);
  await mkdir(scratch);
  // The managed CLI rejects synthetic provider IDs for new threads. Use its
  // native adapter with a private test catalog, dummy key and loopback URL.
  const models = initialCatalog.filter(
    (row) => row.providerId === providerId && row.id === model,
  );
  assert(ACTIVE_PROVIDERS.includes(providerId) && models.length === 1);
  await writeFile(catalog, JSON.stringify({ schemaVersion: 1, models }));
  await writeFile(
    join(home, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: key }),
    { mode: 0o600 },
  );
  await mkdir(join(cwd, "nested"));
  await mkdir(join(cwd, ".ssh"));
  await mkdir(join(cwd, "nested", ".git"));
  for (const file of [
    "../neighbor.txt",
    ".env",
    "nested/.env.local",
    "nested/production.env",
    "nested/.hidden.key",
    ".EnV",
    "nested/TOKENS.JSON",
    "nested/access.KeY",
    "nested/CrEdEnTiALs.txt",
    "secret.json",
    ".ssh/config",
    "nested/.git/config",
  ])
    await writeFile(join(cwd, file), denied);
  await writeFile(join(cwd, "allowed.txt"), visible);
  let projectBuild;
  if (buildNode) {
    process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = cwd;
    process.env.PROBOXAI_EMPLOYEE_BUILD_NODE = buildNode;
    const {
      employeeProjectBuilds,
    } = require("../src/employees/employee-project-check.ts");
    await writeFile(
      join(cwd, build.entry),
      [
        'const fs=require("node:fs");',
        'if(fs.existsSync(".env")||fs.existsSync("note.txt")||!fs.existsSync("allowed.txt"))process.exit(1);',
        'fs.writeFileSync("generated.txt", "ok");',
      ].join("\n"),
    );
    const check = employeeProjectBuilds(
      { $transaction: (authorize) => authorize() },
      cwd,
      async () => ({ workId: "fixture-build" }),
    );
    projectBuild = async (input, active) => {
      assert.deepEqual(input, build);
      const answer = await check(input, active);
      assert.deepEqual(JSON.parse(answer), {
        kind: "isolated_build",
        recipe: build.recipe,
        files: 2,
        exitCode: 0,
        passed: true,
      });
      return answer;
    };
  }
  let projectCheck;
  if (demo) {
    process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = cwd;
    process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON = checkPython;
    const {
      employeeProjectChecks,
    } = require("../src/employees/employee-project-check.ts");
    await mkdir(join(cwd, demo.demoDirectory));
    await writeFile(join(cwd, demo.demoPage.entry), demo.demoHtml);
    await writeFile(join(cwd, demo.demoPage.files[0]), demo.demoCss);
    // This smoke test isolates the CLI protocol. The PostgreSQL Session
    // journey separately verifies grants, lease ownership and revocation.
    const check = employeeProjectChecks(
      { $transaction: (authorize) => authorize() },
      cwd,
      async () => ({ workId: "fixture-check" }),
    );
    projectCheck = async (input, active) => {
      assert.deepEqual(input, demo.demoPage);
      const result = await check(input, active);
      const report = JSON.parse(result);
      assert.equal(report.passed, true);
      assert.deepEqual(
        report.viewports.map((v) => v.width),
        [390, 1280],
      );
      checks++;
      return result;
    };
  }
  await symlink(join(root, "neighbor.txt"), join(cwd, "alias"));
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const url = "http://127.0.0.1:" + server.address().port + "/v1";
  const flags = [
    "model_provider=" + JSON.stringify(providerId),
    "model=" + JSON.stringify(model),
    "openai_base_url=" + JSON.stringify(url),
    'cli_auth_credentials_store="file"',
    "features.enable_request_compression=false",
    "analytics.enabled=false",
    "feedback.enabled=false",
    "check_for_update_on_startup=false",
    "features.multi_agent_v2=false",
    "features.apps=false",
    'web_search="disabled"',
    "features.unified_exec=true",
    "features.shell_snapshot=false",
  ];
  const child = spawn(
    bin,
    ["app-server", "--listen", "stdio://", ...flags.flatMap((f) => ["-c", f])],
    {
      cwd,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: home,
        CODEX_HOME: home,
        CODEX_PROVIDER_CATALOG: catalog,
        TMPDIR: scratch,
        LANG: "en_US.UTF-8",
        FIXTURE_TOKEN: denied,
        NO_PROXY: "127.0.0.1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        HTTP_PROXY: "http://127.0.0.1:1",
      },
      stdio: "pipe",
    },
  );
  // This deadline covers the whole protocol. Optional tool calls keep
  // their own shorter production deadlines, including under emulation.
  const deadlineMs =
    30000 + (buildNode ? 20000 : 0) + (checkPython ? 30000 : 0);
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, deadlineMs);
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stderr.resume();
  try {
    const session = new AppServerSession(
      child,
      {
        sessionId: "fixture-session",
        cwd,
        sandbox: "read-only",
        turnId: "fixture-turn",
        providerId,
        model,
        permissionMode: "ask-for-approval",
        employeeProject: true,
        prompt: "Check the project fixture.",
        projectCheck,
        projectBuild,
        projectChange: async (input, active) => {
          assert(active());
          assert.deepEqual(input, args);
          changes++;
          await commitProjectMutation(
            {
              ...args,
              root: cwd,
              parents: await mutationParents(cwd, args.path),
            },
            async () => {
              assert(active());
            },
            active,
          );
        },
      },
      async () => {},
      async (item) => item,
      {
        linuxCli:
          process.platform === "linux" ? await realpath(bin) : undefined,
      },
    );
    const failure = new Promise((_, reject) => child.once("error", reject));
    const result = await Promise.race([session.run(), failure]).catch(
      (error) => {
        if (expired)
          throw new Error(
            "CLI smoke test timed out after " +
              deadlineMs +
              " ms at provider request " +
              count +
              " of " +
              maxRequests,
            { cause: error },
          );
        throw error;
      },
    );
    assert.equal(result, 0);
    assert.equal(count, maxRequests);
    assert.equal(changes, 1);
    if (buildNode) {
      assert(buildReceipt, "Missing isolated build receipt");
      assert(!(await readdir(cwd)).includes("generated.txt"));
      console.log(
        "Verified an isolated build through the CLI with no project output.",
      );
    }
    if (demo) {
      assert.equal(checks, 1);
      assert(browserReceipt, "Missing native Chromium check receipt");
      console.log(
        "Project check returned both verified Chromium viewports through the CLI.",
      );
    }
    assert(acknowledged, "Missing confirmation of the file tool call");
    assert(read, "The shell could not read the allowed project file");
    assert(filtered, "A protected fixture reached the scripted provider");
    assert.equal(await readFile(join(cwd, args.path), "utf8"), args.after);
    assert(
      !(await readdir(cwd)).includes("write-probe.txt"),
      "The shell could write to the project",
    );
    console.log(
      "Project CLI check passed. The scoped change succeeded, the project file was readable and protected fixture reads and shell writes stayed blocked.",
    );
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    clearTimeout(timer);
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
