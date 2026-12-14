#!/usr/bin/env bash
# App2 root console, v0.5.1 to v0.6.1. Video worker and additive ledger migration.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full commit for v0.6.1}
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

ref fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.6.1:refs/tags/v0.6.1
[[ $(ref cat-file -t refs/tags/v0.6.1) == tag && $(ref rev-parse 'refs/tags/v0.6.1^{commit}') == "$release" &&
   $(ref rev-parse "$release^") == c38b51ed7f2ac0f99119ef2c39283af193c50a40 &&
   $(ref rev-parse "$release~2") == "$base" ]] || fail "Wrong release or base."
verify() {
  local url
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --retry 2 --connect-timeout 10 --max-time 100 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.6.1" and "put" in x["paths"]["/api/v1/projects/{projectId}/plugins/video/policy"]'
    echo "Health, v0.6.1 and Video policy route verified at $url"
  done
  cd "$state/current"
  runtime scripts/inspect-employee-rollout.mjs ready
  if [[ $(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED === "true" ? "yes" : "no"') == yes ]]; then
    api "$node" scripts/verify-browser-catalog-gateway.mjs http://127.0.0.1:3000 0.6.1
  fi
  echo "Verified v0.6.1 $release. Provider billing and real Session execution were not probed."
}

cd "$state/current"
before=$(cat .deployment-commit)
if [[ $before == "$release" ]]; then verify; exit 0; fi
[[ $before == "$base" ]] || fail "Expected v0.5.1 on app2."
[[ $(ref rev-parse origin/main) == "$release" && $(ref branch --show-current) == main ]] || fail "Expected the pinned release on main."
ref merge-base --is-ancestor HEAD "$release" || fail "Backend checkout diverged."
runtime -e 'if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both") throw Error("Coordinate separate workers first")'
[[ -z $(ref status --porcelain) ]] || fail "Dirty backend checkout."
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unknown release path."
stage=$(api mktemp -d "$state/video-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" | api tar -x -C "$stage"
cmp "$previous/pnpm-lock.yaml" "$stage/pnpm-lock.yaml"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"
# After an interrupted cutover, the additive Video migration can already be
# present. Run the same idle check against the matching migration directory.
inspect=scripts/inspect-employee-rollout.mjs
if [[ $(runtime -e 'const db=new (require("@prisma/client").PrismaClient)();
  db.$queryRawUnsafe("SELECT 1 FROM \"_prisma_migrations\" WHERE migration_name=$1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL","20261212000000_video_plugin")
    .then(rows=>console.log(rows.length)).finally(()=>db.$disconnect())') == 1 ]]; then
  inspect="$stage/$inspect"
fi
runtime "$inspect" ready
runtime "$inspect" idle
socket=unix:///run/user/$(id -u proboxai)/docker.sock
worker() { api env -i HOME="$home" PATH="$PATH" DOCKER_HOST="$socket" "$@"; }
worker docker info --format '{{json .SecurityOptions}}' | grep -q name=rootless
image=$(runtime -p 'process.env.PROBOXAI_PLUGIN_IMAGE')
[[ $image =~ ^sha256:[a-f0-9]{64}$ && $(runtime -p 'process.env.PROBOXAI_PLUGIN_DOCKER_HOST') == "$socket" ]]
editor=$(runtime -p 'process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER || ""')
[[ -z $editor || $editor == "$image" ]] || fail "Existing employee Image Editor pin differs from the plugin worker."
runtime -e 'if (process.env.PROBOXAI_VIDEO_DATABASE_URL || process.env.PROBOXAI_VIDEO_NETWORK) throw Error("Review existing Video settings first")'
plugin=f6f3e65c2e61fa98ae9d5fd1041e0653db162565
api git clone --no-checkout https://github.com/shaxzodrashid/VideoPlugin.git "$stage/video"
(umask 022; api git -C "$stage/video" checkout --detach "$plugin")
base_tag="probox-video-base:${image#sha256:}"
worker docker tag "$image" "$base_tag"
tag="probox-video:${plugin:0:12}-${release:0:12}"
echo "Building the combined Video worker on the rootless Docker daemon."
worker docker build --build-arg BASE_IMAGE="$base_tag" -f "$stage/deploy/video/Dockerfile" -t "$tag" "$stage/video"
candidate=$(worker docker image inspect "$tag" --format '{{.Id}}')
[[ $candidate =~ ^sha256:[a-f0-9]{64}$ && $(worker docker image inspect "$candidate" --format '{{.Config.User}}') == node ]]
worker docker pull postgres:18-alpine
(cd "$stage"; umask 022; worker env PROBOXAI_VIDEO_TEST_IMAGE="$candidate" "$node" -r ts-node/register/transpile-only scripts/smoke-video-broker.ts)
if [[ -n $editor ]]; then
  echo "Checking the existing employee Image Editor offline on the candidate."
  api env -i HOME="$home" PATH="$PATH" PROBOXAI_PLUGIN_IMAGE="$candidate" PROBOXAI_EMPLOYEE_IMAGE_WORKER="$candidate" \
    "$node" "${envs[@]}" scripts/check-employee-image.mjs
fi
# Use the private PostgreSQL container address from the rootless broker.
dbip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' proboxai-postgres-1)
[[ $dbip =~ ^[0-9.]+\ $ ]] || fail "Expected one database network."
dbip=${dbip% }
worker docker run --rm --entrypoint /opt/video/.venv/bin/python "$candidate" -c 'import socket,sys; socket.create_connection((sys.argv[1],5432),5).close()' "$dbip"
[[ $(readlink -e "$state/current") == "$previous" && $(ref ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || fail "Release changed while building."
runtime "$inspect" idle
envfile=/etc/proboxai/proboxai.env
[[ -f $envfile && ! -L $envfile ]] || fail "Expected the regular app2 service environment file."
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/video.XXXXXXXX)
cp -p "$envfile" "$backup/proboxai.env"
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
role=probox_video_$(openssl rand -hex 8)
password=$(openssl rand -hex 32)
pg() { docker exec -i proboxai-postgres-1 sh -ec 'exec psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "$1"' sh "$db"; }
pg <<SQL
BEGIN;
SET LOCAL log_statement='none';
CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '$password';
GRANT USAGE ON SCHEMA public TO $role;
GRANT SELECT, INSERT, UPDATE ON public.video_records TO $role;
COMMIT;
SQL
dsn="postgresql://$role:$password@$dbip:5432/$db?connect_timeout=8"
printf '%s' "$dsn" | worker docker run -i --rm --entrypoint /opt/video/.venv/bin/python "$candidate" -c 'import sys,psycopg
with psycopg.connect(sys.stdin.read()) as c:
 c.execute("select 1 from public.video_records limit 0")
 assert not c.execute("select has_table_privilege(current_user, %s, %s)",(chr(34)+"Project"+chr(34),"SELECT")).fetchone()[0]'
PROBOXAI_VIDEO_DATABASE_URL="$dsn" python3 -I - "$backup" "$image" "$candidate" "$editor" <<'PY'
import os,sys,pathlib,re
directory, old, new, editor = sys.argv[1:]
source = pathlib.Path(directory) / "proboxai.env"
if source.stat().st_mode & 0o007:
    sys.exit("STOP: environment file is not private")
s = source.read_text()
if re.search(r"(?m)^\s*(?:export\s+)?PROBOXAI_VIDEO_(?:DATABASE_URL|NETWORK)\s*=",s):
    sys.exit("STOP: review existing Video settings first")
names = ["PROBOXAI_PLUGIN_IMAGE"]
if editor:
    names.append("PROBOXAI_EMPLOYEE_IMAGE_WORKER")
for name in names:
    pattern = r'(?m)^[ \t]*(?:export[ \t]+)?'+name+r'=["\x27]?'+old+r'["\x27]?[ \t]*$'
    s,n = re.subn(pattern, name+"="+new, s)
    if n != 1:
        sys.exit("STOP: expected one matching "+name+" setting")
source.with_name("candidate.env").write_text(s.rstrip("\n")+"\nPROBOXAI_VIDEO_DATABASE_URL="+os.environ["PROBOXAI_VIDEO_DATABASE_URL"]+"\n")
PY
unset password dsn
replace_env() {
  local tmp
  tmp=$(mktemp /etc/proboxai/.video-env.XXXXXXXX)
  cp -p "$backup/proboxai.env" "$tmp"
  cat "$1" > "$tmp"
  mv -Tf "$tmp" "$envfile"
}
finish() {
  local code=$?
  trap - EXIT INT TERM
  if (( code != 0 )) && [[ $(cat "$state/current/.deployment-commit") == "$base" ]] && cmp -s "$backup/candidate.env" "$envfile"; then
    replace_env "$backup/proboxai.env"
    echo "Restored the previous on-disk environment. Video migration and dedicated role remain." >&2
  fi
  api rm -rf -- "$stage"
  exit "$code"
}
cmp -s "$backup/proboxai.env" "$envfile" || fail "Environment changed during preparation."
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
replace_env "$backup/candidate.env"
runtime -e 'const e=process.env;
  if (e.PROBOXAI_PLUGIN_IMAGE!==process.argv[1] || (e.PROBOXAI_EMPLOYEE_IMAGE_WORKER||"")!==process.argv[2] ||
      new URL(e.PROBOXAI_VIDEO_DATABASE_URL).username!==process.argv[3]) throw Error("Worker configuration mismatch")' \
  "$candidate" "${editor:+$candidate}" "$role"
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  kit=$(mktemp -d)
  trap '\''rm -f -- "$kit/deploy.sh"; rmdir "$kit"'\'' EXIT
  git -C "$2" show "$1:deploy.sh" > "$kit/deploy.sh"
  PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 bash "$kit/deploy.sh" restart
' _ "$release" "$repo" "$state"
[[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail "Runtime selection does not match v0.6.1."
verify
