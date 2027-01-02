#!/usr/bin/env bash
# Linux/systemd operator CLI. Never applies database migrations or seeds.
set -Eeuo pipefail
umask 077

help() {
  cat <<'USAGE'
Usage: ./deploy.sh {help|status|logs|stop|resume|restart|deploy}
  stop      Stop only the backend; keep PostgreSQL/MinIO and releases.
  resume    Start the selected release and verify health; no Git/build/migration.
  restart   Fetch main, prepare/test a release, switch service and verify health.
  deploy    Same update pipeline, including first deployment of a stopped service.
  status    Show service state, selected release and source commit.
  logs      Show the last 100 service journal entries (operator access required).

Required: PROBOX_DEPLOY_STATE (absolute directory outside the source checkout),
          PROBOX_DEPLOY_ENV_FILE (one private absolute environment file), or
          PROBOX_DEPLOY_ENV_FILES (newline-separated files in systemd order).
Optional: PROBOX_DEPLOY_REPO (this script's checkout),
          PROBOX_DEPLOY_SERVICE=proboxai.service, PROBOX_DEPLOY_REMOTE=origin,
          PROBOX_DEPLOY_CODEX_BUNDLE (verified static package for host and worker Sessions),
          PROBOX_DEPLOY_EXPECTED_COMMIT (full commit required for this update),
          PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 (check turns and employee leases before and after stop),
          PROBOX_DEPLOY_VERIFY_MEDIA_INPUTS=1 (offline input and export check before service stop),
          PROBOX_DEPLOY_SCHEMA_WINDOW=1 (pinned operator restart, see Docs/deployment-cli.md),
          PROBOX_DEPLOY_NODE=/usr/bin/node, PROBOX_DEPLOY_USE_SUDO=0,
          PROBOX_DEPLOY_HEALTH_URL=http://127.0.0.1:3000/api/v1/health/ready,
          PROBOX_DEPLOY_HEALTH_TIMEOUT=120 (seconds; maximum 600).

Run as the systemd service user. Service WorkingDirectory must be STATE/current
and ExecStart must be NODE dist/main.js. Limited passwordless systemctl stop/start
may be used with USE_SUDO=1. See Docs/deployment-cli.md before first use.
Production update source is main only; dirty/divergent repositories and dev
prereleases are rejected. Pending/failed migrations require an explicit operator
procedure outside this CLI. Runtime rollback does not reverse database changes.
USAGE
}
command_name=${1:-help}
[[ $# -le 1 ]] || { help >&2; exit 2; }
case "$command_name" in help|-h|--help) help; exit 0 ;; status|logs|stop|resume|restart|deploy) ;; *) help >&2; exit 2 ;; esac
log() { printf '[proboxai-deploy] %s\n' "$*"; }
die() { log "ERROR: $1" >&2; exit "${2:-1}"; }
require() { command -v "$1" >/dev/null 2>&1 || die "Required command unavailable: $1" 2; }
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=${PROBOX_DEPLOY_REPO:-$script_dir}
state=${PROBOX_DEPLOY_STATE:-}
environment_files=${PROBOX_DEPLOY_ENV_FILES:-${PROBOX_DEPLOY_ENV_FILE:-}}
[[ -z "${PROBOX_DEPLOY_ENV_FILES:-}" || -z "${PROBOX_DEPLOY_ENV_FILE:-}" ]] || { printf '%s\n' 'Configure ENV_FILE or ENV_FILES, not both' >&2; exit 2; }
service=${PROBOX_DEPLOY_SERVICE:-proboxai.service}
remote=${PROBOX_DEPLOY_REMOTE:-origin}
node=${PROBOX_DEPLOY_NODE:-/usr/bin/node}
use_sudo=${PROBOX_DEPLOY_USE_SUDO:-0}
health_url=${PROBOX_DEPLOY_HEALTH_URL:-http://127.0.0.1:3000/api/v1/health/ready}
health_timeout=${PROBOX_DEPLOY_HEALTH_TIMEOUT:-120}
[[ "$state" = /* && "$state" != / && -n "$environment_files" && "$node" = /* ]] || die 'Absolute state/environment/node paths are required' 2
[[ "$service" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$ && "$remote" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die 'Invalid service or Git remote name' 2
[[ "$use_sudo" = 0 || "$use_sudo" = 1 ]] || die 'USE_SUDO must be 0 or 1' 2
[[ "$health_timeout" =~ ^[1-9][0-9]{0,2}$ && "$health_timeout" -le 600 ]] || die 'Health timeout must be 1..600 seconds' 2
[[ "$health_url" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})/api/v1/health/ready$ ]] || die 'Health URL must target the loopback backend readiness endpoint' 2
health_port=${BASH_REMATCH[2]}
(( 10#$health_port >= 1 && 10#$health_port <= 65535 )) || die 'Health port must be 1..65535' 2
for tool in git systemctl flock curl tar readlink ln mv stat id pnpm mkdir chmod cat date mktemp rm sleep env bash "$node"; do require "$tool"; done
[[ "$(id -u)" != 0 ]] || die 'Run as the non-root configured service user' 2
node_env_args=()
expected_environment_files=''
while IFS= read -r environment_file || [[ -n "$environment_file" ]]; do
  [[ "$environment_file" = /* && ! "$environment_file" =~ [[:space:]] ]] || die 'Environment paths must be absolute and contain no whitespace' 2
  [[ -r "$environment_file" && -f "$environment_file" ]] || die 'Service environment file is not readable' 2
  env_mode=$(stat -c '%a' -- "$environment_file")
  [[ "$env_mode" =~ ^[0-7]{3,4}$ ]] || die 'Cannot inspect environment file mode' 2
  (( (8#$env_mode & 7) == 0 )) || die 'Environment file must not be accessible to other users' 2
  node_env_args+=("--env-file=$environment_file")
  expected_environment_files+="${expected_environment_files:+ }$environment_file (ignore_errors=no)"
done <<< "$environment_files"
repo=$(cd -- "$repo" && pwd -P)
mkdir -p -- "$state"
state=$(cd -- "$state" && pwd -P)
[[ "$state" != "$repo" && "$state" != "$repo/"* ]] || die 'State/releases must be outside the source checkout' 2
chmod 700 -- "$state"
mkdir -p -- "$state/releases" "$state/logs"
current="$state/current"
[[ ! -e "$current" || -L "$current" ]] || die 'STATE/current must be a release symlink' 2
exec 9>"$state/deploy.lock"
flock -n 9 || die 'Another lifecycle/deployment operation is running' 75
[[ "$(systemctl show --property=WorkingDirectory --value "$service")" = "$current" ]] || die 'Service WorkingDirectory must be STATE/current' 2
[[ "$(systemctl show --property=User --value "$service")" = "$(id -un)" ]] || die 'Run this CLI as the configured service user' 2
configured_environment_files=$(systemctl show --property=EnvironmentFiles --value "$service")
[[ "${configured_environment_files//$'\n'/ }" = "$expected_environment_files" ]] || die 'Service EnvironmentFiles must match the configured files in order' 2
exec_start=$(systemctl show --property=ExecStart --value "$service")
[[ "$exec_start" == *"argv[]=$node dist/main.js ;"* ]] || die 'Service ExecStart must be configured NODE dist/main.js' 2
configured_port=$(env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" -p 'process.env.NODE_ENV === "production" ? (process.env.PORT ?? "3000") : ""' 2>/dev/null) || die 'Node cannot read the production environment files' 2
[[ "$configured_port" =~ ^[0-9]{1,5}$ ]] && (( 10#$configured_port == 10#$health_port )) || die 'Production NODE_ENV and environment PORT must match the health endpoint' 2
manage() { if [[ "$use_sudo" = 1 ]]; then sudo -n systemctl "$@"; else systemctl "$@"; fi; }
if [[ "$use_sudo" = 1 ]]; then require sudo; fi
selected() {
  [[ -L "$current" ]] || return 1
  local target
  target=$(readlink -f -- "$current")
  [[ "$target" = "$state/releases/"* && -f "$target/dist/main.js" && -f "$target/package.json" && -f "$target/.deployment-commit" && -f "$target/.deployment-openapi-version" ]] || return 1
  printf '%s\n' "$target"
}
version() { "$node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version' "$1/package.json"; }
health_version() {
  local value
  value=$(cat "$1/.deployment-openapi-version")
  [[ "$value" =~ ^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}$ ]] || return 1
  printf '%s\n' "$value"
}
health() {
  local expected=$1 deadline=$((SECONDS + health_timeout))
  while (( SECONDS < deadline )); do
    if systemctl is-active --quiet "$service" &&
      curl --fail --silent --connect-timeout 2 --max-time 3 --max-filesize 1048576 "$health_url" >"$state/logs/health.json" &&
      "$node" -e 'const v=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.exit(v.status==="ok"&&v.service==="proboxai"&&v.dependencies?.postgres==="ok"&&v.dependencies?.minio==="ok"?0:1)' "$state/logs/health.json" 2>/dev/null &&
      curl --fail --silent --connect-timeout 2 --max-time 3 --max-filesize 4194304 "${health_url%/health/ready}/docs-json" >"$state/logs/openapi.json" &&
      "$node" -e 'const v=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.exit(v.info?.version===process.argv[2]?0:1)' "$state/logs/openapi.json" "$expected" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
activate() {
  ln -s -- "$1" "$current.next.$$"
  mv -Tf -- "$current.next.$$" "$current"
}
check_employee_idle() {
  [[ ${PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE:-0} == 1 ]] || return 0
  (cd -- "$candidate" && env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" scripts/inspect-employee-rollout.mjs idle) >>"$operation_log" 2>&1 ||
    die "Active work or employee preflight failed. Check $operation_log before retrying."
}
switched=0
was_running=0
previous=''
hold_stopped=0
finish() {
  local result=$?
  trap - EXIT INT TERM
  if (( result != 0 && switched == 1 )); then
    log 'Candidate failed; stopping the service before recovery' >&2
    if ! manage stop "$service" || systemctl is-active --quiet "$service"; then
      log 'ERROR: candidate stop could not be confirmed; runtime selection retained, operator intervention required' >&2
    elif (( hold_stopped )); then
      log 'Schema window opened. Service left stopped for operator reconciliation; do not resume old workers.' >&2
    elif [[ -n "$previous" ]]; then
      if activate "$previous"; then
        if (( was_running == 1 )); then
          if manage start "$service" && health "$(health_version "$previous")"; then log 'Previous runtime restored and healthy';
          else log 'ERROR: rollback health failed; operator intervention required' >&2; fi
        else log 'Previous release restored; service remains stopped'; fi
      else log 'ERROR: previous release selection could not be restored' >&2; fi
    else
      rm -f -- "$current"
      log 'No previous release existed; service left stopped and failed candidate retained' >&2
    fi
  fi
  rm -f -- "$current.next.$$"
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

case "$command_name" in
  status)
    systemctl is-active "$service" || exit 3
    target=$(selected) || die 'No verified release selection exists' 3
    log "Selected release $(version "$target"), source $(cat "$target/.deployment-commit")"
    ;;
  logs) require journalctl; journalctl --unit "$service" --no-pager --lines 100 ;;
  stop) manage stop "$service"; if systemctl is-active --quiet "$service"; then die 'Backend stop could not be confirmed'; fi; log 'Backend stopped; persistent dependencies and releases retained' ;;
  resume)
    target=$(selected) || die 'No known release to resume; use deploy after operator setup' 2
    manage start "$service"
    if ! health "$(health_version "$target")"; then
      if manage stop "$service" && ! systemctl is-active --quiet "$service"; then die 'Resume health verification failed; backend left stopped';
      else die 'Resume health failed and stop could not be confirmed; operator intervention required'; fi
    fi
    log 'Selected release resumed and healthy; no update or migration performed'
    ;;
  restart|deploy)
    require shellcheck
    [[ "$(git -C "$repo" branch --show-current)" = main ]] || die 'Production source checkout must be main' 2
    [[ -z "$(git -C "$repo" status --porcelain --untracked-files=all)" ]] || die 'Source checkout has local changes; preserve/reconcile them first' 2
    base=$(git -C "$repo" rev-parse HEAD)
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] || die 'Source HEAD is not a commit' 2
    if systemctl is-active --quiet "$service"; then was_running=1; fi
    previous=$(selected || true)
    (( was_running == 0 )) || [[ -n "$previous" ]] || die 'Running service has no known-good selected release; establish baseline first' 2
    window=${PROBOX_DEPLOY_SCHEMA_WINDOW:-0}
    if [[ $window == 1 ]]; then
      [[ $command_name == restart && $was_running == 1 && ${PROBOX_DEPLOY_EXPECTED_COMMIT:-} =~ ^[0-9a-f]{40}$ &&
         ${PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE:-0} == 1 ]] || die 'Schema window needs a pinned, running restart and both idle checks' 2
      # Reserve operator input. No build or check should consume the acknowledgement.
      exec 6<&0 </dev/null
    elif [[ $window != 0 ]]; then
      die 'Invalid schema window' 2
    fi
    operation_log="$state/logs/prepare-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
    log 'Fetching main; the current service remains available during preparation'
    git -C "$repo" fetch --quiet "$remote" "refs/heads/main:refs/remotes/$remote/main" >>"$operation_log" 2>&1 || die "Fetch failed; inspect private log $operation_log"
    revision=$(git -C "$repo" rev-parse "refs/remotes/$remote/main")
    [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || die 'Remote main does not resolve to a commit' 2
    [[ -z "${PROBOX_DEPLOY_EXPECTED_COMMIT:-}" || "$revision" = "$PROBOX_DEPLOY_EXPECTED_COMMIT" ]] || die 'Fetched main differs from the requested release commit; service untouched' 2
    git -C "$repo" merge-base --is-ancestor "$base" "$revision" || die 'Source checkout diverges from remote main; no reset or force update performed' 2
    candidate=$(mktemp -d "$state/releases/$revision.XXXXXX")
    git -C "$repo" archive "$revision" | tar -xf - -C "$candidate"
    # The rootless worker mounts only this immutable file. The release and
    # service directories keep their private modes under the operator's umask.
    if [[ -f "$candidate/deploy/plugin-session-bwrap" ]]; then
      chmod 0555 -- "$candidate/deploy/plugin-session-bwrap"
    fi
    if [[ -d "$candidate/deploy/proboxai-context" ]]; then
      # Only public, static marketplace files are mounted into the worker.
      chmod -R a+rX -- "$candidate/deploy/proboxai-context"
    fi
    release_version=$(version "$candidate")
    [[ "$release_version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die 'Production rejects dev/prerelease versions; select a stable main release first' 2
    printf '%s\n' "$revision" >"$candidate/.deployment-commit"
    printf '%s\n' "$release_version" >"$candidate/.deployment-openapi-version"
    # Do not inherit credentials/provider variables into dependency scripts/tests.
    env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_DEFAULT_TO_LATEST=0 COREPACK_ENABLE_AUTO_PIN=0 DATABASE_URL='postgresql://build_only@127.0.0.1:1/build_only' bash -e -c '
      cd -- "$1"
      pnpm install --frozen-lockfile --prod=false
      pnpm prisma:generate
      pnpm release:check -- --artifact
      pnpm deploy:check
      pnpm deploy:test
      pnpm typecheck
      pnpm lint
      pnpm test
      pnpm build
    ' _ "$candidate" >>"$operation_log" 2>&1 || die "Preparation failed; existing service untouched. Inspect private log $operation_log"
    [[ -f "$candidate/dist/main.js" ]] || die 'Build did not produce dist/main.js'
    if [[ ${PROBOX_DEPLOY_VERIFY_MEDIA_INPUTS:-0} == 1 ]]; then
      log 'Checking private Image Editor and Video inputs with the candidate before service stop'
      (cd -- "$candidate" && env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" scripts/verify-media-inputs.mjs) >>"$operation_log" 2>&1 ||
        die "Media input or export verification failed; existing service untouched. Inspect private log $operation_log"
      log 'Verified Image Editor import/export and Video probe, contact sheet and MP4 readback'
    fi
    bundle=${PROBOX_DEPLOY_CODEX_BUNDLE:-}
    if [[ -z $bundle && -n $previous && -L $previous/.codex-runtime ]]; then
      bundle=$(readlink -e -- "$previous/.codex-runtime") || die 'Previous CLI bundle is missing'
    fi
    if [[ -n $bundle ]]; then
      [[ $bundle == /* && $bundle != *,* && -x $bundle/bin/codex ]] || die 'Invalid CLI package'
      (
        cd -- "$candidate"
        env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
          PROBOXAI_APP_SERVER_TEST_BIN="$bundle/bin/codex" \
          pnpm exec jest --runInBand --runTestsByPath test/app-server-real.integration.spec.ts \
          -t 'Astra audio and persistent reasoning'
      ) >>"$operation_log" 2>&1 || die "Astra CLI verification failed. Inspect private log $operation_log"
      if [[ -f "$candidate/scripts/test-employee-project-cli.mjs" ]]; then
        log 'Checking the delegated project permission profile with the selected Session CLI'
        (cd -- "$candidate" && env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test \
          "$node" scripts/test-employee-project-cli.mjs "$bundle/bin/codex") >>"$operation_log" 2>&1 ||
          die "Project CLI verification failed before cutover. Inspect private log $operation_log"
        log 'Verified scoped changes, project reads, protected paths and read-only shell'
      fi
      ln -s -- "$bundle" "$candidate/.codex-runtime"
      log "Selected Session CLI from $bundle"
    fi
    if [[ $window == 1 ]]; then
      # The external operator owns migration and backup. Hold the deploy lock,
      # runtime rollback trap and service stop across its maintenance window.
      check_employee_idle
      [[ $(selected) == "$previous" && $(git -C "$repo" rev-parse HEAD) == "$base" &&
         -z $(git -C "$repo" status --porcelain --untracked-files=all) ]] || die 'Release changed during preparation'
      switched=1
      manage stop "$service"
      if systemctl is-active --quiet "$service"; then die 'Backend stop could not be confirmed'; fi
      check_employee_idle
      # After handing control to the operator, even a timeout can mean a
      # partially migrated database. Keep incompatible consumers stopped.
      if [[ ${PROBOX_DEPLOY_HOLD_ON_SCHEMA_FAILURE:-0} == 1 ]]; then hold_stopped=1; fi
      log "SCHEMA_WINDOW $revision"
      IFS= read -r -t 900 approval <&6 && [[ $approval == "SCHEMA_READY $revision" ]] ||
        die 'Schema verification not confirmed by operator'
      exec 6<&-
      if systemctl is-active --quiet "$service"; then die 'Backend restarted during maintenance'; fi
    fi
    # Read-only schema readiness. Never applies migrations, resets or bootstrap seeds.
    [[ -f "$candidate/prisma/schema.prisma" && -d "$candidate/prisma/migrations" && -f "$candidate/node_modules/prisma/build/index.js" ]] || die 'Candidate schema, migrations or Prisma CLI is missing'
    (
      cd -- "$candidate"
      env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" "$candidate/node_modules/prisma/build/index.js" migrate status --schema "$candidate/prisma/schema.prisma"
    ) >>"$operation_log" 2>&1 || die "Database migration status is not ready; use the explicit operator migration policy. Inspect private log $operation_log"
    if [[ ${PROBOX_DEPLOY_REQUIRE_IDLE:-0} == 1 ]]; then
      (
        cd -- "$candidate"
        env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" -e '
          const { PrismaClient } = require("@prisma/client");
          const db = new PrismaClient();
          db.proboxAiTurn.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } })
            .then(n => { console.log("Pending or active turns:", n); if (n) process.exitCode = 1; })
            .catch(() => { console.error("Could not check for active turns"); process.exitCode = 2; })
            .finally(() => db.$disconnect());
        '
      ) >>"$operation_log" 2>&1 || die "Active turns or an unavailable turn check. Inspect private log $operation_log"
    fi
    check_employee_idle
    [[ "$(git -C "$repo" rev-parse HEAD)" = "$base" && -z "$(git -C "$repo" status --porcelain --untracked-files=all)" ]] || die 'Source checkout changed during preparation' 2
    git -C "$repo" merge --ff-only "$revision" >>"$operation_log" 2>&1 || die "Fast-forward update failed. Inspect private log $operation_log"
    log "Prepared stable release $release_version at $revision; switching backend"
    if [[ $window == 0 ]]; then
      switched=1
      manage stop "$service"
    fi
    if systemctl is-active --quiet "$service"; then die 'Backend stop could not be confirmed before release activation'; fi
    check_employee_idle
    activate "$candidate"
    manage start "$service"
    health "$release_version" || die "New backend failed bounded health/version verification; inspect private log $operation_log"
    gateway_check="$candidate/scripts/verify-browser-catalog-gateway.mjs"
    if [[ -f "$gateway_check" ]]; then
      browser_enabled=$(env -i PATH="$PATH" HOME="$HOME" "$node" "${node_env_args[@]}" -p 'process.env.BROWSER_SESSIONS_ENABLED === "true" ? "yes" : "no"')
      if [[ "$browser_enabled" = yes ]]; then
        "$node" "$gateway_check" "${health_url%/api/v1/health/ready}" "$release_version" >>"$operation_log" 2>&1 || die "New backend failed browser catalog gateway verification; inspect private log $operation_log"
      fi
    fi
    switched=0
    printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$release_version" "$revision" >>"$state/deployments.log"
    log "Deployment healthy: $release_version. Previous release retained; database rollback is not implied"
    ;;
esac
