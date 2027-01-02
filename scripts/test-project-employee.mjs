import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { parseEnv } from "node:util";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { compareReleases } from "./compare-employee-releases.mjs";
const require = createRequire(import.meta.url);
const comparison =
  process.argv[2] === "--compare" && process.argv.length === 4
    ? process.argv[3]
    : undefined;
const upgrade = process.argv[2] === "--upgrade" && process.argv.length === 3;
const soak = process.argv[2] === "--soak" && process.argv.length === 3;
const offlineReliability =
  process.argv[2] === "--reliability" && process.argv.length === 3;
const conversation = process.argv[2] === "--live-conversation";
const followups = process.argv[2] === "--live-followups";
const primary = process.argv[2] === "--live-primary";
const reliability = process.argv[2] === "--live-reliability";
const modelLed =
  primary ||
  reliability ||
  ["--live-model-led", "--live-pro"].includes(process.argv[2]);
const live =
  process.argv.length === 4 &&
  (process.argv[2] === "--live" || conversation || followups || modelLed)
    ? process.argv[3]
    : undefined;
const providers = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepmind: "GEMINI_API_KEY",
};
if (
  process.argv.length > 2 &&
  !comparison &&
  !upgrade &&
  !soak &&
  !offlineReliability &&
  (!live ||
    (modelLed && !live.startsWith("openai:gpt-")) ||
    !/^(openai|anthropic|deepmind):[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(
      live,
    ))
)
  throw new Error(
    "Usage: pnpm test:employee [--upgrade | --reliability | --soak | --live|--live-conversation|--live-followups provider:model | --live-primary|--live-reliability|--live-model-led openai:gpt-... | --compare path-to-v0.4.19]",
  );
const credential = live && providers[live.split(":")[0]];
let apiKey = credential && process.env[credential]?.trim();
// Only an explicit, named live OpenAI test may use the local OpenAI key.
// Never import other .env settings into the disposable fixture.
if (credential === "OPENAI_API_KEY" && !apiKey) {
  try {
    apiKey = parseEnv(
      readFileSync(new URL("../.env", import.meta.url), "utf8"),
    ).OPENAI_API_KEY?.trim();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}
if (credential && !apiKey) throw new Error(credential + " is missing");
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
    /^PROBOXAI_(SEARCH_|E5_|EMPLOYEE_(BROWSER_|PROJECT_CHECK_|BUILD_NODE|PDF_|LANE|OPENAI_DECISIONS|DECISIONS_|PRO_))/.test(
      key,
    ) ||
    Object.values(providers).includes(key) ||
    key === "EMPLOYEE_LIVE_MODEL" ||
    key === "EMPLOYEE_LIVE_MODEL_LED" ||
    key === "EMPLOYEE_LIVE_PRO"
  )
    delete env[key];
// An absent variable can be repopulated from .env by Prisma or a child
// process. Explicit empty values keep every non-live fixture isolated.
for (const key of Object.values(providers)) env[key] = "";
delete env.EMPLOYEE_TEST_SOAK;
if (soak) env.EMPLOYEE_TEST_SOAK = "1";
function run(bin, args, stdio = "inherit") {
  const r = spawnSync(bin, args, {
    env,
    stdio,
    windowsHide: true,
    timeout:
      env.EMPLOYEE_SEARCH_SCALE === "1"
        ? 1000000
        : primary || reliability || soak
          ? 660000
          : 300000,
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
        ...(reliability
          ? [
              {
                providerId: "openai",
                id: live.slice("openai:".length),
                displayName: live.slice("openai:".length),
                defaultReasoningEffort: "low",
                supportedReasoningEfforts: ["low"],
                priority: 2,
                isActive: true,
                isAvailable: true,
                sunsetAt: null,
              },
            ]
          : []),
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
    ["ignore", "ignore", "inherit"],
  );
  run("pg_ctl", [
    "-D",
    data,
    "-l",
    join(dir, "postgres.log"),
    "-o",
    "-h 127.0.0.1 -k '' -p " + port,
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
  if (upgrade) {
    const { rehearseEmployeeUpgrade } =
      await import("./test-employee-upgrade.mjs");
    await rehearseEmployeeUpgrade(env, dir, run);
  } else if (comparison) {
    compareReleases(realpathSync(comparison), env, dir);
  } else {
    run(
      process.execPath,
      [require.resolve("prisma/build/index.js"), "migrate", "deploy"],
      ["ignore", "ignore", "inherit"],
    );
    if (offlineReliability) {
      run(process.execPath, [
        require.resolve("jest/bin/jest"),
        "--runInBand",
        "--runTestsByPath",
        ...[
          "build-runner",
          "channel-commit",
          "channel-contract",
          "check-runner",
          "conversation-queue",
          "deliveries",
          "inbox-cache",
          "issue-status",
          "live-target",
          "model",
          "project-check",
          "project-receipts",
          "session-options",
          "turn-input",
          "turn-policy",
          "turn-reaction",
        ].map((suite) => "test/employee-" + suite + ".spec.ts"),
      ]);
    }
    env.EMPLOYEE_TEST_DATABASE_URL = env.DATABASE_URL;
    if (live) {
      env[modelLed ? "EMPLOYEE_LIVE_MODEL_LED" : "EMPLOYEE_LIVE_MODEL"] = live;
      env[credential] = apiKey;
    }
    run(process.execPath, [
      require.resolve("jest/bin/jest"),
      "--runInBand",
      "test/project-employee.persistence.spec.ts",
      ...(live
        ? [
            "--testNamePattern",
            modelLed
              ? primary
                ? "live primary delegation"
                : reliability
                  ? "live reliability behavior"
                  : "live model-led acknowledgements"
              : followups
                ? "live synthetic employee follow-ups"
                : conversation
                  ? "live synthetic conversation"
                  : "live scheduled delivery",
          ]
        : []),
      ...(soak ? ["--testNamePattern", "sustained overload"] : []),
      ...(!live &&
      !soak &&
      !offlineReliability &&
      env.EMPLOYEE_BROWSER_ONLY === "1" &&
      env.EMPLOYEE_BROWSER_CHECKOUT
        ? ["--testNamePattern", "serves the settings and inbox journey"]
        : []),
      ...(!live &&
      !soak &&
      !offlineReliability &&
      env.EMPLOYEE_SEARCH_TEST_ONLY === "1"
        ? ["--testNamePattern", "groups dense chunks|uses real offline E5"]
        : []),
      ...(!live && !soak && !offlineReliability && env.EMPLOYEE_BENCHMARK
        ? [
            "--testNamePattern",
            "measures standalone worker|conversation stage latency",
          ]
        : []),
      ...(!live &&
      !soak &&
      (offlineReliability || env.EMPLOYEE_RELIABILITY === "1")
        ? [
            "--testNamePattern",
            [
              "conversation stage latency",
              "earlier message pages",
              "feedback changes",
              "worker restart",
              "sustained overload",
              "Telegram",
              "multiple deliverables",
              "resends the original private",
              "paraphrased",
              "no-response FYI",
              "primary model turns.*(acknowledgement|outcome|undelivered)",
              "permission change",
              "diagnos",
              "concurrent project",
              "exact deletion decision",
              "replays offline demo",
              "every recognized failure",
              "recovery update",
              "malformed explanation",
              "missing-resource explanation",
              "one-use sockets",
              "safely revise it in place",
              "without captions",
              "automatic task review for an accepted quoted owner",
              "provider call if a memory was revoked",
              "steers the exact live turn",
              "replays 36 frozen primary turns",
              "owner conversation stress journey",
              ...(env.EMPLOYEE_BROWSER_CHECKOUT
                ? ["serves the settings and inbox journey"]
                : []),
            ].join("|"),
          ]
        : []),
    ]);
  }
} finally {
  if (credential) delete env[credential];
  if (running) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  if (dirname(realpathSync(dir)) === resolve(temp))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
