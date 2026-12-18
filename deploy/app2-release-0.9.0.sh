#!/usr/bin/env bash
# App2 root console. Upgrade v0.8.2 to the live employee inbox release.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full commit for v0.9.0}
[[ $# == 1 && $(id -u) == 0 && $release =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and a pinned commit."
base=c97c5f477b252e95f86dcbba0a414364ac35d173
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

tag=refs/tags/v0.9.0
[[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
   $(ref rev-parse "$release^") == "$base" ]] || fail "Wrong release or base."
migration=20261217180000_employee_inbox_updates
[[ $(ref diff --name-only "$base" "$release" -- prisma/migrations) == "prisma/migrations/$migration/migration.sql" ]] ||
  fail "Unexpected migrations."
cd "$state/current"
before=$(cat .deployment-commit)
[[ $before == "$base" || $before == "$release" ]] || fail "Expected v0.8.2 or this release."
systemctl is-active --quiet proboxai.service || fail "Backend is not running."
runtime -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw Error("Upgrade Node for PDF support first");
  if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both" || process.env.PROBOXAI_EMPLOYEE_WORKER === "off")
    throw Error("Coordinate separate employee consumers first");
'
origin=$(runtime -p '(process.env.BROWSER_SESSION_ORIGINS?.trim() || process.env.BROWSER_SESSION_ORIGIN || "").split(",")[0].trim()')
[[ $(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED') == true && $origin == https://* ]] ||
  fail "Check the browser session configuration and allowed HTTPS origins."
wss=wss://agent.probox.uz
configured=$(runtime -p 'process.env.BROWSER_EMPLOYEE_SOCKET_ORIGIN?.trim() || ""')
[[ -z $configured || $configured == "$wss" ]] || fail "Review the existing WebSocket origin."

verify_socket() {
  # Exercise the actual upgrade and the first-frame guard without a login.
  api "$node" -e '
    const socket = new (require("ws"))(process.argv[1]+"/api/v1/browser/employee/socket", {
      origin: process.argv[2], handshakeTimeout: 10000
    });
    const timer = setTimeout(() => process.exit(1), 15000);
    socket.once("error", err => { console.error(err.message); process.exit(1); });
    socket.once("open", () => socket.send("invalid"));
    socket.once("close", code => { clearTimeout(timer); process.exitCode = code === 1008 ? 0 : 1; });
  ' "$1" "$origin"
}
verify() {
  local url
  cd "$state/current"
  [[ $(cat .deployment-commit) == "$release" ]] || fail "Unexpected selected release."
  runtime scripts/inspect-employee-rollout.mjs ready
  [[ $(runtime -p 'process.env.BROWSER_EMPLOYEE_SOCKET_ORIGIN') == "$wss" ]] || fail "Check the configured WSS origin."
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 3 --connect-timeout 10 --max-time 45 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --compressed --retry 2 --connect-timeout 10 --max-time 180 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.9.0"; p=x["paths"]["/api/v1/browser/projects/{projectId}/employee/socket-ticket"]; assert "post" in p'
    echo "Healthy v0.9.0 and inbox ticket route at $url"
  done
  verify_socket ws://127.0.0.1:3000 || fail "Check the local inbox listener and browser origin."
  verify_socket "$wss" || fail "Backend upgraded. Check public WebSocket forwarding and rerun for verification."
  echo "APP2_090=passed WEBSOCKET=passed backend=$release"
}
if [[ $before == "$release" ]]; then verify; exit 0; fi
[[ $(ref rev-parse origin/main) == "$release" && $(ref branch --show-current) == main &&
   -z $(ref status --porcelain) ]] || fail "Expected clean backend main and the pinned release."
ref merge-base --is-ancestor HEAD "$release" || fail "Backend checkout diverged."
previous=$(pwd -P)
[[ $previous == "$state/releases/"* ]] || fail "Unknown release path."
stage=$(api mktemp -d "$state/inbox-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" deploy.sh prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"

# A retry after a successful additive migration must use the new migration list.
inspect=scripts/inspect-employee-rollout.mjs
applied=$(runtime -e 'const db=new (require("@prisma/client").PrismaClient)();
  db.$queryRawUnsafe("SELECT 1 FROM \"_prisma_migrations\" WHERE migration_name=$1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL",process.argv[1])
    .then(rows=>console.log(rows.length)).finally(()=>db.$disconnect())' "$migration")
[[ $applied == 0 || $applied == 1 ]] || fail "Unexpected migration state."
if [[ $applied == 1 ]]; then inspect="$stage/$inspect"; fi
runtime "$inspect" ready
runtime "$inspect" idle
# Only add the new key. Preserve the allowlist and every other environment setting.
if [[ -z $configured ]]; then
  file=/etc/proboxai/proboxai.env
  [[ -f $file && ! -L $file ]] || fail "Unexpected service environment file."
  settings=$(mktemp -d /etc/proboxai/.inbox-backup.XXXXXXXX)
  cp -p "$file" "$settings/original"
  cp -p "$file" "$settings/candidate"
  python3 -I - "$settings/candidate" "$wss" <<'PYENV'
from pathlib import Path
import re, sys
path = Path(sys.argv[1])
data = path.read_bytes()
key = b'BROWSER_EMPLOYEE_SOCKET_ORIGIN'
pattern = rb'(?m)^[ \t]*(?:export[ \t]+)?' + key + rb'[ \t]*=[^\r\n]*'
matches = re.findall(pattern, data)
if len(matches) > 1 or (matches and matches[0].split(b'=', 1)[1].strip() not in (b'', b'""', b"''")):
    raise SystemExit('Review existing socket origin settings first.')
value = key + b'=' + sys.argv[2].encode()
path.write_bytes(re.sub(pattern, value, data) if matches else data + b'\n' + value + b'\n')
PYENV
  cmp -s "$file" "$settings/original" || fail "Service environment changed during preparation."
  mv "$settings/candidate" "$file"
  echo "Private environment backup: $settings/original"
  if [[ $(runtime -p 'process.env.BROWSER_EMPLOYEE_SOCKET_ORIGIN') != "$wss" ]]; then
    cp -p "$settings/original" "$settings/restore"
    mv "$settings/restore" "$file"
    fail "Check for a conflicting WebSocket setting in another environment file."
  fi
fi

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
  backup=$(mktemp -d /var/backups/proboxai-rollouts/inbox.XXXXXXXX)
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
