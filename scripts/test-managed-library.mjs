// Own a fresh loopback PostgreSQL cluster and MinIO instance for the entire test.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
const require = createRequire(import.meta.url);
async function port() {
  const s = createServer();
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  const n = s.address().port;
  await new Promise((ok) => s.close(ok));
  return n;
}
const base = await mkdtemp(join(tmpdir(), "probox-library-test-")),
  pg = join(base, "pg"),
  pass = randomBytes(24).toString("hex"),
  pw = join(base, "fixture.pass");
const [dbPort, storePort, consolePort] = await Promise.all([
  port(),
  port(),
  port(),
]);
const env = {
  ...process.env,
  DATABASE_URL:
    "postgresql://library_test:" + pass + "@127.0.0.1:" + dbPort + "/postgres",
  MINIO_ENDPOINT: "http://127.0.0.1:" + storePort,
  MINIO_ROOT_USER: "libraryfixture",
  MINIO_ROOT_PASSWORD: pass,
  MINIO_ACCESS_KEY: "libraryfixture",
  MINIO_SECRET_KEY: pass,
  MINIO_AUTO_CREATE_BUCKET: "true",
  MINIO_LIBRARY_BUCKET: "library-fixture",
  PROBOXAI_MANAGED_WORKSPACE_ROOT: join(base, "managed"),
  PROBOXAI_ALLOWED_WORKSPACE_ROOT: join(base, "engineering"),
  PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(base, "engineering"),
  LIBRARY_FIXTURE: "isolated",
  LIBRARY_FIXTURE_PG: pg,
};
function run(bin, args) {
  const r = spawnSync(bin, args, {
    env,
    encoding: "utf8",
    windowsHide: true,
    stdio: bin === "pg_ctl" ? "ignore" : ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(
      (r.error?.message ?? "") +
        " " +
        (r.stderr + r.stdout).replaceAll(pass, "[fixture]").slice(-8000),
    );
  return r.stdout;
}
let objectStore,
  started = false;
try {
  await writeFile(pw, pass, { mode: 0o600 });
  await mkdir(env.PROBOXAI_ALLOWED_WORKSPACE_ROOT);
  run("initdb", [
    "-D",
    pg,
    "-U",
    "library_test",
    "--auth=scram-sha-256",
    "--no-locale",
    "-E",
    "UTF8",
    "--pwfile=" + pw,
  ]);
  run("pg_ctl", [
    "-D",
    pg,
    "-l",
    join(base, "pg.log"),
    "-o",
    "-h 127.0.0.1 -p " + dbPort,
    "-w",
    "start",
  ]);
  started = true;
  console.log("Disposable PostgreSQL is ready");
  objectStore = spawn(
    "minio",
    [
      "server",
      join(base, "objects"),
      "--address",
      "127.0.0.1:" + storePort,
      "--console-address",
      "127.0.0.1:" + consolePort,
    ],
    { env, stdio: "ignore", windowsHide: true },
  );
  objectStore.on("error", () => {});
  let ready = false;
  for (let i = 0; i < 100; i++) {
    ready = await fetch(env.MINIO_ENDPOINT + "/minio/health/live")
      .then((r) => r.ok)
      .catch(() => false);
    if (ready) break;
    await wait(100);
  }
  if (!ready) throw new Error("Local MinIO fixture unavailable");
  console.log("Disposable MinIO is ready");
  run(process.execPath, [
    require.resolve("prisma/build/index.js"),
    "migrate",
    "deploy",
  ]);
  const args = [
    "-r",
    "ts-node/register/transpile-only",
    "test/library-integration.fixture.ts",
    ...process.argv.slice(2),
  ];
  const child = spawn(process.execPath, args, {
    env,
    stdio: "inherit",
    windowsHide: true,
  });
  const code = await new Promise((ok) => child.once("exit", ok));
  if (code !== 0) process.exitCode = 1;
} finally {
  if (objectStore && objectStore.exitCode === null && objectStore.pid) {
    const closed = new Promise((ok) => objectStore.once("close", ok));
    objectStore.kill();
    await closed;
  }
  if (started) run("pg_ctl", ["-D", pg, "-m", "fast", "-w", "stop"]);
  if (
    dirname(resolve(base)) === resolve(tmpdir()) &&
    basename(base).startsWith("probox-library-test-")
  )
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
}
