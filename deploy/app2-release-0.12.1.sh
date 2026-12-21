#!/usr/bin/env bash
# Run on app2 as root with the independently verified backend commit.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.12.1 commit"
release=$1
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
exec 9>/run/lock/proboxai-codex-overnight.lock
flock -n 9 || fail "A CLI rollout is already running"
tag=refs/tags/v0.12.1
ref fetch --quiet origin refs/heads/main:refs/remotes/origin/main "$tag:$tag"
[[ $(ref cat-file -t "$tag") == tag && $(ref rev-parse "$tag^{commit}") == "$release" &&
   $(ref rev-parse origin/main) == "$release" ]] || fail "Unexpected API release"
[[ $(ref branch --show-current) = main && -z $(ref status --porcelain) ]] || fail "Preserve API checkout changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
before=$(cat "$state/current/.deployment-commit")
case $before in
  f115eb5a53faddcb5e4d82f4c91269dfe80ad302|1ede4d1b8c3c86b9e0b7ca08b801379b8205de53|a0525edc6e919f0036b39e85f3d50af7671bd117|c33daf3e8ec9ef4a4d47469bb4a83b63dc6c22df|"$release") ;;
  *) fail "Expected API 0.9.1, 0.10.0, 0.11.0, 0.12.0 or this release, found $before" ;;
esac
systemctl is-active --quiet proboxai.service || fail "API is not running"
base=/srv/proboxai-codex-releases
bundle=$base/0.179.0-$fork

verify() {
  local url browser code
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
if [[ $before == "$release" ]]; then verify; exit 0; fi

cd "$state/current"
previous=$(pwd -P)
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
runtime -e '
  if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
    throw Error("Separate employee consumers must be drained and upgraded together");
'
stage=$(api mktemp -d "$state/cli-stage.XXXXXXXX")
build_stage=
cleanup() {
  if [[ -n $build_stage ]]; then rm -rf -- "$build_stage"; fi
  api rm -rf -- "$stage"
}
trap cleanup EXIT
ref archive "$release" deploy.sh prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
api ln -s "$previous/node_modules" "$stage/node_modules"
api ln -s "$previous/dist" "$stage/dist"

# Reuse the completed 0.11.0 build, or join its pinned Docker job.
work=/srv/proboxai-codex-build/$fork/work
archive=codex-0.179.0-${fork:0:12}-static.tar.gz
if [[ ! -f $work/$archive || ! -f $work/SHA256SUMS ]]; then
  # Reuse the service user's GitHub transport and credential helper for the private fork.
  remote=$(ref remote get-url origin)
  remote=${remote/ProboxAIManagements/ProboxAI}
  remote=${PROBOX_CLI_REMOTE:-$remote}
  [[ $remote == *ProboxAI.git || $remote == */ProboxAI || $remote == /* ]] || fail "Supply PROBOX_CLI_REMOTE for this host"
  echo "Fetching codex/proboxai at $fork"
  api git init --bare -q "$stage/fork.git"
  api git -C "$stage/fork.git" fetch --no-tags --depth=1 "$remote" "$fork" || fail "CLI fetch failed. Check proboxai read access or set PROBOX_CLI_REMOTE to the local bare clone."
  [[ $(api git -C "$stage/fork.git" rev-parse --verify 'FETCH_HEAD^{commit}') == "$fork" ]] || fail "Unexpected CLI commit"

  # Only Git objects cross the user boundary. Do not run root Git or shell
  # commands against a repository or working tree owned by the service account.
  build_stage=$(mktemp -d /srv/proboxai-cli-build.XXXXXXXX)
  source_repo=$build_stage/source
  git init -q "$source_repo"
  api git -C "$stage/fork.git" pack-objects --stdout --revs <<<"$fork" |
    git -C "$source_repo" index-pack --stdin >/dev/null
  printf '%s\n' "$fork" > "$source_repo/.git/shallow"
  git -C "$source_repo" fsck --full --no-reflogs "$fork"
  git -C "$source_repo" checkout -q --detach "$fork"
  [[ $(git -C "$source_repo" rev-parse HEAD) == "$fork" ]] || fail "Unexpected CLI checkout"
  echo "Verified isolated CLI checkout at $fork"
  bash "$source_repo/scripts/build_app2_candidate.sh" "$build_stage"
fi
(cd "$work" && [[ $(awk '{print $2}' SHA256SUMS) == "$archive" ]] && sha256sum -c SHA256SUMS) || fail "Invalid CLI archive"
if [[ ! -d $base ]]; then install -d -m 0755 "$base"; fi
[[ $(stat -c %u "$base") = 0 && ! -L $base ]] || fail "Expected root-owned CLI releases"
if [[ ! -e $bundle ]]; then
  tmp=$(mktemp -d "$base/.stage.XXXXXXXX")
  tar xzf "$work/$archive" --no-same-owner -C "$tmp"
  cp "$work/SHA256SUMS" "$tmp/.archive-sha256"
  chmod -R a+rX,go-w "$tmp"
  mv -T "$tmp" "$bundle"
fi
[[ ! -L $bundle && $(stat -c %u "$bundle") == 0 ]] || fail "Expected a root-owned CLI package"
cmp "$bundle/.archive-sha256" "$work/SHA256SUMS"
tar xOzf "$work/$archive" bin/codex | cmp - "$bundle/bin/codex"
[[ $(api "$bundle/bin/codex" --version) = "codex-cli 0.179.0" ]] || fail "Unexpected package"
# Exercise the configured launcher and the rootless project worker without keys or a model call.
runtime - "$bundle" <<'NODE'
const {execFileSync}=require("node:child_process");
const root=process.argv[2];
const {PATH,HOME,DOCKER_HOST,XDG_RUNTIME_DIR,PROBOXAI_PLUGIN_IMAGE:image,PROBOXAI_BIN}=process.env;
function verify(bin,args,environment) {
  const out=execFileSync(bin,args,{encoding:"utf8",timeout:60000,env:environment});
  if (out.trim()!=="codex-cli 0.179.0") throw Error("Launcher did not select the new CLI");
}
verify(PROBOXAI_BIN || "proboxai",["--version"],{PATH,HOME,PROBOXAI_CODEX_BIN:root+"/bin/codex"});
if(image) verify("docker",["run","--rm","--pull=never","--network=none","--read-only","--cap-drop=ALL",
  "--security-opt=no-new-privileges","--tmpfs","/tmp:rw,nosuid,nodev","--mount",
  "type=bind,source="+root+",target=/opt/proboxai/codex,readonly",
  "--entrypoint","/opt/proboxai/codex/bin/codex",image,"--version"],{PATH,HOME,DOCKER_HOST,XDG_RUNTIME_DIR});
NODE
exec 8>/run/lock/proboxai-app2-cutover.lock
flock -n 8 || fail "Another app2 cutover is running"
[[ $(cat "$state/current/.deployment-commit") == "$before" &&
   $(ref ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || fail "API changed during CLI build"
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
systemctl is-active --quiet proboxai.service || fail "API stopped during CLI build"
cli="$previous/node_modules/prisma/build/index.js"
pending=$(preflight)
echo "Pending migrations: $pending"
if [[ $pending != none ]]; then
  install -d -m 0700 /var/backups/proboxai-rollouts
  backup=$(mktemp -d /var/backups/proboxai-rollouts/agents.XXXXXXXX)
  app2_pg_backup "$backup"
  echo "Verified database backup: $backup/database.dump"
  recheck=$(preflight)
  [[ $recheck == "$pending" ]] || fail "Preflight changed during backup"
  runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
fi
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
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
