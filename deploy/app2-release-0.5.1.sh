#!/usr/bin/env bash
# App2 root console, v0.5.0 to v0.5.1. No database changes.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full commit for v0.5.1}
[[ $# == 1 && $(id -u) == 0 && $release =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and a pinned commit."
base=b597d394e6bc6998429e6a163338297ca09e4cdb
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

ref fetch origin refs/tags/v0.5.1:refs/tags/v0.5.1
[[ $(ref cat-file -t refs/tags/v0.5.1) == tag && $(ref rev-parse 'refs/tags/v0.5.1^{commit}') == "$release" && $(ref rev-parse "$release^") == "$base" ]] || fail "Wrong release or base."
ref diff --quiet "$base" "$release" -- prisma pnpm-lock.yaml || fail "Unexpected schema or dependency change."
verify() {
  local url
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --retry 2 --connect-timeout 10 --max-time 100 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.5.1" and "autoReview" in x["components"]["schemas"]["EmployeeSettingsDto"]["properties"] and "semanticRouting" in json.dumps(x["paths"]["/api/v1/projects/{projectId}/employee"]["get"]["responses"]["200"]) and any(q["name"]=="sinceVersion" for q in x["paths"]["/api/v1/projects/{projectId}/employee"]["get"]["parameters"])'
    echo "Health, v0.5.1 and employee contracts verified at $url"
  done
  cd "$state/current"
  runtime scripts/inspect-employee-rollout.mjs ready
  if [[ $(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED === "true" ? "yes" : "no"') == yes ]]; then
    api "$node" scripts/verify-browser-catalog-gateway.mjs http://127.0.0.1:3000 0.5.1
  fi
  echo "Verified v0.5.1 $release. Provider billing and real Session execution were not probed."
}

cd "$state/current"
before=$(cat .deployment-commit)
if [[ $before == "$release" ]]; then verify; exit 0; fi
[[ $before == "$base" ]] || fail "Expected v0.5.0 on app2."
runtime scripts/inspect-employee-rollout.mjs ready
runtime scripts/inspect-employee-rollout.mjs idle
runtime -e 'if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both") throw Error("Coordinate separate workers first")'
echo "Preparing v0.5.1 while v0.5.0 stays online."
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  kit=$(mktemp -d)
  trap '\''rm -f -- "$kit/deploy.sh"; rmdir "$kit"'\'' EXIT
  git -C "$2" show "$1:deploy.sh" > "$kit/deploy.sh"
  PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1 bash "$kit/deploy.sh" restart
' _ "$release" "$repo" "$state"
[[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail "Runtime selection does not match v0.5.1."
verify
