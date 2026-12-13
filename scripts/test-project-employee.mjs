import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createServer } from "node:net";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const live = process.argv[2] === "--live" ? process.argv[3] : undefined;
const providers = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepmind: "GEMINI_API_KEY",
};
if (
  process.argv.length > 2 &&
  (!live ||
    !/^(openai|anthropic|deepmind):[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(
      live,
    ))
)
  throw new Error("Usage: pnpm test:employee [--live provider:model]");
const credential = live && providers[live.split(":")[0]];
if (credential && !process.env[credential]?.trim())
  throw new Error(credential + " is missing");
const socket = createServer();
await new Promise((ok, fail) => {
  socket.once("error", fail);
  socket.listen(0, "127.0.0.1", ok);
});
const port = socket.address().port;
await new Promise((ok) => socket.close(ok));
const temp = realpathSync(tmpdir());
const dir = mkdtempSync(join(temp, "probox-employee-test-"));
const data = join(dir, "pg"),
  pw = join(dir, "fixture-password"),
  secret = randomBytes(24).toString("hex");
const env = {
  ...process.env,
  PGPASSWORD: secret,
  DATABASE_URL:
    "postgresql://employee_fixture:" +
    secret +
    "@127.0.0.1:" +
    port +
    "/employee_test",
  NODE_ENV: "test",
  JWT_SECRET: randomBytes(32).toString("hex"),
  SESSION_INPUT_KEY_ID: "test",
  SESSION_INPUT_KEYS: JSON.stringify({
    test: randomBytes(32).toString("base64url"),
  }),
  PROBOXAI_MANAGED_WORKSPACE_ROOT: join(dir, "workspaces"),
  PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(dir, "engineering"),
  PROBOXAI_EMPLOYEE_SESSION_IMAGE: "test/employee@sha256:" + "1".repeat(64),
  PROBOXAI_EMPLOYEE_SESSION_NETWORK: "employee-fixture",
  PROBOXAI_EMPLOYEE_SESSION_GATEWAY: "https://fixture.invalid/v1",
  PROBOXAI_EMPLOYEE_SESSION_MODEL: "fixture-specialist",
  CODEX_PROVIDER_CATALOG: join(dir, "models.json"),
};
// Fixture runs must never inherit live credentials or an operator gateway.
for (const key of Object.keys(env))
  if (
    /^PROBOXAI_EMPLOYEE_(IMAGE_WORKER|MODEL_|PLANNER_|WORKER_MODEL|PROVIDER|WORKSPACE_)/.test(
      key,
    ) ||
    Object.values(providers).includes(key) ||
    key === "EMPLOYEE_LIVE_MODEL"
  )
    delete env[key];
function run(bin, args, stdio = "inherit") {
  const r = spawnSync(bin, args, {
    env,
    stdio,
    windowsHide: true,
    timeout: 300000,
  });
  if (r.error || r.status !== 0)
    throw new Error(bin + " failed (" + (r.error?.code ?? r.status) + ")");
}
let running = false;
try {
  writeFileSync(
    env.CODEX_PROVIDER_CATALOG,
    JSON.stringify({
      schemaVersion: 1,
      models: [
        {
          providerId: "openai",
          id: "fixture-specialist",
          displayName: "Test specialist",
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: ["low"],
          priority: 1,
          isActive: true,
          isAvailable: true,
          sunsetAt: null,
        },
        {
          providerId: "anthropic",
          id: "claude-sonnet-5-5",
          displayName: "Fixture worker",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: ["high"],
          priority: 1,
          isActive: true,
          isAvailable: true,
          sunsetAt: null,
        },
      ],
    }),
  );
  writeFileSync(pw, secret + "\n", { mode: 0o600 });
  run(
    "initdb",
    [
      "-D",
      data,
      "-U",
      "employee_fixture",
      "-A",
      "scram-sha-256",
      "--pwfile=" + pw,
      "-E",
      "UTF8",
      "--locale=C",
    ],
    "ignore",
  );
  run("pg_ctl", [
    "-D",
    data,
    "-l",
    join(dir, "postgres.log"),
    "-o",
    "-h 127.0.0.1 -p " + port,
    "-w",
    "start",
  ]);
  running = true;
  run("createdb", [
    "-h",
    "127.0.0.1",
    "-p",
    String(port),
    "-U",
    "employee_fixture",
    "employee_test",
  ]);
  run(
    process.execPath,
    [require.resolve("prisma/build/index.js"), "migrate", "deploy"],
    ["ignore", "ignore", "inherit"],
  );
  env.EMPLOYEE_TEST_DATABASE_URL = env.DATABASE_URL;
  if (live) {
    env.EMPLOYEE_LIVE_MODEL = live;
    env[credential] = process.env[credential];
  }
  run(process.execPath, [
    require.resolve("jest/bin/jest"),
    "--runInBand",
    "test/project-employee.persistence.spec.ts",
    ...(live ? ["--testNamePattern", "live scheduled delivery"] : []),
    ...(!live && env.EMPLOYEE_BENCHMARK
      ? ["--testNamePattern", "measures standalone worker"]
      : []),
  ]);
} finally {
  if (running) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  if (dirname(realpathSync(dir)) === resolve(temp))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
