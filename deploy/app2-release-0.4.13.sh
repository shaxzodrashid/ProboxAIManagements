#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'STOP: %s\n' "$*" >&2; exit 1; }
[[ $(id -u) == 0 ]] || fail 'Run in the app2 root Bash console.'
[[ $# == 2 && $1 =~ ^[a-f0-9]{40}$ && $2 =~ ^[a-f0-9]{40}$ ]] ||
  fail 'Supply BACKEND_COMMIT and EDITOR_COMMIT.'
release=$1
editor_revision=$2
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
service=proboxai.service
host=https://agent.probox.uz
local_api=http://127.0.0.1:3000
env_file=/etc/proboxai/proboxai.env
node=/usr/local/bin/node
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
environment=(
  --env-file="$env_file"
  --env-file=/etc/proboxai/database.env
  --env-file=/etc/proboxai/minio.env
  --env-file=/etc/proboxai/anthropic.env
  --env-file=/etc/proboxai/telegram.env
)
api_user() { runuser -u proboxai -- "$@"; }
api_git() { api_user git -C "$repo" "$@"; }
setting() { api_user "$node" "${environment[@]}" -p 'process.env[process.argv[1]] || ""' "$1"; }
version() {
  curl -fsS --max-time 30 "$1/api/v1/docs-json" |
    python3 -Ic 'import json,sys; print(json.load(sys.stdin)["info"]["version"])'
}
assert_ready() {
  curl -fsS --max-time 15 "$1/api/v1/health/ready" |
    python3 -Ic 'import json,sys; r=json.load(sys.stdin); assert r["status"]=="ok" and all(r["dependencies"][k]=="ok" for k in ("postgres","minio"))'
}

install -d -m 0700 /var/backups/proboxai-rollouts
work=$(mktemp -d /var/backups/proboxai-rollouts/0.4.13.XXXXXXXX)
echo "Rollout evidence: $work"
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || fail 'Another app2 cutover has the rollout lock.'

previous=$(readlink -e -- "$state/current")
[[ $previous == "$state/releases/"* ]] || fail 'Unknown previous API release.'
previous_version=$(version "$local_api")
assert_ready "$local_api"
[[ $(version "$host") == "$previous_version" ]] || fail 'Public and loopback APIs disagree.'
previous_pid=$(systemctl show "$service" -p MainPID --value)
[[ $previous_pid =~ ^[1-9][0-9]*$ && $(readlink -e "/proc/$previous_pid/cwd") == "$previous" ]] ||
  fail 'Cannot verify the running baseline against the selected release.'

ref=refs/tags/v0.4.13
[[ $(api_git cat-file -t "$ref") == tag && $(api_git rev-parse "$ref^{commit}") == "$release" ]] ||
  fail 'The API release tag does not match the supplied commit.'
[[ $(api_git ls-remote origin refs/heads/main | cut -f1) == "$release" ]] ||
  fail 'GitHub main does not match the API release.'
[[ -n $(setting SESSION_INPUT_KEYS) && -n $(setting SESSION_INPUT_KEY_ID) ]] ||
  fail 'The existing protected-input keys must be configured.'

socket=$(setting PROBOXAI_PLUGIN_DOCKER_HOST)
base=$(setting PROBOXAI_PLUGIN_IMAGE)
[[ $socket == unix:///* && $base =~ ^sha256:[a-f0-9]{64}$ ]] ||
  fail 'Expected a local rootless Docker socket and pinned worker image.'
engine() { api_user env -u DOCKER_CONTEXT docker --host "$socket" "$@"; }
engine info --format '{{json .SecurityOptions}}' | grep -Fq 'name=rootless'
engine image inspect "$base" >/dev/null

editor=/srv/proboxai/image-editor-src
editor_git() { git -c safe.directory="$editor" -C "$editor" "$@"; }
[[ -d $editor ]] || fail 'Existing app2 Image Editor source checkout is missing.'
editor_git fetch origin tag v0.9.3
[[ $(editor_git cat-file -t refs/tags/v0.9.3) == tag &&
   $(editor_git rev-parse 'refs/tags/v0.9.3^{commit}') == "$editor_revision" ]] ||
  fail 'The Image Editor tag does not match the expected source commit.'

worker_context=$(api_user mktemp -d "$state/psd-worker.XXXXXXXX")
editor_git archive --format=tar "$editor_revision" | api_user tee "$worker_context/image-editor.tar" >/dev/null
editor_git show "$editor_revision:scripts/smoke_mcp.py" > "$work/editor-smoke.py"
api_user tee "$worker_context/Dockerfile" < "$here/psd-worker.Dockerfile" >/dev/null
editor_digest=$(sha256sum "$worker_context/image-editor.tar" | cut -d ' ' -f1)
base_tag="probox-plugin-catalog:psd-base-${base:7:12}"
tag="probox-plugin-catalog:psd-${editor_revision:0:12}-${base:7:12}"
engine tag "$base" "$base_tag"
engine build --build-arg "WORKER_BASE=$base_tag" --build-arg "EDITOR_ARCHIVE_SHA256=$editor_digest" \
  --build-arg "EDITOR_REVISION=$editor_revision" -t "$tag" "$worker_context"
image=$(engine image inspect --format '{{.Id}}' "$tag")
[[ $image =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'Cannot identify the staged Image Editor worker.'
flags=(--rm --init --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges
  --pids-limit=512 --tmpfs '/tmp:rw,nosuid,nodev,size=512m,mode=1777')
engine run -i "${flags[@]}" --env HOME=/tmp --entrypoint /opt/image-editor/.venv/bin/python "$image" \
  - /opt/image-editor --managed < "$work/editor-smoke.py" | tee "$work/editor-smoke.log"
grep -Fq 'MCP stdio smoke passed' "$work/editor-smoke.log"
marketplace=/opt/probox/marketplaces/image-editor/.codex-plugin/plugin.json
package_version() {
  engine run "${flags[@]}" --entrypoint node "$1" -p "require('$marketplace').version"
}
[[ $(package_version "$image") == "$(package_version "$base")" ]] ||
  fail 'Existing hosted plugin installations must keep the same catalog package identity.'
echo "Verified Image Editor v0.9.3 worker: $image"

cp -p -- "$env_file" "$work/prior.env"
configured=0
rollback() {
  local status=$?
  trap - EXIT INT TERM
  if (( status != 0 && configured == 1 )); then
    if ! cmp -s -- "$env_file" "$work/candidate.env"; then
      echo "STOP: service configuration changed during cutover. Inspect $work before restoring." >&2
      exit "$status"
    fi
    echo 'Restoring the previous configuration and selected API release.' >&2
    local restore
    restore=$(mktemp /etc/proboxai/.psd-rollback.XXXXXXXX)
    cp -p -- "$work/prior.env" "$restore"
    mv -Tf -- "$restore" "$env_file"
    if [[ $(systemctl show "$service" -p MainPID --value) != "$previous_pid" ||
          $(readlink -e -- "$state/current" || true) != "$previous" ]]; then
      systemctl stop "$service" || exit "$status"
      ln -s -- "$previous" "$state/current.psd-rollback.$$"
      chown -h proboxai -- "$state/current.psd-rollback.$$"
      mv -Tf -- "$state/current.psd-rollback.$$" "$state/current"
      systemctl start "$service" || exit "$status"
    fi
    for _ in {1..25}; do
      if assert_ready "$local_api" 2>/dev/null && [[ $(version "$local_api") == "$previous_version" ]]; then
        echo "Previous API v$previous_version is healthy again." >&2
        exit "$status"
      fi
      sleep 2
    done
    echo "STOP: previous API needs operator attention. Inspect $work." >&2
  fi
  exit "$status"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 - "$env_file" "$work" "$image" <<'PY'
import os, pathlib, re, stat, sys, tempfile
file = pathlib.Path(sys.argv[1])
work = pathlib.Path(sys.argv[2])
metadata = file.lstat()
if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o007:
    sys.exit("STOP: expected a private regular service environment file")
previous = (work / "prior.env").read_bytes()
if file.read_bytes() != previous:
    sys.exit("STOP: service environment changed during preparation")
updated = previous.decode()
name = "PROBOXAI_PLUGIN_IMAGE"
value = sys.argv[3]
updated, count = re.subn(r"^[ \t]*" + name + r"=[^\n]*$", lambda _: name+"="+value, updated, flags=re.M)
if count != 1:
    sys.exit("STOP: expected exactly one active worker setting in the service environment file")
encoded = updated.encode()
(work / "candidate.env").write_bytes(encoded)
with tempfile.NamedTemporaryFile(dir=file.parent, prefix=".psd-env.", delete=False) as stage:
    stage.write(encoded)
    stage.flush()
    os.fchown(stage.fileno(), metadata.st_uid, metadata.st_gid)
    os.fchmod(stage.fileno(), stat.S_IMODE(metadata.st_mode))
    os.fsync(stage.fileno())
os.replace(stage.name, str(file))
PY
configured=1
[[ $(setting PROBOXAI_PLUGIN_IMAGE) == "$image" ]] ||
  fail 'A later environment file overrides the new configuration.'
api_user bash -euo pipefail -s -- "$here" "$release" <<'API'
source /srv/proboxai/operator/config.sh
[[ $PROBOX_DEPLOY_REPO == /srv/proboxai/api && $PROBOX_DEPLOY_STATE == /srv/proboxai/deploy ]]
PROBOX_DEPLOY_EXPECTED_COMMIT="$2" PROBOX_DEPLOY_REQUIRE_IDLE=1 bash "$1/../deploy.sh" restart
API

[[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail 'Wrong active API release.'
for base_url in "$local_api" "$host"; do
  assert_ready "$base_url"
  curl -fsS --max-time 30 "$base_url/api/v1/docs-json" |
    python3 -Ic 'import json,sys; d=json.load(sys.stdin); assert d["info"]["version"]=="0.4.13"; assert sum("/files/layer-inspection" in p for p in d["paths"])==2'
  echo "Verified API v0.4.13 and the PSD inspection routes at $base_url"
done
configured=0
echo "APP2_PSD_ROLLOUT=passed worker=$image"
