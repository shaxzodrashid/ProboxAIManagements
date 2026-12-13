#!/usr/bin/env bash
# Run from the app2 root console. No migrations and no changes to the coding runner.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the backend commit}
image=${2:?Supply the approved local Image Editor ID}
message=${3:?Supply the queued brief message ID}
[[ $(id -u) == 0 && $# == 3 && $release =~ ^[a-f0-9]{40}$ && $image =~ ^sha256:[a-f0-9]{64}$ && $message =~ ^[a-f0-9-]{36}$ ]] || fail "Check the release arguments and root console."
base=02fc6322268859775b77588fa95a9925ea56953f
state=/srv/proboxai/deploy
repo=/srv/proboxai/api
service=proboxai.service
node=/usr/local/bin/node
file=/etc/proboxai/proboxai.env
home=$(getent passwd proboxai | cut -d: -f6)
envs=(--env-file="$file" --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env)
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
runtime() { api env -i PATH="$PATH" HOME="$home" "$node" "${envs[@]}" "$@"; }
setting() { runtime -p 'process.env[process.argv[1]] || ""' "$1"; }
engine() { api env -u DOCKER_CONTEXT docker --host "$socket" "$@"; }
verify() {
  local url
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --connect-timeout 8 --max-time 30 --retry 2 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][k]=="ok" for k in ("postgres","minio"))'
    curl -fsS --connect-timeout 8 --max-time 90 --retry 2 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.4.19" and "imageSessions" in json.dumps(x["paths"]["/api/v1/projects/{projectId}/employee"]["get"]["responses"]["200"])'
    echo "Verified v0.4.19 at $url"
  done
}
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || fail "Another app2 rollout is running"
ref fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.19:refs/tags/v0.4.19
[[ $(ref cat-file -t refs/tags/v0.4.19) == tag && $(ref rev-parse 'v0.4.19^{commit}') == "$release" && $(ref rev-parse "$release^") == "$base" ]] || fail "Wrong release or base"
cd "$state/current"
before=$(cat .deployment-commit)
[[ $before == "$base" || $before == "$release" ]] || fail "Unexpected installed release"
socket=$(setting PROBOXAI_PLUGIN_DOCKER_HOST)
[[ $socket == unix:///* && $(setting PROBOXAI_PLUGIN_IMAGE) == "$image" ]] || fail "Worker pin or local Docker socket changed"
engine info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless' || fail "Expected the rootless engine"
[[ $(engine image inspect --format '{{.Id}} {{.Config.User}}' "$image") == "$image node" ]] || fail "Check installed editor image and user"
runtime -e 'if (!process.env.ANTHROPIC_API_KEY?.trim() || !process.env.SESSION_INPUT_KEYS || !process.env.SESSION_INPUT_KEY_ID || process.env.PROBOXAI_EMPLOYEE_WORKER==="off") process.exit(1)' || fail "Check the Anthropic key, Session encryption and embedded worker"
configured=$(setting PROBOXAI_EMPLOYEE_IMAGE_WORKER)
[[ -z $configured || ( $before == "$release" && $configured == "$image" ) ]] || fail "Existing worker configuration needs review"
if [[ $before == "$base" ]]; then
  [[ $(ref rev-parse origin/main) == "$release" ]] || fail "GitHub main changed"
  runtime scripts/inspect-employee-rollout.mjs idle
  api bash -euo pipefail -c 'source /srv/proboxai/operator/config.sh; PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 bash "$2/deploy.sh" restart' _ "$release" "$state/current"
  cd "$state/current"
fi
[[ $(cat .deployment-commit) == "$release" ]] || fail "Deployment commit differs"
verify
if [[ -z $configured ]]; then
  echo "Testing the offline editor image and Claude tool schemas before activation."
  api env -i HOME="$home" PATH="$PATH" PROBOXAI_EMPLOYEE_IMAGE_WORKER="$image" "$node" "${envs[@]}" scripts/check-employee-image.mjs --probe "$message"
  exec 8<"$state/deploy.lock"
  flock -n 8 || fail "Another lifecycle operation started"
  [[ $(cat "$state/current/.deployment-commit") == "$release" && -f $file && ! -L $file ]] || fail "Release or service configuration changed"
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?PROBOXAI_EMPLOYEE_IMAGE_WORKER[[:space:]]*=' "$file"; then fail "Worker variable already defined"; fi
  runtime scripts/inspect-employee-rollout.mjs idle
  install -d -m 0700 /var/backups/proboxai-rollouts
  backup=$(mktemp -d /var/backups/proboxai-rollouts/employee-editor.XXXXXXXX)
  cp -p -- "$file" "$backup/prior.env"
  cp -p -- "$file" "$backup/next.env"
  printf '\nPROBOXAI_EMPLOYEE_IMAGE_WORKER=%s\n' "$image" >> "$backup/next.env"
  echo "Private service configuration backup: $backup/prior.env"
  replace_env() {
    local temporary
    temporary=$(mktemp /etc/proboxai/.employee-image.XXXXXXXX)
    cp -p -- "$1" "$temporary"
    mv -fT -- "$temporary" "$file"
  }
  restore() {
    local code=$?
    trap - EXIT INT TERM
    if (( code )); then
      if cmp -s -- "$file" "$backup/next.env"; then
        replace_env "$backup/prior.env"
        echo "Restored prior environment. Restarting v0.4.19 with the image worker disabled." >&2
      elif ! cmp -s -- "$file" "$backup/prior.env"; then
        echo "Concurrent configuration change. Inspect $backup before restarting." >&2
        exit 1
      fi
      systemctl restart "$service" || echo "Check the service state manually." >&2
    fi
    exit "$code"
  }
  cmp -s -- "$file" "$backup/prior.env" || fail "Service configuration changed"
  trap restore EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  systemctl stop "$service"
  if systemctl is-active --quiet "$service"; then fail "Cannot confirm API stop"; fi
  runtime scripts/inspect-employee-rollout.mjs idle
  cmp -s -- "$file" "$backup/prior.env" || fail "Service configuration changed during stop"
  replace_env "$backup/next.env"
  [[ $(setting PROBOXAI_EMPLOYEE_IMAGE_WORKER) == "$image" ]] || fail "Worker configuration mismatch"
  systemctl start "$service"
  healthy=0
  for ((i=0;i<60;i++)); do
    if systemctl is-active --quiet "$service" && curl -fsS --max-time 3 http://127.0.0.1:3000/api/v1/health/ready 2>/dev/null |
      python3 -Ic 'import json,sys; assert json.load(sys.stdin)["status"]=="ok"' 2>/dev/null; then healthy=1; break; fi
    sleep 1
  done
  if [[ $healthy != 1 ]]; then systemctl stop "$service"; fail "API did not become ready"; fi
  trap - EXIT INT TERM
  exec 8<&-
  echo "Offline image worker enabled. The original queued job can now use Claude."
  verify
fi
runtime scripts/employee-image-status.mjs "$message"
