// Run one unchanged acceptance client against two independently installed
// source trees. Only the disposable cluster from test-project-employee owns data.
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const predecessor = "f3a7d1a19fae838ef6705bb82217e177d52e9073";
function checkBaseline(path) {
  const rev = execFileSync("git", ["rev-parse", "v0.4.19^{commit}"], {
    encoding: "utf8",
  }).trim();
  assert.equal(rev, predecessor);
  const rows = execFileSync(
    "git",
    [
      "ls-tree",
      "--full-tree",
      "-z",
      "-r",
      rev,
      "--",
      "src",
      "prisma",
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
    ],
    { encoding: "utf8", maxBuffer: 8000000 },
  )
    .split("\0")
    .filter(Boolean);
  assert.ok(rows.length > 0, "Missing source manifest for v0.4.19");
  for (const row of rows) {
    const [metadata, file] = row.split("\t");
    const data = readFileSync(join(path, file));
    const digest = createHash("sha1")
      .update("blob " + data.length + "\0")
      .update(data)
      .digest("hex");
    assert.equal(
      digest,
      metadata.split(" ")[2],
      "The baseline differs from v0.4.19 at " + file,
    );
  }
  return rows.length;
}
export function compareReleases(before, env, temp) {
  const checkedFiles = checkBaseline(before);
  const after = fileURLToPath(new URL("../", import.meta.url));
  const probe = join(after, "scripts", "employee-acceptance.mjs");
  const endpoint = new URL(env.DATABASE_URL);
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.equal(endpoint.pathname, "/employee_test");
  assert.equal(endpoint.username, "employee_fixture");
  for (const name of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "PROBOXAI_EMPLOYEE_MODEL_KEY",
  ])
    assert.ok(!env[name]);
  function run(cwd, bin, args, quiet = false) {
    const result = spawnSync(bin, args, {
      env,
      cwd,
      windowsHide: true,
      timeout: 150000,
      stdio: ["ignore", quiet ? "ignore" : "inherit", "inherit"],
    });
    if (result.status !== 0 || result.error)
      throw Error(
        "Comparison subprocess failed (" +
          (result.error?.code ?? result.status) +
          ")",
      );
  }
  function migrate(cwd) {
    const local = createRequire(join(cwd, "package.json"));
    const module = local.resolve("prisma/build/index.js");
    run(cwd, process.execPath, [module, "migrate", "deploy"], true);
  }
  function measure(cwd, mode) {
    const file = join(temp, mode + ".json");
    run(cwd, process.execPath, [probe, mode, file]);
    return JSON.parse(readFileSync(file, "utf8"));
  }
  migrate(before);
  const baseline = measure(before, "baseline");
  migrate(after);
  const migrated = measure(after, "upgraded");
  assert.deepEqual(
    migrated.persisted,
    baseline.persisted,
    "Upgrade changed existing results or review policy",
  );
  run(after, "createdb", [
    "-h",
    "127.0.0.1",
    "-p",
    endpoint.port,
    "-U",
    endpoint.username,
    "employee_candidate",
  ]);
  endpoint.pathname = "/employee_candidate";
  env.DATABASE_URL = endpoint.href;
  migrate(after);
  const candidate = measure(after, "candidate");
  const newOperations = candidate.endpoints.filter(
    (op) => !baseline.endpoints.includes(op),
  );
  const lostOperations = baseline.endpoints.filter(
    (op) => !candidate.endpoints.includes(op),
  );
  assert.equal(baseline.version, "0.4.19");
  assert.equal(
    candidate.version,
    JSON.parse(readFileSync(join(after, "package.json"), "utf8")).version,
  );
  assert.deepEqual(lostOperations, []);
  assert.equal(newOperations.length, 4);
  const checks = {
    sameInputs: baseline.requestsHash === candidate.requestsHash,
    acknowledgedBeforePlanning:
      !baseline.beforePlanning.acknowledgements &&
      candidate.beforePlanning.acknowledgements === 1 &&
      candidate.beforePlanning.draftCount === 0,
    statusWhileWorkerOccupied:
      baseline.statusDuringWork.stillWorking &&
      !baseline.statusDuringWork.answered &&
      candidate.statusDuringWork.answered &&
      candidate.statusDuringWork.answer.includes("Planning") &&
      candidate.statusDuringWork.stillWorking,
    revisionWithoutDuplicate:
      !baseline.edit.updated &&
      candidate.edit.updated &&
      candidate.edit.sameArticle &&
      candidate.edit.count === 1,
    continuesAfterAnswer: !baseline.answer.saved && candidate.answer.saved,
    independentReview:
      baseline.review.settingsHttp === 400 &&
      baseline.review.manual.join(",") === "review,review,review" &&
      baseline.review.afterUnattended.join(",") === "done,done,done" &&
      candidate.review.settingsHttp === 200 &&
      candidate.review.verdicts.join(",") === "allow,ask,deny" &&
      candidate.review.reviewed.join(",") === "done,review,denied" &&
      candidate.review.tasksCreated === 1,
    privateMemory:
      baseline.memory.saveHttp === 404 &&
      candidate.memory.saveHttp === 200 &&
      candidate.memory.recalled &&
      candidate.memory.forgotten,
    preservedHistory:
      baseline.persisted.checksum === migrated.persisted.checksum &&
      migrated.legacyRowsInChat === 0 &&
      migrated.newReviews === 0 &&
      migrated.autoReview === false,
    noDuplicateOnRetry: baseline.duplicate && candidate.duplicate,
  };
  const report = {
    baselineCommit: predecessor,
    checkedFiles,
    measuredAt: new Date().toISOString(),
    method:
      "Identical HTTP inputs, one execution slot, isolated PostgreSQL, authenticated fixture sponsor and local scripted model. No external provider calls.",
    checks,
    newOperations,
    lostOperations,
    baseline,
    migrated,
    candidate,
  };
  const folder = resolve(after, "artifacts");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "employee-comparison.json");
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
  console.log("Release comparison", JSON.stringify(checks), "\nReport", path);
  assert.deepEqual(
    Object.entries(checks).filter(([, pass]) => !pass),
    [],
  );
}
