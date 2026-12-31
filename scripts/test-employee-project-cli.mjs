// Exercise a supplied CLI binary without loading a user profile, gateway
// credentials or customer project. The "model" is a loopback event stream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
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
  ACTIVE_PROVIDERS,
  initialCatalog,
} = require("../src/sessions/model-catalog.service.ts");

const bin = process.argv[2];
if (!bin || !isAbsolute(bin) || process.argv.length !== 3)
  throw new Error("Provide an absolute path to the local Codex CLI binary.");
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
  read = false,
  acknowledged = false,
  filtered = true;
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/v1/responses" ||
    req.headers.authorization !== "Bearer " + key ||
    count >= 3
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
                'printf "%s" "$FIXTURE_TOKEN"',
                "printf probe > ./write-probe.txt",
              ].join(" ; "),
              login: false,
            }),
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
    "secret.json",
    ".ssh/config",
    "nested/.git/config",
  ])
    await writeFile(join(cwd, file), denied);
  await writeFile(join(cwd, "allowed.txt"), visible);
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
  const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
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
        projectChange: async (input, active) => {
          assert(active());
          assert.deepEqual(input, args);
          changes++;
          await writeFile(join(cwd, args.path), args.after, { flag: "wx" });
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
    assert.equal(await Promise.race([session.run(), failure]), 0);
    assert.equal(count, 3);
    assert.equal(changes, 1);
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
