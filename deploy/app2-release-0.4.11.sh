#!/usr/bin/env bash
# Run the copy from the verified tag as the app2 service account.
set -euo pipefail
fail() { printf 'STOP: %s\n' "$*" >&2; exit 1; }
[[ $(id -un) == proboxai ]] || fail 'Run as proboxai.'
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || fail 'Supply the full release commit.'
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
ref=refs/tags/v0.4.11
cd -- "$repo"
[[ $(git cat-file -t "$ref") == tag && $(git rev-parse "$ref^{commit}") == "$release" ]] ||
  fail 'The annotated v0.4.11 tag does not match the requested commit.'
git fetch origin refs/heads/main:refs/remotes/origin/main
[[ $(git rev-parse refs/remotes/origin/main) == "$release" ]] ||
  fail 'GitHub main has moved. Review the new release before deploying.'
active=$(readlink -e -- "$state/current")
previous=$(cat "$active/.deployment-commit")
printf 'Selected runtime before rollout: %s (%s)\n' "$active" "$previous"

# Reuse the installed dependencies only when they match this tag. Keep the test
# sources visible to the service account's rootless daemon, outside PrivateTmp.
kit=$(mktemp -d "$state/preflight-0.4.11.XXXXXXXX")
trap 'rm -rf -- "$kit"' EXIT
git archive "$release" deploy.sh deploy package.json pnpm-lock.yaml tsconfig.json src test | tar -xf - -C "$kit"
chmod 0644 "$kit/test/fixtures/plugin-workspace-acl.py" "$kit/deploy/worker-workspace-acl.py"
chmod 0555 "$kit/deploy/plugin-session-bwrap"
cmp -s "$active/pnpm-lock.yaml" "$kit/pnpm-lock.yaml" ||
  fail 'The active runtime has a different lockfile. This preflight reuses the v0.4.9 or v0.4.10 dependencies.'
ln -s -- "$active/node_modules" "$kit/node_modules"

# configure-app2.sh stores the worker settings here. Pass only the worker
# settings into the tests. The child that reads the file never prints secrets.
worker_setting() {
  env -i PATH="$PATH" HOME="$HOME" /usr/local/bin/node --env-file=/etc/proboxai/proboxai.env \
    -p 'process.env[process.argv[1]] || ""' "$1"
}
image=$(worker_setting PROBOXAI_PLUGIN_IMAGE)
socket=$(worker_setting PROBOXAI_PLUGIN_DOCKER_HOST)
compat=$(worker_setting PROBOXAI_PLUGIN_PROCFS_COMPAT)
[[ -n "$image" && "$socket" == unix:///* ]] || fail 'The app2 plugin image or local Docker endpoint is missing.'
docker --host "$socket" info --format '{{json .SecurityOptions}}' | grep -Fq 'name=rootless' ||
  fail 'The configured Docker endpoint does not report rootless operation.'
(
  cd -- "$kit"
  python3 -I test/fixtures/plugin-session-bwrap-test.py
  env -i HOME="$HOME" PATH="$PATH" PROBOXAI_PLUGIN_TEST_IMAGE="$image" PROBOXAI_PLUGIN_DOCKER_HOST="$socket" PROBOXAI_PLUGIN_PROCFS_COMPAT="$compat" \
    ./node_modules/.bin/jest --runInBand --runTestsByPath test/plugin-session-worker.integration.spec.ts
)

if [[ "$previous" != "$release" ]]; then
  # The tagged CLI understands the commit pin. Use the installed operator
  # configuration without replacing the host's wrapper or changing systemd.
  (
    # shellcheck disable=SC1091
    source /srv/proboxai/operator/config.sh
    [[ ${PROBOX_DEPLOY_REPO:-} == "$repo" && ${PROBOX_DEPLOY_STATE:-} == "$state" ]] ||
      fail 'The app2 operator configuration selects a different checkout or deployment directory.'
    PROBOX_DEPLOY_EXPECTED_COMMIT="$release" bash "$kit/deploy.sh" restart
  )
fi
[[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail 'Unexpected active commit.'
for base in http://127.0.0.1:3000 https://agent.probox.uz; do
  curl -fsS --max-time 30 "$base/api/v1/health/ready" | python3 -Ic \
    'import json,sys; r=json.load(sys.stdin); assert r["status"]=="ok" and all(r["dependencies"][k]=="ok" for k in ("postgres","minio")), r'
  curl -fsS --max-time 60 "$base/api/v1/docs-json" | python3 -Ic \
    'import json,sys; v=json.load(sys.stdin)["info"]["version"]; assert v=="0.4.11", v'
  printf 'Verified %s at v0.4.11 with PostgreSQL and MinIO ready.\n' "$base"
done
