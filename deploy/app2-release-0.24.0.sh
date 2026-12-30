#!/usr/bin/env bash
# Run as root on app2. Preserve the selected Session CLI and existing worker configuration.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.24.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.24.0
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
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.24.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
baseline=57fdd357c6b514239f18029286af471baa9ea752
[[ $before == "$baseline" || $before == "$release" ]] || fail "Expected v0.23.0 or this release, found $before"
[[ $(ref rev-parse "$release^") == "$baseline" ]] || fail "Unexpected release parent"
ref diff --quiet "$baseline" "$release" -- prisma pnpm-lock.yaml deploy/plugin-worker.Dockerfile deploy/video/Dockerfile ||
  fail "Unexpected database, dependency or worker change"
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

verify_posters() {
  runtime - <<'NODE'
const {spawnSync} = require("node:child_process");
const ffmpeg = process.env.PROBOXAI_THUMBNAIL_FFMPEG || "ffmpeg";
const result = spawnSync(ffmpeg, ["-nostdin", "-loglevel", "error", "-f", "lavfi",
    "-i", "color=size=32x32", "-frames:v", "1", "-c:v", "libwebp", "-threads", "1",
    "-f", "image2pipe", "pipe:1"], {timeout:10000, maxBuffer:393216, env:{PATH:process.env.PATH}});
if (result.status !== 0 || result.stdout?.toString("ascii", 8, 12) !== "WEBP")
  throw Error("Install FFmpeg with libwebp on the API host or check PROBOXAI_THUMBNAIL_FFMPEG");
console.log("Verified WebP poster encoding as the API user");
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

verify_listener() {
  runtime - <<'NODE'
const db = new (require("@prisma/client").PrismaClient)();
async function check() {
  const [listeners] = await db.$queryRaw`
    SELECT count(*) AS n FROM pg_stat_activity
    WHERE datname=current_database() AND application_name='probox-employee-wakeup'`;
  if (listeners.n !== 1n) throw Error("Expected one embedded worker listener");
}
check().finally(() => db.$disconnect());
NODE
}

cd "$previous"
verify_posters
verify_worker
verify_listener
verify_redis
df -Ph /srv/proboxai
if [[ $before != "$release" ]]; then
  stage=$(api mktemp -d "$state/release-0240.XXXXXXXX")
  trap 'api rm -rf -- "$stage"' EXIT
  ref archive "$release" deploy.sh | api tar -x -C "$stage"
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  # The pinned deployer checks the candidate and both plugins with the API still online.
  # shellcheck disable=SC2016
  api bash -euo pipefail -c '
    source /srv/proboxai/operator/config.sh
    [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
    export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
    export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
    export PROBOX_DEPLOY_VERIFY_MEDIA_INPUTS=1 PROBOX_DEPLOY_SCHEMA_WINDOW=0
    exec bash "$5/deploy.sh" restart
  ' _ "$release" "$repo" "$state" "$bundle" "$stage"
else
  echo "Release already active. Checking both media workers without restarting."
  runtime scripts/verify-media-inputs.mjs
fi

cd "$state/current"
[[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] ||
  fail "Unexpected active API or CLI"
verify_service "$(pwd -P)"
verify_worker
verify_listener
verify_redis
runtime scripts/inspect-employee-rollout.mjs ready
runtime scripts/check-employee-models.mjs
runtime - <<'NODE'
  const db = new (require("@prisma/client").PrismaClient)();
  const {EmployeeModelCatalog}=require("./dist/employees/employee-model-catalog");
  EmployeeModelCatalog.load(db).then(catalog=>{
    if (!catalog.resolve().planner) throw Error("No available primary model in the production catalog");
  }).finally(()=>db.$disconnect());
NODE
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
      if(doc.info?.version!=="0.24.0") throw Error("Unexpected API version");
      const agent = doc.paths["/api/v1/projects/{projectId}/employee"]?.get;
      const locale = doc.paths["/api/v1/users/me/locale"]?.put;
      const languages = doc.components.schemas.PutSelfLocaleDto?.properties?.locale?.enum;
      if (!locale?.responses?.["204"] || !["en","ru","uz"].every(lang => languages?.includes(lang)))
        throw Error("Missing language preference contract");
      const memory = doc.paths["/api/v1/projects/{projectId}/employee/memories/{id}"]?.put;
      const fields = memory?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
      if (!JSON.stringify(agent ?? {}).includes("\"pluginConnections\"") ||
          fields?.agentAuthored?.type !== "boolean" || !fields?.category?.enum?.includes("lesson"))
        throw Error("Missing plugin or personal memory contract");
      for (const route of ["employee/attachments", "library/revisions"]) {
        const preview = doc.paths["/api/v1/projects/{projectId}/" + route + "/{id}/thumbnail"]?.get;
        if (preview?.responses?.["200"]?.content?.["image/webp"]?.schema?.format !== "binary")
          throw Error("Missing WebP thumbnail route for " + route);
      }
      const event=doc.components?.schemas?.PersistedSessionEventDto?.properties?.data?.properties;
      if (event?.startupRetryAt?.format !== "date-time" || event?.startupRetries?.maximum !== 2 ||
          !event?.code?.description?.includes("MEDIA_WORKER_PROCESS_LIMIT") ||
          !event?.code?.description?.includes("INPUT_PERMISSION_DENIED") ||
          !event?.code?.description?.includes("SESSION_OUTPUT_MISSING") ||
          !event?.code?.description?.includes("CHECKPOINT_UNAVAILABLE_RESTART_FROM_PINNED_INPUTS") ||
          event?.stage?.type !== "string")
        throw Error("Missing managed media error contract");
    '
  echo "Verified readiness, API version and project agent routes at $url"
done
echo "APP2 OK: API 0.24.0 at $release, media inputs verified, both worker lanes, Redis and Session CLI 0.179.0 at $bundle"
