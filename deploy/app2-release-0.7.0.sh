#!/usr/bin/env bash
# App2 root console. Context runs on the existing worker. Only the employee schema changes.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full commit for v0.7.0}
[[ $# == 1 && $(id -u) == 0 && $release =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and a pinned commit."
base=36fb953d3e9175127787b1e63e9acdac6b74340b
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
node=/usr/local/bin/node
home=$(getent passwd proboxai | cut -d: -f6)
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
envs=(--env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env)
runtime() { api env -i HOME="$home" PATH="$PATH" "$node" "${envs[@]}" "$@"; }
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || { echo 'Another app2 cutover is running'; exit 1; }

tag=refs/tags/v0.7.0
[[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
   $(ref rev-parse "$release^") == "$base" ]] || fail "Wrong release or base."
migration=20261215090000_employee_attachments_and_calendar
[[ $(ref diff --name-only "$base" "$release" -- prisma/migrations) == "prisma/migrations/$migration/migration.sql" ]] ||
  fail "Unexpected migrations."
cd "$state/current"
before=$(cat .deployment-commit)
[[ $before == "$base" || $before == "$release" ]] || fail "Expected v0.6.4 or this release."
systemctl is-active --quiet proboxai.service || fail "Backend is not running."
runtime -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw Error("Upgrade Node for PDF support first");
  if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both" || process.env.PROBOXAI_EMPLOYEE_WORKER === "off")
    throw Error("Coordinate separate employee consumers first");
'
socket=unix:///run/user/$(id -u proboxai)/docker.sock
engine() { api env -i HOME="$home" PATH="$PATH" DOCKER_HOST="$socket" docker "$@"; }
engine info --format '{{json .SecurityOptions}}' | grep -q name=rootless || fail "Expected rootless Docker."
worker_image=$(runtime -p 'process.env.PROBOXAI_PLUGIN_IMAGE')
[[ $worker_image =~ ^sha256:[a-f0-9]{64}$ && $(runtime -p 'process.env.PROBOXAI_PLUGIN_DOCKER_HOST') == "$socket" ]] ||
  fail "Unexpected plugin worker settings."

# Verify marketplace discovery with an empty profile. No project login, socket or provider.
smoke() {
  local bundle="$1/deploy/proboxai-context" target=/opt/probox/marketplaces/proboxai
  local -a args=(run --rm -i --pull=never --network none --read-only --cap-drop=ALL
    --security-opt=no-new-privileges --tmpfs "/tmp:rw,nosuid,nodev,mode=1777"
    --tmpfs "/profile/.codex:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700"
    -e HOME=/profile -e CODEX_HOME=/profile/.codex --workdir /tmp
    --mount "type=bind,source=$bundle,target=$target,readonly")
  engine "${args[@]}" --entrypoint codex "$worker_image" plugin list --available --json \
    -c 'marketplaces.proboxai-local.source_type="local"' -c "marketplaces.proboxai-local.source=\"$target\"" |
    "$node" -e 'const x=JSON.parse(require("fs").readFileSync(0,"utf8"));
      if(!x.available.some(p=>p.pluginId==="proboxai@proboxai-local")) throw Error("Context missing from marketplace")'
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' |
    engine "${args[@]}" --entrypoint node "$worker_image" "$target/server.mjs" |
    "$node" -e 'const [hello,list]=require("fs").readFileSync(0,"utf8").trim().split("\n").map(s=>JSON.parse(s).result);
      if(hello.serverInfo.version!=="1.0.0" || list.tools.map(t=>t.name).sort().join()!=="overview,read,search,timeline" ||
        !list.tools.every(t=>t.annotations.readOnlyHint===true)) throw Error("Unexpected Context inventory")'
  echo "ProboxAI Context 1.0.0 available with four read-only tools."
}
verify() {
  local url
  cd "$state/current"
  [[ $(cat .deployment-commit) == "$release" ]] || fail "Unexpected selected release."
  runtime scripts/inspect-employee-rollout.mjs ready
  smoke "$(pwd -P)"
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 3 --connect-timeout 10 --max-time 45 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --compressed --retry 2 --connect-timeout 10 --max-time 180 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.7.0"; p=x["paths"]["/api/v1/projects/{projectId}/employee/attachments/{id}"]; assert "get" in p and "delete" in p'
    echo "Healthy v0.7.0 and employee attachment routes at $url"
  done
  echo "APP2_070=passed CONTEXT_DISCOVERY=passed backend=$release"
}
if [[ $before == "$release" ]]; then verify; exit 0; fi
[[ $(ref rev-parse origin/main) == "$release" && $(ref branch --show-current) == main &&
   -z $(ref status --porcelain) ]] || fail "Expected clean backend main and the pinned release."
ref merge-base --is-ancestor HEAD "$release" || fail "Backend checkout diverged."
previous=$(pwd -P)
[[ $previous == "$state/releases/"* ]] || fail "Unknown release path."
stage=$(api mktemp -d "$state/context-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" deploy.sh deploy/proboxai-context prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
api chmod -R a+rX -- "$stage/deploy/proboxai-context"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"
smoke "$stage"

# A retry after a successful additive migration must use the new migration list.
inspect=scripts/inspect-employee-rollout.mjs
applied=$(runtime -e 'const db=new (require("@prisma/client").PrismaClient)();
  db.$queryRawUnsafe("SELECT 1 FROM \"_prisma_migrations\" WHERE migration_name=$1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL",process.argv[1])
    .then(rows=>console.log(rows.length)).finally(()=>db.$disconnect())' "$migration")
[[ $applied == 0 || $applied == 1 ]] || fail "Unexpected migration state."
if [[ $applied == 1 ]]; then inspect="$stage/$inspect"; fi
runtime "$inspect" ready
runtime "$inspect" idle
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

cli="$previous/node_modules/prisma/build/index.js"
if [[ $applied == 0 ]]; then
  install -d -m 0700 /var/backups/proboxai-rollouts
  backup=$(mktemp -d /var/backups/proboxai-rollouts/context.XXXXXXXX)
  app2_pg_backup "$backup"
  echo "Verified database backup: $backup/database.dump"
  [[ $(cat "$state/current/.deployment-commit") == "$base" &&
     $(ref ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || fail "Release changed during preflight."
  runtime "$inspect" idle
  runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
fi
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
runtime "$stage/scripts/inspect-employee-rollout.mjs" ready
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
  bash "$4/deploy.sh" restart
' _ "$release" "$repo" "$state" "$stage"
verify
