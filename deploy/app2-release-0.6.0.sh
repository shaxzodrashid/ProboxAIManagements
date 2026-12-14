#!/usr/bin/env bash
# App2 root console, v0.5.1 to v0.6.0. Video worker and additive ledger migration.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full commit for v0.6.0}
[[ $# == 1 && $(id -u) == 0 && $release =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and a pinned commit."
base=da5862e66d7d89b021eae470aebfb727bfffb378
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

ref fetch origin refs/tags/v0.6.0:refs/tags/v0.6.0
[[ $(ref cat-file -t refs/tags/v0.6.0) == tag && $(ref rev-parse 'refs/tags/v0.6.0^{commit}') == "$release" && $(ref rev-parse "$release^") == "$base" ]] || fail "Wrong release or base."
verify() {
  local url
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --retry 2 --connect-timeout 10 --max-time 100 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.6.0" and "put" in x["paths"]["/api/v1/projects/{projectId}/plugins/video/policy"]'
    echo "Health, v0.6.0 and Video policy route verified at $url"
  done
  cd "$state/current"
  runtime scripts/inspect-employee-rollout.mjs ready
  if [[ $(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED === "true" ? "yes" : "no"') == yes ]]; then
    api "$node" scripts/verify-browser-catalog-gateway.mjs http://127.0.0.1:3000 0.6.0
  fi
  echo "Verified v0.6.0 $release. Provider billing and real Session execution were not probed."
}

cd "$state/current"
before=$(cat .deployment-commit)
if [[ $before == "$release" ]]; then verify; exit 0; fi
[[ $before == "$base" ]] || fail "Expected v0.5.1 on app2."
runtime scripts/inspect-employee-rollout.mjs ready
runtime scripts/inspect-employee-rollout.mjs idle
runtime -e 'if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both") throw Error("Coordinate separate workers first")'
[[ -z $(ref status --porcelain) ]] || fail "Dirty backend checkout."
previous=$(readlink -e "$state/current")
stage=$(api mktemp -d "$state/video-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" | api tar -x -C "$stage"
cmp "$previous/pnpm-lock.yaml" "$stage/pnpm-lock.yaml"
api ln -s "$previous/node_modules" "$stage/node_modules"
socket=unix:///run/user/$(id -u proboxai)/docker.sock
worker() { api env -u DOCKER_CONTEXT HOME="$home" DOCKER_HOST="$socket" "$@"; }
worker docker info --format '{{json .SecurityOptions}}' | grep -q name=rootless
image=$(runtime -p 'process.env.PROBOXAI_PLUGIN_IMAGE')
[[ $image =~ ^sha256:[a-f0-9]{64}$ && $(runtime -p 'process.env.PROBOXAI_PLUGIN_DOCKER_HOST') == "$socket" ]]
plugin=f6f3e65c2e61fa98ae9d5fd1041e0653db162565
api git clone --no-checkout https://github.com/shaxzodrashid/VideoPlugin.git "$stage/video"
(umask 022; api git -C "$stage/video" checkout --detach "$plugin")
base_tag="probox-video-base:${image#sha256:}"
worker docker tag "$image" "$base_tag"
tag="probox-video:${plugin:0:12}-${release:0:12}"
worker docker buildx build --load --build-arg BASE_IMAGE="$base_tag" --build-context video="$stage/video" -t "$tag" "$stage/deploy/video"
candidate=$(worker docker image inspect "$tag" --format '{{.Id}}')
[[ $candidate =~ ^sha256:[a-f0-9]{64}$ ]]
worker docker pull postgres:18-alpine
(cd "$stage"; umask 022; worker env PROBOXAI_VIDEO_TEST_IMAGE="$candidate" "$node" -r ts-node/register/transpile-only scripts/smoke-video-broker.ts)
# Use the private PostgreSQL container address from the rootless broker.
dbip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' proboxai-postgres-1)
[[ $dbip =~ ^[0-9.]+\ $ ]] || fail "Expected one database network."
dbip=${dbip% }
worker docker run --rm --entrypoint /opt/video/.venv/bin/python "$candidate" -c 'import socket,sys; socket.create_connection((sys.argv[1],5432),5).close()' "$dbip"
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/video.XXXXXXXX)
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
if(rows.some(r=>!r.finished_at&&!r.rolled_back_at)||[...applied].some(x=>!expected.has(x))||[...expected].some(x=>!applied.has(x)&&x!=="20261212000000_video_plugin"))throw Error("Resolve unrelated migration history before this rollout");
})().catch(err=>{console.error(err.message);process.exitCode=1}).finally(()=>db.$disconnect());
JS
runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
db=$(runtime -p 'decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1))')
[[ $db =~ ^[a-zA-Z0-9_-]+$ ]]
envfile=/etc/proboxai/proboxai.env
cp -p "$envfile" "$backup/proboxai.env"
role=probox_video_$(openssl rand -hex 8)
password=$(openssl rand -hex 32)
pg() { docker exec -i proboxai-postgres-1 sh -ec 'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"' sh "$db"; }
pg <<SQL
BEGIN;
SET LOCAL log_statement='none';
CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '$password';
GRANT USAGE ON SCHEMA public TO $role;
GRANT SELECT, INSERT, UPDATE ON public.video_records TO $role;
COMMIT;
SQL
export PROBOXAI_VIDEO_DATABASE_URL="postgresql://$role:$password@$dbip:5432/$db?connect_timeout=8"
worker docker run --rm --env PROBOXAI_VIDEO_DATABASE_URL --entrypoint /opt/video/.venv/bin/python "$candidate" -c 'import os,psycopg
with psycopg.connect(os.environ["PROBOXAI_VIDEO_DATABASE_URL"]) as c:
 c.execute("select 1 from public.video_records limit 0")
 assert not c.execute("select has_table_privilege(current_user, %s, %s)",(chr(34)+"Project"+chr(34),"SELECT")).fetchone()[0]'
python3 - "$envfile" "$candidate" "$image" <<'PY'
import os,sys,pathlib,re,tempfile
p=pathlib.Path(sys.argv[1])
s=p.read_text()
assert not re.search(r"(?m)^\s*(?:export\s+)?PROBOXAI_VIDEO_(?:DATABASE_URL|NETWORK)\s*=",s), "Review existing Video settings first"
s,n=re.subn(r'(?m)^PROBOXAI_PLUGIN_IMAGE=["\x27]?'+sys.argv[3]+r'["\x27]?[ \t]*$',"PROBOXAI_PLUGIN_IMAGE="+sys.argv[2],s)
assert n==1
st=p.stat()
with tempfile.NamedTemporaryFile(dir=p.parent,mode="w",delete=False) as f:
 f.write(s.rstrip("\n")+"\nPROBOXAI_VIDEO_DATABASE_URL="+os.environ["PROBOXAI_VIDEO_DATABASE_URL"]+"\n")
 os.fchown(f.fileno(),st.st_uid,st.st_gid)
 os.fchmod(f.fileno(),st.st_mode & 0o770)
os.replace(f.name,p)
PY
unset password PROBOXAI_VIDEO_DATABASE_URL
restore_env() {
  if [[ $(cat "$state/current/.deployment-commit") == "$base" ]]; then
    cp -p "$backup/proboxai.env" "$envfile"
    echo "Restored prior environment. Video migration and dedicated role remain."
  fi
}
trap restore_env ERR
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  kit=$(mktemp -d)
  trap '\''rm -f -- "$kit/deploy.sh"; rmdir "$kit"'\'' EXIT
  git -C "$2" show "$1:deploy.sh" > "$kit/deploy.sh"
  PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 bash "$kit/deploy.sh" restart
' _ "$release" "$repo" "$state"
[[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail "Runtime selection does not match v0.6.0."
verify
