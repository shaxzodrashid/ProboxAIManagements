#!/usr/bin/env bash
# Archive-only recovery for app2. Never fetch or recompile the private CLI.
# --check tests the package, launchers and available v0.12.1 test dependencies.
# --deploy also performs the pinned 0.12.1 rollout, with its original safety checks.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && ( $1 == --check || $1 == --deploy ) ]] || fail "Expected root and --check or --deploy"
mode=$1
release=2464162570e33d27ca0b6044491906bca72399a6
# The operator gate and its corrected fixture are separate from the API tag.
checks=96f1c5f32d418ea2a049ed14cc98c09d5427f91b
digest=8b148f1da02b766cf6fe9600c1472cde0e3c3553726084844383176fd59eabff
phase=initialization
progress() { phase=$1; printf '==> %s\n' "$phase" >&2; }
trap 'echo "STOP during $phase (line $LINENO, exit $?). No CLI rebuild was requested." >&2' ERR
fork=9b7255d0941f579890f03f9339a2fb57b03e5454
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
# Relay the service user's diagnostics through this unit on hosts with separate journals.
exec > >(cat) 2>&1
progress "Checking the selected API and deployment lock"
exec 9>/run/lock/proboxai-codex-overnight.lock
flock -n 9 || fail "A CLI rollout is already running"
tag=refs/tags/v0.12.1
if [[ $mode == --deploy ]]; then
  progress "Checking API v0.12.1 against origin/main and the annotated release tag"
  ref fetch --quiet origin refs/heads/main:refs/remotes/origin/main "$tag:$tag"
  [[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
     $(ref rev-parse origin/main) == "$release" ]] || fail "API main or tag changed. Review the new release first."
  [[ $(ref branch --show-current) = main && -z $(ref status --porcelain) ]] || fail "Preserve API checkout changes first"
  ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
fi
before=$(cat "$state/current/.deployment-commit")
case $before in
  f115eb5a53faddcb5e4d82f4c91269dfe80ad302|1ede4d1b8c3c86b9e0b7ca08b801379b8205de53|a0525edc6e919f0036b39e85f3d50af7671bd117|c33daf3e8ec9ef4a4d47469bb4a83b63dc6c22df|"$release") ;;
  *) fail "Expected API 0.9.1, 0.10.0, 0.11.0, 0.12.0 or this release, found $before" ;;
esac
systemctl is-active --quiet proboxai.service || fail "API is not running"
base=/srv/proboxai-codex-releases
# Keep previous CLI selections immutable. Both host and worker mount this one
# package, including the original archive's complete executable/resource tree.
bundle=$base/0.179.0-$fork-managed-v1

session_launcher() {
  cat <<'LAUNCHER'
#!/bin/sh
set -eu
# This build pins Persistent as "disabled" before managed catalog validation.
# Use the selected effort on each request and let Codex encode it afterwards.
if [ "${1-}" = app-server ] && [ -n "${CODEX_PROVIDER_CATALOG-}" ]; then
  provider=
  for arg do
    case "$arg" in model_provider=*) provider=${arg#model_provider=} ;; esac
  done
  case "$provider" in
    '"openai"'|openai) set -- "$@" -c features.reasoning_effort_override=false ;;
  esac
fi
exec "${0%/*}/../package/bin/codex" "$@"
LAUNCHER
}

verify() {
  local url browser code
  progress "Verifying the selected API, CLI, readiness and notification routes"
  cd "$state/current"
  [[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] || fail "Unexpected active API or CLI"
  runtime scripts/inspect-employee-rollout.mjs ready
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
        if(doc.info?.version!=="0.12.1" || !doc.paths[prefix+"employee/runs"]?.get ||
           !doc.paths[prefix+"article-submissions"]?.post || !doc.paths[alerts]?.get ||
           !["socket-ticket","displayed","read"].every(part=>doc.paths[alerts+"/"+part]?.post))
          throw Error("Unexpected version or routes");
      '
    if [[ $browser == true ]]; then
      code=$(curl -q -sS --connect-timeout 10 --max-time 30 -o /dev/null -w '%{http_code}' "$url/api/v1/browser/notifications")
      [[ $code == 401 ]] || fail "Expected an anonymous notifications request to return 401 at $url, got $code"
    fi
    echo "Verified API 0.12.1 and notification routes at $url"
  done
  echo "APP2 OK: API 0.12.1 at $release, Session CLI 0.179.0 at $fork"
}

progress "Reading the service environment and checking employee lanes"
cd "$state/current"
previous=$(pwd -P)
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
runtime -e '
  if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
    throw Error("Separate employee consumers must be drained and upgraded together");
'
stage=
tmp=
cleanup() {
  if [[ -n $tmp ]]; then rm -rf -- "$tmp"; fi
  if [[ -n $stage ]]; then api rm -rf -- "$stage"; fi
}
trap cleanup EXIT

progress "Verifying the completed Codex 0.179.0 archive (no compilation)"
work=/srv/proboxai-codex-build/$fork/work
archive=codex-0.179.0-${fork:0:12}-static.tar.gz
[[ -f $work/$archive && ! -L $work/$archive ]] || fail "Missing $work/$archive. Restore the completed archive before retrying."
printf '%s  %s\n' "$digest" "$work/$archive" | sha256sum -c - || fail "Archive differs from the completed build"
if [[ $mode == --deploy && ! -d $base ]]; then install -d -m 0755 "$base"; fi
if [[ -e $base || -L $base ]]; then
  [[ -d $base && ! -L $base && $(stat -c %u "$base") == 0 ]] || fail "Expected root-owned CLI releases"
fi
if [[ ! -e $bundle && ! -L $bundle ]]; then
  if [[ $mode == --check ]]; then
    tmp=$(mktemp -d /srv/proboxai-cli-check.XXXXXXXX)
  else
    tmp=$(mktemp -d "$base/.stage.XXXXXXXX")
  fi
  mkdir "$tmp/package" "$tmp/bin"
  tar xzf "$work/$archive" --no-same-owner -C "$tmp/package"
  session_launcher > "$tmp/bin/codex"
  chmod 0555 "$tmp/bin/codex"
  printf '%s  %s\n' "$digest" "$archive" > "$tmp/.archive-sha256"
  chmod -R a+rX,go-w "$tmp"
  if [[ $mode == --check ]]; then
    bundle=$tmp
  else
    mv -T "$tmp" "$bundle"
    tmp=
  fi
fi
[[ -d $bundle && ! -L $bundle && $(stat -c %u "$bundle") == 0 ]] || fail "Expected a root-owned CLI package"
printf '%s  %s\n' "$digest" "$archive" | cmp - "$bundle/.archive-sha256" || fail "Installed CLI receipt mismatch"
session_launcher | cmp - "$bundle/bin/codex" || fail "Managed Session launcher mismatch"
tar xOzf "$work/$archive" bin/codex | cmp - "$bundle/package/bin/codex" || fail "Installed CLI does not match the archive"
expected="codex-cli 0.179.0"
progress "Testing the packaged CLI as proboxai"
[[ $(api "$bundle/bin/codex" --version) == "$expected" ]] || fail "Packaged CLI did not report $expected"
progress "Testing the configured host launcher"
launcher=$(runtime -p 'process.env.PROBOXAI_BIN || "proboxai"')
host_version=$(api env -i PATH="$PATH" HOME="$home" PROBOXAI_CODEX_BIN="$bundle/bin/codex" "$launcher" --version) ||
  fail "Host launcher failed. Check PROBOXAI_BIN and access to the release directory."
[[ $host_version == "$expected" ]] || fail "PROBOXAI_BIN must honor PROBOXAI_CODEX_BIN and report $expected"

# Match PluginWorker.dockerEnvironment and the rootless daemon used on app2.
image=$(runtime -p 'process.env.PROBOXAI_PLUGIN_IMAGE || ""')
if [[ -n $image ]]; then
  progress "Checking the project worker's rootless Docker socket and image"
  uid=$(id -u proboxai)
  socket=$(runtime -p 'process.env.PROBOXAI_PLUGIN_DOCKER_HOST || (process.env.DOCKER_CONTEXT ? "" : process.env.DOCKER_HOST) || ""')
  [[ $socket == "unix:///run/user/$uid/docker.sock" ]] || fail "Check PROBOXAI_PLUGIN_DOCKER_HOST. Expected the proboxai rootless socket."
  [[ $image != -* ]] || fail "Invalid plugin image"
  worker() { api env -i HOME="$home" PATH="$PATH" XDG_RUNTIME_DIR="/run/user/$uid" DOCKER_HOST="$socket" docker "$@"; }
  security=$(worker info --format '{{json .SecurityOptions}}') || fail "Cannot query the worker Docker service"
  [[ $security == *name=rootless* ]] || fail "Expected the rootless Docker service"
  worker image inspect "$image" >/dev/null || fail "Configured plugin image missing on the rootless daemon"
  progress "Testing the CLI mounted read-only in the project worker"
  worker_version=$(worker run --rm --pull=never --network=none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
    --tmpfs /profile/.codex:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
    --env HOME=/profile --env CODEX_HOME=/profile/.codex --workdir /tmp \
    --mount "type=bind,source=$bundle,target=/opt/proboxai/codex,readonly" \
    --entrypoint /opt/proboxai/codex/bin/codex "$image" --version) || fail "Worker failed to launch the mounted CLI"
  [[ $worker_version == "$expected" ]] || fail "Unexpected worker CLI version"
else
  echo "No project worker image configured. Only the host launcher was checked."
fi
echo "CLI CHECK OK: $expected at $fork"
ref cat-file -e "$checks^{commit}" || fail "Fetch the full codex/app2-codex-resume branch before retrying"
stage=$(api mktemp -d "$state/cli-stage.XXXXXXXX")
# Catch CLI incompatibilities in seconds on a retry. Only borrow installed
# packages from a completed preparation of this exact API. Never activate it.
tested=no
for prior in "$state/releases/$release".*; do
  [[ -d $prior && ! -L $prior && -f $prior/.deployment-commit &&
     -f $prior/dist/main.js && -x $prior/node_modules/.bin/jest &&
     $(cat "$prior/.deployment-commit") == "$release" ]] || continue
  progress "Checking Astra audio and Persistent with the managed OpenAI launcher"
  smoke=$stage/astra
  api mkdir "$smoke"
  ref archive "$release" package.json tsconfig.json src deploy/proboxai-context | api tar -x -C "$smoke"
  ref archive "$checks" test/app-server-real.integration.spec.ts | api tar -x -C "$smoke"
  api ln -s "$prior/node_modules" "$smoke/node_modules"
  api bash -euo pipefail -c '
    source /srv/proboxai/operator/config.sh
    cd -- "$1"
    exec env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
      PROBOXAI_APP_SERVER_TEST_BIN="$2/bin/codex" \
      pnpm exec jest --runInBand --runTestsByPath test/app-server-real.integration.spec.ts \
      -t "Astra audio and persistent reasoning"
  ' _ "$smoke" "$bundle"
  echo "ASTRA CHECK OK: verified native WAV and Persistent against the packaged CLI"
  tested=yes
  break
done
if [[ $tested != yes ]]; then
  echo "No previously prepared 0.12.1 dependencies. The required Astra test runs during deployment."
fi
if [[ $mode == --check ]]; then exit 0; fi
if [[ $before == "$release" ]]; then verify; exit 0; fi
progress "Staging API 0.12.1 and checking the current release"
ref archive "$release" prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
ref archive "$checks" deploy.sh | api tar -x -C "$stage"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"
exec 8>/run/lock/proboxai-app2-cutover.lock
flock -n 8 || fail "Another app2 cutover is running"
[[ $(cat "$state/current/.deployment-commit") == "$before" &&
   $(ref ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || fail "API changed during verification"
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

# A retry may find some or all of the additive migrations already applied.
preflight() {
  runtime - "$stage/prisma/migrations" "$before" <<'NODE'
const {readdirSync}=require("node:fs");
const db=new (require("@prisma/client").PrismaClient)();
const allowed=["20261221140000_notifications"];
if(process.argv[3]!=="c33daf3e8ec9ef4a4d47469bb4a83b63dc6c22df")
  allowed.push("20261221093000_employee_activity_and_watches");
if(process.argv[3]==="f115eb5a53faddcb5e4d82f4c91269dfe80ad302")
  allowed.push("20261216090000_model_input_modalities","20261216120000_gemini_and_claude_input_policies");
const dirs=readdirSync(process.argv[2],{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name);
async function inspect() {
  const rows=await db.$queryRawUnsafe('SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE rolled_back_at IS NULL');
  const pending=dirs.filter(name=>!rows.some(r=>r.migration_name===name));
  if(rows.some(r=>!r.finished_at || !dirs.includes(r.migration_name)) ||
     pending.some(name=>!allowed.includes(name)) || allowed.some(name=>!dirs.includes(name)))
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
systemctl is-active --quiet proboxai.service || fail "API stopped during verification"
cli="$previous/node_modules/prisma/build/index.js"
progress "Checking pending migrations, active turns and employee leases"
pending=$(preflight)
echo "Pending migrations: $pending"
if [[ $pending != none ]]; then
  install -d -m 0700 /var/backups/proboxai-rollouts
  backup=$(mktemp -d /var/backups/proboxai-rollouts/agents.XXXXXXXX)
  progress "Backing up PostgreSQL and checking the restored data stream"
  app2_pg_backup "$backup"
  echo "Verified database backup: $backup/database.dump"
  recheck=$(preflight)
  [[ $recheck == "$pending" ]] || fail "Preflight changed during backup"
  progress "Applying the verified API migrations"
  runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
fi
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
runtime "$stage/scripts/inspect-employee-rollout.mjs" idle
# deploy.sh takes the same lock for preparation, activation and rollback.
flock -u 7
progress "Preparing, testing and activating API 0.12.1 with the existing CLI"
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
  export PROBOX_DEPLOY_CODEX_BUNDLE="$5"
  bash "$4/deploy.sh" restart
' _ "$release" "$repo" "$state" "$stage" "$bundle"
verify
