#!/usr/bin/env bash
# Run as root on app2. Preserve the selected Session CLI and existing worker configuration.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.21.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.21.0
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
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.21.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
v20=c33127b37def170e21a53619c77958b14e7f2285
changes=(20261229000000_telegram_project_agents)
case "$before" in
  "$v20") ;;
  "$release") changes=() ;;
  *) fail "Expected v0.20.0 or this release, found $before" ;;
esac
# Prisma, the lockfile, Redis and the Session CLI stay on their current versions.
[[ $(ref show "$release:pnpm-lock.yaml" | sha256sum | cut -d' ' -f1) == 17b935c4d36b7ec285e14cf831e3a395cf9fdcb8d25ecdd1eee276b9ca8b9d66 ]] ||
  fail "Unexpected dependency lockfile"
if [[ $before != "$release" ]]; then
  expected=$(printf 'prisma/migrations/%s/migration.sql\n' "${changes[@]}")
  [[ $(ref diff --name-only "$before" "$release" -- prisma/migrations) == "$expected" ]] || fail "Unexpected migration set"
fi
verify_service() {
  local pid
  systemctl is-active --quiet proboxai.service || fail "API is not running"
  pid=$(systemctl show -p MainPID --value proboxai.service)
  [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -e "/proc/$pid/cwd") == "$1" ]] || fail "Running API differs from selected release"
}
verify_service "$previous"
bundle=$(readlink -e "$previous/.codex-runtime") || fail "Missing active Session CLI"
case "$bundle" in
  /srv/proboxai/session-cli-releases/0.179.0-ae4882f63aaf81b594718bf0353d7afd3e1cd85c|\
  /srv/proboxai/session-cli-releases/0.179.0-9168af2b235ff52cb7ffe46d51a18542d4adc399|\
  /srv/proboxai-codex-releases/0.179.0-9b7255d0941f579890f03f9339a2fb57b03e5454) ;;
  *) fail "Unknown active CLI package at $bundle" ;;
esac
[[ $(stat -c %u "$bundle") == 0 && $(api "$bundle/bin/codex" --version) == "codex-cli 0.179.0" ]] ||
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
const changes = ["20261229000000_telegram_project_agents"];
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
  if (applied.has(changes[0])) {
    const [schema] = await db.$queryRawUnsafe(`
      SELECT
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='EmployeeRun' AND column_name='deliveryChannel'
          AND udt_name='text' AND is_nullable='NO' AND column_default='''app''::text') AS delivery,
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='TelegramConversation' AND column_name='agentChannelId'
          AND udt_name='text' AND is_nullable='YES') AS conversation,
        (SELECT count(*) FROM pg_constraint WHERE convalidated AND contype='c' AND
          ((conrelid = '"EmployeeRun"'::regclass AND conname='agent_channel') OR
           (conrelid = '"TelegramAgentChannel"'::regclass AND conname='private_chat'))) AS checks,
        EXISTS (SELECT 1 FROM pg_index WHERE indrelid = '"TelegramAgentChannel"'::regclass
          AND indexrelid = 'active_telegram_agent'::regclass AND indisunique
          AND indpred IS NOT NULL AND indisvalid AND indisready) AS consent,
        (SELECT count(*) FROM pg_index WHERE indrelid = '"TelegramAgentDelivery"'::regclass
          AND indexrelid IN ('"TelegramAgentDelivery_status_dueAt_idx"'::regclass,
            '"TelegramAgentDelivery_channelId_status_sequence_idx"'::regclass,
            '"TelegramAgentDelivery_channelId_key_key"'::regclass)
          AND indisvalid AND indisready) AS queue`);
    if (!schema.delivery || !schema.conversation || schema.checks !== 2n || !schema.consent || schema.queue !== 3n)
      throw Error("Check the Telegram delivery schema, consent constraints and queue indexes");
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
    echo "Applying the Telegram project agent migration..."
    api timeout -k 10s 480s env -i HOME="$home" PATH="$PATH" "$node" \
      --env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env \
      --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env \
      --env-file=/etc/proboxai/telegram.env "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
  fi
  runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
  recheck=$(inspect_agent_schema "$stage" stopped)
  [[ $recheck == none ]] || fail "Database still has pending migrations"
  echo "Verified migration checksum, delivery defaults, consent constraints and queue indexes"
}

cd "$previous"
verify_worker
verify_redis
if [[ $before != "$release" ]]; then
  stage=$(api mktemp -d "$state/release-0210.XXXXXXXX")
  trap 'api rm -rf -- "$stage"' EXIT
  ref archive "$release" deploy.sh prisma | api tar -x -C "$stage"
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
    echo "Verified database archive: $backup/database.dump"
  fi
  flock -u 7
  # The pinned deployer has the service lock and runtime recovery trap. It
  # asks for the operator's acknowledgement only after a clean build and drain.
  # shellcheck disable=SC2016
  coproc ROLLOUT {
    api bash -euo pipefail -c '
      source /srv/proboxai/operator/config.sh
      [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
      export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
      export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 PROBOX_DEPLOY_SCHEMA_WINDOW=1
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
        echo "Migration window failed. Waiting for runtime recovery." >&2
        echo "ABORT" >&5
      fi
    fi
  done
  exec 4<&- 5>&-
  wait "$pid" || fail "Deployment did not complete. Check the service and private prepare log"
  [[ $verified == yes ]] || fail "Missing operator confirmation"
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
runtime -e '
  const db = new (require("@prisma/client").PrismaClient)();
  const {EmployeeModelCatalog}=require("./dist/employees/employee-model-catalog");
  EmployeeModelCatalog.load(db).then(catalog=>{
    if (!catalog.resolve().planner) throw Error("No available primary model in the production catalog");
  }).finally(()=>db.$disconnect());
'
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
      if(doc.info?.version!=="0.21.0") throw Error("Unexpected API version");
      const agent = doc.paths["/api/v1/projects/{projectId}/employee"]?.get;
      const message = doc.components.schemas.EmployeeMessageDto?.properties;
      const modes = message?.expectedFollowUpMode?.enum;
      const webhook = doc.paths["/api/v1/telegram/webhook"]?.post;
      if (!webhook?.summary?.includes("project agent") || message?.followUpSessionId?.format !== "uuid" ||
          !["steer","revise","restart","continue"].every(mode => modes?.includes(mode)) ||
          !JSON.stringify(agent ?? {}).includes("\"wakeAt\""))
        throw Error("Missing Telegram, milestone or Session follow-up contract");
      const priorities = doc.components.schemas.EmployeeSettingsDto?.properties?.priorities;
      if (!agent || !JSON.stringify(agent).includes("\"subAgents\"") ||
          !JSON.stringify(agent).includes("\"reaction\"") || !priorities?.items?.enum?.includes("cost"))
        throw Error("Missing agent model, priority or reaction contract");
    '
  echo "Verified readiness, API version and project agent routes at $url"
done
echo "APP2 OK: API 0.21.0 at $release, Telegram migration verified, both worker lanes, Redis and Session CLI 0.179.0 at $bundle"
