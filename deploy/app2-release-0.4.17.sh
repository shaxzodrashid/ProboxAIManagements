#!/usr/bin/env bash
# Run in the app2 root console with the published backend commit.
set -euo pipefail
umask 077
release=${1:?Supply the full backend release commit}
probe=${2:-}
[[ -z $probe || $probe == --live ]]
[[ $(id -u) == 0 && $release =~ ^[0-9a-f]{40}$ ]]
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || { echo 'Another app2 cutover is running'; exit 1; }
ref fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.17:refs/tags/v0.4.17
[[ $(ref cat-file -t refs/tags/v0.4.17) == tag ]]
[[ $(ref rev-parse origin/main) == "$release" && $(ref rev-parse 'v0.4.17^{commit}') == "$release" ]]
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]]
node=/usr/local/bin/node
home=$(getent passwd proboxai | cut -d: -f6)
envs=(--env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env)
runtime() { api env -i HOME="$home" PATH="$PATH" "$node" "${envs[@]}" "$@"; }
verify() {
  [[ $(cat "$state/current/.deployment-commit") == "$release" ]]
  for base in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --max-time 30 "$base/api/v1/health/ready" | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --retry 2 --connect-timeout 10 --max-time 100 "$base/api/v1/docs-json" | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.4.17" and "post" in x["paths"]["/api/v1/projects/{projectId}/employee/messages"] and {"plannerModel","workerModel"} <= set(x["components"]["schemas"]["EmployeeSettingsDto"]["properties"])'
  done
  echo "Verified v0.4.17 employee model release $release locally and publicly."
  cd "$state/current"
  echo "Checking agent model configuration. Provider failures below do not roll back the healthy API."
  runtime scripts/check-employee-models.mjs
  if [[ $probe == --live ]]; then
    runtime scripts/check-employee-models.mjs --live
  fi
}
if [[ $(cat "$previous/.deployment-commit") == "$release" ]]; then verify; exit 0; fi
[[ $(cat "$previous/.deployment-commit") == d22baa3033c8e74c4d348173889b4e08f154c0b2 ]] || { echo "Expected v0.4.16 before migration" >&2; exit 1; }
[[ -z $(ref status --porcelain) ]]
stage=$(api mktemp -d "$state/employee-models-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" | api tar -x -C "$stage"
# Use the already-installed compatible Prisma CLI. The service stays online during migration.
cmp "$previous/pnpm-lock.yaml" "$stage/pnpm-lock.yaml"
cd "$previous"
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/employee-models.XXXXXXXX)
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
app2_pg_backup "$backup"
echo "Database backup: $backup/database.dump"
cli="$previous/node_modules/prisma/build/index.js"
runtime - "$stage/prisma/migrations" <<'JS'
const {PrismaClient}=require("@prisma/client"),{readdirSync}=require("node:fs");
const db=new PrismaClient();
(async()=>{const rows=await db.$queryRawUnsafe('SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"');
const applied=new Set(rows.filter(r=>r.finished_at&&!r.rolled_back_at).map(r=>r.migration_name));
const expected=new Set(readdirSync(process.argv[2],{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name));
if(rows.some(r=>!r.finished_at&&!r.rolled_back_at)||[...applied].some(x=>!expected.has(x))||[...expected].some(x=>!applied.has(x)&&x!=="20261212010000_employee_model_routes"))throw Error("Resolve unrelated migration history before this rollout");
})().catch(err=>{console.error(err.message);process.exitCode=1}).finally(()=>db.$disconnect());
JS
runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
api bash -eu -o pipefail -c 'source /srv/proboxai/operator/config.sh; PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 bash "$2/deploy.sh" restart' _ "$release" "$stage"
verify
