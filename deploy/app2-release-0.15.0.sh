#!/usr/bin/env bash
# Run as root on app2 with the verified GitHub commit. API only, no migrations.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.15.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.15.0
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
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.15.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
case "$before" in
  7e8789ed2f2777afd3aff7f35c49716a138b3da8|"$release") ;;
  *) fail "Expected v0.14.1 or this release, found $before" ;;
esac
ref diff --quiet "$before" "$release" -- prisma pnpm-lock.yaml deploy.sh || fail "Unexpected database, dependency or deployer changes"
systemctl is-active --quiet proboxai.service || fail "API is not running"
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

if [[ $before != "$release" ]]; then
  cd "$previous"
  runtime -e '
    if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
      throw Error("Drain and coordinate separate employee consumers before upgrading");
  '
  runtime scripts/inspect-employee-rollout.mjs idle >/dev/null
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  # Deploy as the service account. The pinned CLI checks idle state again
  # before and after stopping the service and restores a failed activation.
  # shellcheck disable=SC2016
  api bash -euo pipefail -c '
    source /srv/proboxai/operator/config.sh
    [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
    export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
    export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
    script=$(mktemp "$3/release-0150.XXXXXXXX")
    trap "rm -f -- \"$script\"" EXIT
    git -C "$2" show "$1:deploy.sh" > "$script"
    bash "$script" restart
  ' _ "$release" "$repo" "$state" "$bundle"
fi

cd "$state/current"
[[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] ||
  fail "Unexpected active API or CLI"
systemctl is-active --quiet proboxai.service || fail "API stopped"
runtime scripts/inspect-employee-rollout.mjs ready
for url in http://127.0.0.1:3000 https://agent.probox.uz; do
  curl -q -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
    "$node" -e '
      const r=JSON.parse(require("fs").readFileSync(0));
      if(r.status!=="ok" || r.dependencies?.postgres!=="ok" || r.dependencies?.minio!=="ok")
        throw Error("Backend dependencies not ready");
    '
  curl -q -fsS --compressed --retry 2 --connect-timeout 10 --max-time 90 "$url/api/v1/docs-json" |
    "$node" -e '
      const doc=JSON.parse(require("fs").readFileSync(0));
      if(doc.info?.version!=="0.15.0") throw Error("Unexpected API version");
      const schemas = doc.components.schemas;
      for (const name of ["CreateArticleDraftDto", "EditArticleDraftDto", "ArticleDraftResponseDto"]) {
        if (schemas[name]?.properties?.text?.maxLength !== 10000000)
          throw Error("Article limit mismatch for " + name);
      }
      for (const route of ["/article-drafts/{articleId}", "/article-documents/{documentId}/publication"]) {
        if (!Object.entries(doc.paths).some(([path, verbs]) => path.endsWith(route) && verbs.delete))
          throw Error("Missing DELETE " + route);
      }
    '
  echo "Verified readiness, API version, Spaces text limits and deletion at $url"
done
echo "APP2 OK: API 0.15.0 at $release, Session CLI 0.179.0 at $bundle"
