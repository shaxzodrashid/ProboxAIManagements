#!/usr/bin/env bash
# Run on app2 as root with the independently verified backend commit.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.13.0 commit"
release=$1
baseline=2464162570e33d27ca0b6044491906bca72399a6
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
home=$(getent passwd proboxai | cut -d: -f6)
node=/usr/local/bin/node
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
api() { runuser -u proboxai -- env HOME="$home" PATH="$PATH" GIT_TERMINAL_PROMPT=0 "$@"; }
ref() { api git -C "$repo" "$@"; }
runtime() {
  api env -i HOME="$home" PATH="$PATH" "$node" --env-file=/etc/proboxai/proboxai.env \
    --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env \
    --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env "$@"
}
cd /
exec 9>/run/lock/proboxai-codex-overnight.lock
flock -n 9 || fail "A CLI rollout is already running"
tag=refs/tags/v0.13.0
ref fetch --quiet origin refs/heads/main:refs/remotes/origin/main "$tag:$tag"
[[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
   $(ref rev-parse origin/main) == "$release" ]] || fail "Unexpected API release"
[[ $(ref branch --show-current) = main && -z $(ref status --porcelain) ]] || fail "Preserve API checkout changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
exec 8>/run/lock/proboxai-app2-cutover.lock
flock -n 8 || fail "Another app2 cutover is running"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
[[ $before == "$baseline" || $before == "$release" ]] || fail "Expected API 0.12.1 or this release, found $before"
systemctl is-active --quiet proboxai.service || fail "API is not running"
# Keep the working host and project worker runtime, including any applied CLI hotfix.
bundle=$(readlink -e "$previous/.codex-runtime") || fail "No active Session CLI"
[[ $(api "$bundle/bin/codex" --version) == "codex-cli 0.179.0" ]] || fail "Unexpected Session CLI"
echo "Retaining Session CLI at $bundle"

check_triggers() {
  runtime - <<'NODE'
const db=new (require("@prisma/client").PrismaClient)();
async function check() {
  const rows=await db.$queryRaw`
    SELECT tgname FROM pg_trigger
    WHERE tgenabled IN ('O','A') AND NOT tgisinternal AND (
      (tgrelid='"EmployeeWork"'::regclass AND tgname='notification_failure_resolved')
      OR (tgrelid='"EmployeeSchedule"'::regclass AND tgname='notification_schedule_recovered')
    )`;
  if(rows.length!==2) throw Error("Missing or disabled notification triggers");
}
check().finally(()=>db.$disconnect());
NODE
}

verify() {
  local url browser code
  cd "$state/current"
  [[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] || fail "Unexpected active API or CLI"
  runtime scripts/inspect-employee-rollout.mjs ready
  check_triggers
  browser=$(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED === "true"')
  if [[ $browser != true ]]; then echo "Browser sessions disabled. Web alerts are unavailable."; fi
  runtime -e 'if (!process.env.TELEGRAM_BOT_TOKEN) console.log("Telegram fallback disabled. No bot token configured.");'
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -q -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      "$node" -e '
        const r=JSON.parse(require("fs").readFileSync(0));
        if(r.status!=="ok" || r.dependencies?.postgres!=="ok" || r.dependencies?.minio!=="ok") throw Error("Backend dependencies not ready");
      '
    curl -q -fsS --compressed --retry 2 --connect-timeout 10 --max-time 90 "$url/api/v1/docs-json" |
      "$node" -e '
        const doc=JSON.parse(require("fs").readFileSync(0)), prefix="/api/v1/projects/{projectId}/";
        const alerts="/api/v1/browser/notifications";
        const failure=doc.components?.schemas?.PersistedSessionEventDto?.properties?.data?.properties?.failure;
        if(failure?.properties?.version?.enum?.[0]!==1 || failure.properties.message?.maxLength!==1024 ||
           failure.properties.httpStatusCode?.maximum!==599) throw Error("Missing Session failure detail schema");
        if(doc.info?.version!=="0.13.0" || !doc.paths[prefix+"employee/runs"]?.get ||
           !doc.paths[prefix+"article-submissions"]?.post || !doc.paths[alerts]?.get ||
           !["socket-ticket","displayed","read"].every(part=>doc.paths[alerts+"/"+part]?.post))
          throw Error("Unexpected version or routes");
      '
    if [[ $browser == true ]]; then
      code=$(curl -q -sS --connect-timeout 10 --max-time 30 -o /dev/null -w '%{http_code}' "$url/api/v1/browser/notifications")
      [[ $code == 401 ]] || fail "Expected an anonymous notifications request to return 401 at $url, got $code"
    fi
    echo "Verified API 0.13.0 with Session failure details and notification routes at $url"
  done
  echo "APP2 OK: API 0.13.0 at $release, Session CLI 0.179.0 at $bundle"
}
if [[ $before == "$release" ]]; then verify; exit 0; fi

cd "$previous"
runtime -e '
  if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
    throw Error("Separate employee consumers must be drained and upgraded together");
'
stage=$(api mktemp -d "$state/agent-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" deploy.sh prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"

app2_pg_backup() {
  local backup=${1:?backup directory required} image
  local -a engine=(docker -H unix:///var/run/docker.sock)
  image=$("${engine[@]}" inspect --type container -f '{{if .State.Running}}{{.Image}}{{end}}' proboxai-postgres-1)
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "PostgreSQL container is not running" >&2; return 1; }
  local -a client=("${engine[@]}" run --rm -i --pull=never --read-only --cap-drop=ALL --security-opt=no-new-privileges --user postgres)
  echo "Backing up the API database with the existing PostgreSQL image..."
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

# The only expected change from v0.12.1 is the alert recovery migration.
preflight() {
  runtime - "$stage/prisma/migrations" <<'NODE'
const {readdirSync,readFileSync}=require("node:fs");
const {createHash}=require("node:crypto");
const db=new (require("@prisma/client").PrismaClient)();
const migration="20261222120000_agent_failure_alerts";
const checksum=createHash("sha256").update(readFileSync(process.argv[2]+"/"+migration+"/migration.sql")).digest("hex");
const dirs=readdirSync(process.argv[2],{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name);
async function inspect() {
  const rows=await db.$queryRawUnsafe('SELECT migration_name, finished_at, checksum FROM "_prisma_migrations" WHERE rolled_back_at IS NULL');
  const pending=dirs.filter(name=>!rows.some(r=>r.migration_name===name));
  if(rows.some(r=>!r.finished_at || !dirs.includes(r.migration_name)) ||
     pending.some(name=>name!==migration) || rows.some(r=>r.migration_name===migration && r.checksum!==checksum))
    throw Error("Unexpected or failed migrations. Inspect migration history before retrying.");
  const turns=await db.proboxAiTurn.count({where:{status:{in:["QUEUED","RUNNING"]}}});
  const leases=await db.employeeWork.count({where:{state:"leased",leaseUntil:{gt:new Date()}}});
  if(turns || leases) throw Error("Active turns or employee leases. Wait for idle and retry.");
  console.log(pending.join(",") || "none");
}
inspect().finally(()=>db.$disconnect());
NODE
}
api touch "$state/deploy.lock"
exec 7<"$state/deploy.lock"
flock -n 7 || fail "Another deployment is running"
[[ $(readlink -e "$state/current") == "$previous" ]] || fail "Selected release changed"
systemctl is-active --quiet proboxai.service || fail "API stopped during staging"
cli="$previous/node_modules/prisma/build/index.js"
pending=$(preflight)
echo "Pending migrations: $pending"
if [[ $pending != none ]]; then
  install -d -m 0700 /var/backups/proboxai-rollouts
  backup=$(mktemp -d /var/backups/proboxai-rollouts/agent-alerts.XXXXXXXX)
  app2_pg_backup "$backup"
  echo "Verified database backup: $backup/database.dump"
  recheck=$(preflight)
  [[ $recheck == "$pending" ]] || fail "Preflight changed during backup"
  runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
fi
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
check_triggers
runtime "$stage/scripts/inspect-employee-rollout.mjs" idle
# deploy.sh takes the same lock for preparation, activation and rollback.
flock -u 7
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
  export PROBOX_DEPLOY_CODEX_BUNDLE="$5"
  bash "$4/deploy.sh" restart
' _ "$release" "$repo" "$state" "$stage" "$bundle"
verify
