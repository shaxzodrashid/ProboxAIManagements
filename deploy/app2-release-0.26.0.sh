#!/usr/bin/env bash
# Run as root on app2. Preserve the selected Session CLI and existing worker configuration.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.26.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.26.0
home=$(getent passwd proboxai | cut -d: -f6)
node=/usr/local/bin/node
api() { runuser -u proboxai -- env HOME="$home" PATH="$PATH" GIT_TERMINAL_PROMPT=0 "$@"; }
ref() { api git -C "$repo" "$@"; }
runtime() {
  api env -i HOME="$home" PATH="$PATH" "$node" --env-file=/etc/proboxai/proboxai.env \
    --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env \
    --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env "$@"
}
cd /
trap 'echo "APP2 FAILED at line $LINENO after ${SECONDS}s" >&2' ERR
mountpoint -q /srv/proboxai || fail "Missing service volume"
exec 9>/run/lock/proboxai-codex-overnight.lock
flock -n 9 || fail "Another CLI rollout is running"
exec 8>/run/lock/proboxai-app2-cutover.lock
flock -n 8 || fail "Another app2 cutover is running"

case "$(ref remote get-url origin)" in
  https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
  *) fail "Check the API GitHub origin before starting" ;;
esac
ref fetch --quiet --no-tags origin refs/heads/main:refs/remotes/origin/main "$tag:$tag"
[[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.26.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
baseline=41f635d74437326857ff683ca9d5664354f0e84f
[[ $before == "$baseline" || $before == "$release" ]] || fail "Expected v0.25.1 or this release, found $before"
[[ $(ref rev-list --parents -n 1 "$release") == "$release $baseline" ]] || fail "Unexpected release ancestry"
[[ $(ref rev-parse "$release:pnpm-lock.yaml") == f5fce7e327bd3f6f84d3dfa896176b4a12d3c82e ]] ||
  fail "Expected the reviewed lockfile with ws 8.23.4"
ref diff --quiet "$baseline" "$release" -- deploy/plugin-worker.Dockerfile deploy/video/Dockerfile ||
  fail "Unexpected worker change"
changes=(
  20270101000000_employee_owner_reactions
  20270101000100_employee_conversation_reliability
  20270101000200_employee_project_path_sources
  20270102000000_employee_delivery_binding
  20270102010000_employee_deletion_versions
  20270102020000_employee_issue_links
)
expected=$(printf 'prisma/migrations/%s/migration.sql\n' "${changes[@]}")
[[ $(ref diff --name-only "$baseline" "$release" -- prisma/migrations) == "$expected" ]] || fail "Unexpected migration set"
verify_service() {
  local pid
  systemctl is-active --quiet proboxai.service || fail "API is not running"
  pid=$(systemctl show -p MainPID --value proboxai.service)
  [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -e "/proc/$pid/cwd") == "$1" ]] || fail "Running API differs from selected release"
}
verify_service "$previous"
bundle=$(readlink -e "$previous/.codex-runtime") || fail "Missing active Session CLI"
[[ $bundle == /srv/proboxai/session-cli-releases/0.179.0-ae4882f63aaf81b594718bf0353d7afd3e1cd85c &&
   $(stat -c %u "$bundle") == 0 && $(readlink -e "$bundle/bin/codex") == "$bundle/bin/codex" &&
   $(api "$bundle/bin/codex" --version) == "codex-cli 0.179.0" ]] ||
  fail "Unexpected Session CLI"
echo "Keeping the selected Session CLI at $bundle"

cache_dir=/etc/proboxai/redis-cache
verify_redis() {
  local pid
  pid=$(systemctl show -p MainPID --value proboxai.service)
  "$node" - "$pid" "$cache_dir/client.env" <<'NODE'
const fs = require("node:fs");
const env = fs.readFileSync("/proc/" + process.argv[2] + "/environ", "utf8").split("\0");
for (const line of fs.readFileSync(process.argv[3], "utf8").trim().split("\n"))
  if (!env.includes(line)) throw Error("Running service lacks the expected Redis configuration");
NODE
  runtime scripts/verify-redis-cache.mjs
}

app2_pg_backup() {
  local backup=${1:?backup directory required} image
  local -a engine=(docker -H unix:///var/run/docker.sock)
  image=$("${engine[@]}" inspect --type container -f '{{if .State.Running}}{{.Image}}{{end}}' proboxai-postgres-1)
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "PostgreSQL container is not running" >&2; return 1; }
  local -a client=("${engine[@]}" run --rm -i --pull=never --read-only --cap-drop=ALL --security-opt=no-new-privileges --user postgres)
  echo "Backing up the API database with the existing PostgreSQL image..."
  # Expand PG variable names inside the backup container.
  # shellcheck disable=SC2016
  runtime -e '
    let u; try { u = new URL(process.env.DATABASE_URL); } catch { throw Error("Invalid DATABASE_URL"); }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!["postgresql:","postgres:"].includes(u.protocol) || !["127.0.0.1","localhost","::1"].includes(host) ||
        ["host","hostaddr","port","dbname","service"].some(k => u.searchParams.has(k)))
      throw Error("Unexpected app2 database target; stopping before migration");
    const v = [host,u.port || "5432",decodeURIComponent(u.pathname.slice(1)),decodeURIComponent(u.username),
               decodeURIComponent(u.password),u.searchParams.get("sslmode") || process.env.PGSSLMODE || "prefer"];
    if (!v[2] || !v[3] || v.some(x => x.includes("\0"))) throw Error("Invalid database connection fields");
    process.stdout.write(v.join("\0") + "\0");
  ' | "${client[@]}" --network=host --entrypoint=bash "$image" -euc '
    for k in PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD PGSSLMODE; do
      IFS= read -r -d "" "$k"
      export "$k"
    done
    exec pg_dump --no-password --format=custom
  ' > "$backup/database.dump.partial"
  test -s "$backup/database.dump.partial"
  echo "Checking the archive without connecting to a database..."
  "${client[@]}" --network=none --entrypoint=pg_restore "$image" --list \
    < "$backup/database.dump.partial" > "$backup/database.contents"
  "${client[@]}" --network=none --entrypoint=pg_restore "$image" --file=/dev/null \
    < "$backup/database.dump.partial"
  mv -- "$backup/database.dump.partial" "$backup/database.dump"
  (cd "$backup" && sha256sum database.dump > database.dump.sha256)
}

# Permit a retry after the approved migration. Use raw SQL for new fields
# because the previous release's Prisma client does not know them yet.
inspect_agent_schema() {
  runtime - "$1/prisma/migrations" "$2" "${changes[@]}" <<'NODE'
const { readdirSync, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const db = new (require("@prisma/client").PrismaClient)();
const [dir, mode, ...allowed] = process.argv.slice(2);
const changes = allowed;
async function inspect() {
  const dirs = readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const rows = await db.$queryRawUnsafe('SELECT migration_name, finished_at, checksum FROM "_prisma_migrations" WHERE rolled_back_at IS NULL');
  const applied = new Map(rows.map(r => [r.migration_name, r.checksum]));
  const pending = dirs.filter(name => !applied.has(name)).sort();
  if (rows.length !== applied.size || rows.some(r => !r.finished_at || !dirs.includes(r.migration_name)) ||
      changes.some(name => !dirs.includes(name)) ||
      pending.length > allowed.length ||
      pending.join(",") !== allowed.slice(allowed.length - pending.length).join(",") ||
      (mode === "ready" && pending.length))
    throw Error("Unexpected migration history. Inspect the database before retrying.");
  for (const name of changes) {
    if (!applied.has(name)) continue;
    const sql = readFileSync(dir + "/" + name + "/migration.sql");
    if (applied.get(name) !== createHash("sha256").update(sql).digest("hex"))
      throw Error("Check migration checksum for " + name);
  }
  if (!pending.length) {
    const [check] = await db.$queryRawUnsafe(`
      SELECT
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema=current_schema() AND (table_name,column_name) IN (
            ('EmployeeMessage','ownerReaction'),('EmployeeMessage','reactionRevision'),
            ('EmployeeMessage','telegramStatus'),('EmployeeModelCooldown','until'),
            ('EmployeeWork','heldForReplyId'),('EmployeeWork','deletionVersions'),
            ('EmployeeRun','deliveryBindingId'),('EmployeeRun','inboxOnly'),
            ('EmployeeSchedule','deliveryBindingId'),('EmployeeSchedule','inboxOnly'))) AS fields,
        (SELECT count(*) FROM pg_trigger WHERE tgenabled='O' AND (tgrelid,tgname) IN (
          ('"EmployeeWork"'::regclass,'employee_pending_reply_released'),
          ('"EmployeeWork"'::regclass,'employee_issue_work_link'),
          ('"EmployeeWork"'::regclass,'employee_issue_recovered'),
          ('"EmployeeIssueReport"'::regclass,'employee_issue_report_link'),
          ('"TelegramAgentDelivery"'::regclass,'employee_telegram_receipt'),
          ('"ProjectLifecycleExecution"'::regclass,'inbox_project_path_operation'),
          ('"ProboxAiSession"'::regclass,'inbox_project_path_session'),
          ('"Project"'::regclass,'inbox_project_path_root'),
          ('"Department"'::regclass,'inbox_project_path_home'))) AS triggers,
        (SELECT count(*) FROM pg_index WHERE indisvalid
          AND indrelid='"EmployeeIssueReport"'::regclass
          AND indexrelid='"EmployeeIssueReport_messageId_idx"'::regclass) AS links`);
    if (check.fields !== 10n || check.triggers !== 9n || check.links !== 1n)
      throw Error("Check the agent fields, inbox and delivery triggers and issue link index");
  }
  const [listeners] = await db.$queryRawUnsafe(`
    SELECT count(*) AS n FROM pg_stat_activity
    WHERE datname=current_database() AND application_name='probox-employee-wakeup'`);
  if (mode === "stopped") {
    if (listeners.n) throw Error("Separate agent consumers are still connected");
  } else if (listeners.n !== 1n) throw Error("Expected one embedded worker listener");
  if (mode !== "ready") {
    const turns = await db.proboxAiTurn.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
    const leases = await db.employeeWork.count({ where: { state: "leased", leaseUntil: { gt: new Date() } } });
    if (turns || leases) throw Error("Wait for active turns and agent leases to finish.");
  }
  console.log(pending.join(",") || "none");
}
inspect().finally(() => db.$disconnect());
NODE
}

verify_posters() {
  runtime - <<'NODE'
const {spawnSync} = require("node:child_process");
const ffmpeg = process.env.PROBOXAI_THUMBNAIL_FFMPEG || "ffmpeg";
const result = spawnSync(ffmpeg, ["-nostdin", "-loglevel", "error", "-f", "lavfi",
    "-i", "color=size=32x32", "-frames:v", "1", "-c:v", "libwebp", "-threads", "1",
    "-f", "image2pipe", "pipe:1"], {timeout:10000, maxBuffer:393216, env:{PATH:process.env.PATH}});
if (result.status !== 0 || result.stdout?.toString("ascii", 8, 12) !== "WEBP")
  throw Error("Install FFmpeg with libwebp on the API host or check PROBOXAI_THUMBNAIL_FFMPEG");
console.log("Verified WebP poster encoding as the API user");
NODE
}

verify_worker() {
  local pid
  pid=$(systemctl show -p MainPID --value proboxai.service)
  "$node" - "$pid" <<'NODE'
const fs = require("node:fs");
const vars = Object.fromEntries(fs.readFileSync("/proc/" + process.argv[2] + "/environ", "utf8")
  .split("\0").filter(s => s.includes("=")).map(s => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=")+1)]));
if (vars.NODE_ENV !== "production" || vars.PROBOXAI_EMPLOYEE_WORKER === "off" ||
    (vars.PROBOXAI_EMPLOYEE_LANE ?? "both") !== "both")
  throw Error("Coordinate separate worker services before upgrading");
if (!vars.TELEGRAM_BOT_TOKEN?.trim() || !vars.TELEGRAM_WEBHOOK_SECRET?.trim())
  console.warn("Telegram agent messaging unavailable. Check the existing bot token and webhook secret.");
NODE
  runtime -e '
    if (process.env.PROBOXAI_EMPLOYEE_WORKER === "off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both") !== "both")
      throw Error("Check the configured agent lanes");
    if (require("prisma/package.json").version !== "6.19.3")
      throw Error("Unexpected Prisma CLI");
  '
}

# This process is the migration operator. deploy.sh never runs a migration.
apply_window() {
  [[ $(readlink -e "$state/current") == "$previous" &&
     $(systemctl show -p ActiveState --value proboxai.service) == inactive ]] ||
    fail "Service stop or selected release changed"
  local recheck
  recheck=$(inspect_agent_schema "$stage" stopped)
  [[ $recheck == "$pending" ]] || fail "Migration history changed after backup"
  if [[ $pending != none ]]; then
    echo "Applying pending agent migrations..."
    api timeout -k 10s 480s env -i HOME="$home" PATH="$PATH" "$node" \
      --env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env \
      --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env \
      --env-file=/etc/proboxai/telegram.env "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
  fi
  runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
  recheck=$(inspect_agent_schema "$stage" stopped)
  [[ $recheck == none ]] || fail "Database still has pending migrations"
  echo "Verified six migration checksums, agent fields, delivery triggers and issue links"
}

check_project_cli() {
  # Forward only the optional helper settings to the disposable CLI fixture.
  (cd "$1" && runtime - "$bundle/bin/codex" <<'NODE'
const {execFileSync} = require("node:child_process");
const {PATH, HOME, PROBOXAI_BROWSER_CHANNEL, PLAYWRIGHT_BROWSERS_PATH,
  PROBOXAI_EMPLOYEE_BUILD_NODE: build, PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON: browser} = process.env;
const args = ["scripts/test-employee-project-cli.mjs", process.argv[2]];
if (build && browser) args.push("--require-isolation");
execFileSync(process.execPath, args, {stdio:"inherit", env:{
  PATH, HOME, NODE_ENV:"test", PROBOXAI_BROWSER_CHANNEL, PLAYWRIGHT_BROWSERS_PATH,
  EMPLOYEE_TEST_BUILD_NODE:build, EMPLOYEE_TEST_PROJECT_CHECK_PYTHON:browser
}});
NODE
  )
}

cd "$previous"
if [[ $before != "$release" ]]; then
  stage=$(api mktemp -d "$state/release-0260.XXXXXXXX")
  trap 'api rm -rf -- "$stage"' EXIT
  ref archive "$release" deploy.sh prisma package.json tsconfig.json src scripts/test-employee-project-cli.mjs \
    deploy/employee-browser test/employee-check-fixture.ts |
    api tar -x -C "$stage"
  # Reuse the running release's dependencies only for this early check.
  # deploy.sh repeats the core CLI check with the fresh ws dependency.
  api ln -s -- "$previous/node_modules" "$stage/node_modules"
  echo "Checking the pinned CLI with the new project permissions before backup and build"
  check_project_cli "$stage"
fi
verify_posters
verify_worker
verify_redis
if [[ $before != "$release" ]]; then
  cli="$previous/node_modules/prisma/build/index.js"
  [[ -f $cli ]] || fail "Missing Prisma CLI"
  df -Ph /srv/proboxai /var/backups
  api touch "$state/deploy.lock"
  exec 7<"$state/deploy.lock"
  flock -n 7 || fail "Another deployment is running"
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  pending=$(inspect_agent_schema "$stage" idle)
  echo "Pending migrations: $pending"
  if [[ $pending != none ]]; then
    install -d -m 0700 /var/backups/proboxai-rollouts
    backup=$(mktemp -d /var/backups/proboxai-rollouts/agents.XXXXXXXX)
    app2_pg_backup "$backup"
    echo "Verified PostgreSQL backup and recorded its checksum"
  fi
  flock -u 7
  # The pinned deployer has the service lock and service stop guard. It
  # asks for the operator's acknowledgement only after a clean build and drain.
  # shellcheck disable=SC2016
  coproc ROLLOUT {
    api bash -euo pipefail -c '
      source /srv/proboxai/operator/config.sh
      [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
      export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
      export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 PROBOX_DEPLOY_SCHEMA_WINDOW=1 PROBOX_DEPLOY_VERIFY_MEDIA_INPUTS=1
      export PROBOX_DEPLOY_HOLD_ON_SCHEMA_FAILURE=1
      exec bash "$5/deploy.sh" restart
    ' _ "$release" "$repo" "$state" "$bundle" "$stage"
  }
  pid=$ROLLOUT_PID
  exec 4<&"${ROLLOUT[0]}" 5>&"${ROLLOUT[1]}"
  verified=no
  while IFS= read -r line <&4; do
    echo "$line"
    if [[ $line == "[proboxai-deploy] SCHEMA_WINDOW $release" && $verified == no ]]; then
      # Wait separately so that errexit also applies inside apply_window.
      (set -Eeuo pipefail; apply_window) &
      verifier=$!
      if wait "$verifier"; then
        verified=yes
        printf 'SCHEMA_READY %s\n' "$release" >&5
      else
        echo "Migration window failed. Keep intake closed and inspect the stopped service." >&2
        echo "ABORT" >&5
      fi
    fi
  done
  exec 4<&- 5>&-
  wait "$pid" || fail "Deployment did not complete. Check the service and private prepare log"
  [[ $verified == yes ]] || fail "Missing operator confirmation"
else
  echo "Release already active. Verifying media inputs without restarting."
  check_project_cli "$previous"
  runtime scripts/verify-media-inputs.mjs
fi

cd "$state/current"
[[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] ||
  fail "Unexpected active API or CLI"
verify_service "$(pwd -P)"
verify_worker
inspect_agent_schema "$PWD" ready >/dev/null
verify_redis
runtime scripts/inspect-employee-rollout.mjs ready
runtime scripts/check-employee-models.mjs
runtime - <<'NODE'
  const db = new (require("@prisma/client").PrismaClient)();
  const {EmployeeModelCatalog}=require("./dist/employees/employee-model-catalog");
  EmployeeModelCatalog.load(db).then(catalog=>{
    if (!catalog.resolve().planner) throw Error("No available primary model in the production catalog");
  }).finally(()=>db.$disconnect());
NODE
echo "Verified agent primary, embedded chat and work lanes and database listener"
for url in http://127.0.0.1:3000 https://agent.probox.uz; do
  curl -q -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
    "$node" -e '
      const r=JSON.parse(require("fs").readFileSync(0));
      if(r.service!=="proboxai" || r.status!=="ok" || r.dependencies?.postgres!=="ok" || r.dependencies?.minio!=="ok")
        throw Error("Backend dependencies not ready");
    '
  curl -q -fsS --compressed --retry 2 --connect-timeout 10 --max-time 90 "$url/api/v1/docs-json" |
    "$node" -e '
      const doc=JSON.parse(require("fs").readFileSync(0));
      if(doc.info?.version!=="0.26.0") throw Error("Unexpected API version");
      const agent = doc.paths["/api/v1/projects/{projectId}/employee"]?.get;
      const locale = doc.paths["/api/v1/users/me/locale"]?.put;
      const languages = doc.components.schemas.PutSelfLocaleDto?.properties?.locale?.enum;
      if (!locale?.responses?.["204"] || !["en","ru","uz"].every(lang => languages?.includes(lang)))
        throw Error("Missing language preference contract");
      const memory = doc.paths["/api/v1/projects/{projectId}/employee/memories/{id}"]?.put;
      const fields = memory?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
      if (!JSON.stringify(agent ?? {}).includes("\"pluginConnections\"") ||
          fields?.agentAuthored?.type !== "boolean" || !fields?.category?.enum?.includes("lesson"))
        throw Error("Missing plugin or personal memory contract");
      for (const route of ["employee/attachments", "library/revisions"]) {
        const preview = doc.paths["/api/v1/projects/{projectId}/" + route + "/{id}/thumbnail"]?.get;
        if (preview?.responses?.["200"]?.content?.["image/webp"]?.schema?.format !== "binary")
          throw Error("Missing WebP thumbnail route for " + route);
      }
      const feedback = doc.paths["/api/v1/projects/{projectId}/employee/messages/{id}/reaction"]?.put;
      const result = feedback?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
      if (result?.messageId?.format !== "uuid" || result?.ownerReaction?.nullable !== true ||
          result?.reactionRevision?.type !== "integer")
        throw Error("Missing private reaction contract");
      const receipt = doc.paths["/api/v1/projects/{projectId}/employee/receipts/{requestId}"]?.get;
      const accepted = receipt?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
      const approval = doc.components.schemas.EmployeeDecisionDto?.properties?.approvedDeletePaths;
      if (accepted?.messageId?.format !== "uuid" || accepted?.runId?.format !== "uuid" ||
          accepted?.revision?.type !== "integer" || approval?.type !== "array" || approval?.maxItems !== 20)
        throw Error("Missing owner receipt or file deletion approval contract");
      const event=doc.components?.schemas?.PersistedSessionEventDto?.properties?.data?.properties;
      if (event?.startupRetryAt?.format !== "date-time" || event?.startupRetries?.maximum !== 2 ||
          !event?.code?.description?.includes("MEDIA_WORKER_PROCESS_LIMIT") ||
          !event?.code?.description?.includes("INPUT_PERMISSION_DENIED") ||
          !event?.code?.description?.includes("SESSION_OUTPUT_MISSING") ||
          !event?.code?.description?.includes("CHECKPOINT_UNAVAILABLE_RESTART_FROM_PINNED_INPUTS") ||
          event?.stage?.type !== "string")
        throw Error("Missing managed media error contract");
    '
  echo "Verified readiness, API version and project agent routes at $url"
done
echo "APP2 OK: API 0.26.0 at $release, six migrations and CLI permissions verified, both worker lanes, Redis and Session CLI 0.179.0 at $bundle"
