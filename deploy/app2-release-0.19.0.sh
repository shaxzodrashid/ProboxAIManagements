#!/usr/bin/env bash
# Run as root on app2. Preserve the selected Session CLI and existing worker configuration.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.19.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.19.0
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
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.19.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
v18=58ad46ce3bbdecf9c6559d48322efb1bac33f95c
changes=(20261228000000_task_board_revision 20261228010000_task_creation_receipts)
case "$before" in
  "$v18") ;;
  "$release") changes=() ;;
  *) fail "Expected v0.18.0 or this release, found $before" ;;
esac
ref diff --quiet "$before" "$release" -- deploy.sh || fail "Unexpected deployer changes"
# ioredis is new. The migration CLI and engine are unchanged from v0.18.0.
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

# Keep disposable reads separate from PostgreSQL, MinIO and the worker network.
# The image gets only a hashed ACL. Never pass the password in argv or docker inspect.
cache_dir=/etc/proboxai/redis-cache
cache_env=/etc/proboxai/proboxai.env
cache_name=proboxai-task-cache
cache_image=redis:7.4.12-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
cache_docker() { docker -H unix:///var/run/docker.sock "$@"; }
prepare_redis() {
  local tmp secret hash image_id info
  [[ -f $cache_env && ! -L $cache_env && $(stat -c %a "$cache_env") =~ ^[46][04]0$ ]] ||
    fail "Check private API environment permissions"
  cache_docker info >/dev/null
  if [[ ! -e $cache_dir ]]; then
    if cache_docker container inspect "$cache_name" >/dev/null 2>&1; then
      fail "Existing Redis container is not managed by this rollout"
    fi
    runtime -e 'if (process.env.REDIS_URL || process.env.REDIS_PREFIX) process.exit(1)' ||
      fail "Review existing Redis settings before provisioning"
    tmp=$(mktemp -d /etc/proboxai/.redis-init.XXXXXXXX)
    secret=$("$node" -p 'require("node:crypto").randomBytes(32).toString("hex")')
    hash=$(printf %s "$secret" | sha256sum | cut -d' ' -f1)
    printf 'user default reset off\nuser proboxai on #%s ~proboxai-app2:* -@all +get +set +ping +info +client|setinfo\n' "$hash" > "$tmp/users.acl"
    # The unprivileged Redis UID can read the file mount. The host directory is 0700.
    chmod 0444 "$tmp/users.acl"
    printf 'REDIS_URL=redis://proboxai:%s@127.0.0.1:6379/0\nREDIS_PREFIX=proboxai-app2\n' "$secret" > "$tmp/client.env"
    mv -T "$tmp" "$cache_dir"
  fi
  [[ -d $cache_dir && ! -L $cache_dir && $(stat -c %u:%a "$cache_dir") == 0:700 &&
     $(stat -c %u:%a "$cache_dir/client.env") == 0:600 && -f $cache_dir/users.acl ]] ||
    fail "Review Redis configuration directory"
  secret=$(sed -nE 's|^REDIS_URL=redis://proboxai:([a-f0-9]{64})@127\.0\.0\.1:6379/0$|\1|p' "$cache_dir/client.env")
  [[ $secret =~ ^[a-f0-9]{64}$ ]] || fail "Check Redis credentials"
  if ! cache_docker image inspect "$cache_image" >/dev/null 2>&1; then
    cache_docker pull "$cache_image"
  fi
  image_id=$(cache_docker image inspect -f '{{.Id}}' "$cache_image")
  if ! cache_docker container inspect "$cache_name" >/dev/null 2>&1; then
    cache_docker run -d --pull=never --name "$cache_name" --label proboxai.cache=app2 \
      --restart unless-stopped --user redis --read-only --cap-drop ALL --security-opt no-new-privileges \
      --memory 384m --tmpfs /data:rw,noexec,nosuid,nodev,size=1m -p 127.0.0.1:6379:6379 \
      --mount "type=bind,src=$cache_dir/users.acl,dst=/usr/local/etc/users.acl,readonly" \
      "$cache_image" redis-server --aclfile /usr/local/etc/users.acl --maxmemory 256mb \
      --maxmemory-policy allkeys-lru --save '' --appendonly no >/dev/null
  fi
  info=$(cache_docker container inspect -f '{{.Image}} {{index .Config.Labels "proboxai.cache"}} {{json .HostConfig.PortBindings}}' "$cache_name")
  [[ $info == "$image_id"' app2 {"6379/tcp":[{"HostIp":"127.0.0.1","HostPort":"6379"}]}' ]] ||
    fail "Redis image or loopback binding differs from the managed configuration"
  if [[ $(cache_docker inspect -f '{{.State.Running}}' "$cache_name") != true ]]; then
    cache_docker start "$cache_name" >/dev/null
  fi
  # shellcheck disable=SC2016
  for _ in {1..15}; do
    if printf '%s\n' "$secret" | cache_docker exec -i "$cache_name" sh -ec '
      read -r REDISCLI_AUTH
      export REDISCLI_AUTH
      redis-cli -e --user proboxai --raw SET proboxai-app2:rollout ready EX 15 >/dev/null
      test "$(redis-cli -e --user proboxai --raw GET proboxai-app2:rollout)" = ready
    ' 2>/dev/null; then
      echo "Verified authenticated Redis reads and writes"
      return
    fi
    sleep 1
  done
  fail "Redis check failed. Inspect the cache container before retrying"
}

configure_redis() {
  local backup
  if ! grep -Fxq '# ProboxAI app2 task cache' "$cache_env"; then
    backup=$(mktemp -d /etc/proboxai/.before-redis.XXXXXXXX)
    cp -p "$cache_env" "$backup/original"
    cp -p "$cache_env" "$backup/candidate"
    "$node" - "$backup/candidate" "$cache_dir/client.env" <<'NODE'
const fs = require("node:fs");
const [file, settings] = process.argv.slice(2);
const original = fs.readFileSync(file, "utf8");
const next = original.replace(/^[ \t]*(?:export[ \t]+)?REDIS_(URL|PREFIX)[ \t]*=([^\r\n]*)/gm, (_, key, value) => {
  if (!["", "''", '""'].includes(value.trim())) throw Error("Review existing REDIS_" + key);
  return "";
});
fs.writeFileSync(file, next + "\n# ProboxAI app2 task cache\n" + fs.readFileSync(settings, "utf8"));
NODE
    cmp -s "$cache_env" "$backup/original" || fail "Environment changed during rollout"
    mv -fT "$backup/candidate" "$cache_env"
    echo "Private API environment backup: $backup/original"
  fi
  runtime -e '
    const expected = require("node:util").parseEnv(require("node:fs").readFileSync(0, "utf8"));
    if (!expected.REDIS_URL || !expected.REDIS_PREFIX || process.env.REDIS_URL !== expected.REDIS_URL ||
        process.env.REDIS_PREFIX !== expected.REDIS_PREFIX) throw Error("Check effective Redis configuration");
  ' < "$cache_dir/client.env"
}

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

# Permit a retry after a prefix of the expected migrations. Use raw SQL for new fields
# because the previous release's Prisma client does not know them yet.
inspect_task_schema() {
  runtime - "$1/prisma/migrations" "$2" "${changes[@]}" <<'NODE'
const { readdirSync, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const db = new (require("@prisma/client").PrismaClient)();
const [dir, mode, ...allowed] = process.argv.slice(2);
const changes = ["20261228000000_task_board_revision", "20261228010000_task_creation_receipts"];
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
    await db.$queryRawUnsafe('SELECT "boardId", revision, writer FROM "TaskBoardRevision" LIMIT 0');
    const triggers = await db.$queryRawUnsafe(`
      SELECT c.relname AS relation, t.tgname AS name FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND pg_table_is_visible(c.oid)
        AND starts_with(t.tgname::text, 'board_')`);
    const expected = [
      ["Task", "board_task_text"], ["Project", "board_project_change"],
      ["TaskBoard", "board_workflow_change"], ["TaskBoardStatus", "board_status_change"],
      ...["TaskBoardEntry","TaskSharedBoardEntry","TaskHumanState","TaskAssignee",
          "TaskDeadline","TaskChecklistItem","TaskComment"].map(table => [table, "board_task_change"]),
    ];
    if (expected.some(([table, trigger]) => !triggers.some(t => t.relation === table && t.name === trigger)))
      throw Error("Missing or disabled board trigger");
  }
  if (applied.has(changes[1])) {
    await db.$queryRawUnsafe(`
      SELECT "workspaceId", "creatorId", "projectId", "requestId", "taskId", "inputHash", "createdAt"
      FROM "ProjectTaskCreationReceipt" LIMIT 0`);
    const [checks] = await db.$queryRawUnsafe(`
      SELECT (SELECT count(*) FROM pg_constraint WHERE conrelid = '"ProjectTaskCreationReceipt"'::regclass
                AND contype = 'f' AND convalidated AND confdeltype = 'c') AS cascades,
             (SELECT count(*) FROM pg_index WHERE indrelid = '"ProjectTaskCreationReceipt"'::regclass
                AND indexrelid IN ('"ProjectTaskCreationReceipt_pkey"'::regclass,
                                   '"ProjectTaskCreationReceipt_taskId_key"'::regclass)
                AND indisunique AND indisvalid AND indisready) AS indexes`);
    if (checks.cascades !== 3n || checks.indexes !== 2n)
      throw Error("Check project task receipt constraints and indexes");
  }
  if (mode === "idle") {
    const turns = await db.proboxAiTurn.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
    const leases = await db.employeeWork.count({ where: { state: "leased", leaseUntil: { gt: new Date() } } });
    if (turns || leases) throw Error("Wait for active turns and employee leases to finish.");
  }
  console.log(pending.join(",") || "none");
}
inspect().finally(() => db.$disconnect());
NODE
}

if [[ $before != "$release" ]]; then
  cd "$previous"
  runtime -e '
    if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
      throw Error("Drain and coordinate separate employee consumers before upgrading");
    if (require("prisma/package.json").version !== "6.19.3")
      throw Error("Check the installed Prisma CLI before migrating");
  '
  stage=$(api mktemp -d "$state/release-0190.XXXXXXXX")
  trap 'api rm -rf -- "$stage"' EXIT
  ref archive "$release" deploy.sh prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
  api ln -s "$previous/node_modules" "$stage/node_modules"
  api ln -s "$previous/dist" "$stage/dist"
  cli="$previous/node_modules/prisma/build/index.js"
  [[ -f $cli ]] || fail "Missing Prisma CLI"

  api touch "$state/deploy.lock"
  exec 7<"$state/deploy.lock"
  flock -n 7 || fail "Another deployment is running"
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  pending=$(inspect_task_schema "$stage" idle)
  echo "Pending migrations: $pending"
  prepare_redis
  configure_redis
  if [[ $pending != none ]]; then
    install -d -m 0700 /var/backups/proboxai-rollouts
    backup=$(mktemp -d /var/backups/proboxai-rollouts/task-views.XXXXXXXX)
    app2_pg_backup "$backup"
    echo "Verified database archive: $backup/database.dump"
    recheck=$(inspect_task_schema "$stage" idle)
    [[ $recheck == "$pending" ]] || fail "Preflight changed during backup"
    runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
  fi
  runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
  inspect_task_schema "$stage" ready >/dev/null
  runtime "$stage/scripts/inspect-employee-rollout.mjs" idle >/dev/null
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  # deploy.sh acquires the same lock, prepares the candidate and checks idle
  # state again before and after stopping the service.
  flock -u 7
  # shellcheck disable=SC2016
  api bash -euo pipefail -c '
    source /srv/proboxai/operator/config.sh
    [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
    export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
    export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
    bash "$5/deploy.sh" restart
  ' _ "$release" "$repo" "$state" "$bundle" "$stage"
fi

cd "$state/current"
[[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] ||
  fail "Unexpected active API or CLI"
verify_service "$(pwd -P)"
inspect_task_schema "$PWD" ready >/dev/null
echo "Verified board revisions, triggers and task creation receipts"
if [[ $before == "$release" ]]; then
  prepare_redis
fi
verify_redis
runtime scripts/inspect-employee-rollout.mjs ready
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
      if(doc.info?.version!=="0.19.0") throw Error("Unexpected API version");
      const base = "/api/v1/projects/{projectId}/";
      if (!doc.paths[base+"task-view"]?.get || !doc.paths[base+"task-creations"]?.post ||
          !doc.paths[base+"task-creations/{requestId}"]?.get ||
          !doc.paths[base+"tasks/query"]?.get || !doc.paths[base+"tasks/events/stream"]?.get)
        throw Error("Missing task routes");
      const types = doc.components.schemas;
      if (types.TaskViewResponseDto?.properties?.boardRevision?.type !== "string" ||
          types.ProjectTaskCreationDto?.properties?.includeTask?.type !== "boolean" ||
          types.ProjectTaskCreationReceiptDto?.properties?.taskId?.format !== "uuid")
        throw Error("Missing board revision or creation receipt fields");
    '
  echo "Verified readiness, API version and task routes at $url"
done
echo "APP2 OK: API 0.19.0 at $release, Redis cache verified, Session CLI 0.179.0 at $bundle"
