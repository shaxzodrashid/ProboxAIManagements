#!/usr/bin/env bash
# app2 root console. Publish both tags first. No schema or credential changes.
set -Eeuo pipefail
umask 077
fail() { echo "STOP: $1" >&2; exit 1; }
release=${1:?Supply the full backend v0.6.4 commit}
[[ $# == 1 && $EUID == 0 && $release =~ ^[0-9a-f]{40}$ ]] || fail "Expected root and the full release SHA."
base=e24d01ac3eb27a7f23c3616bd69af9ec9155615f
editor=e67ba74eb13462573ff2f835d7853455e9b6b44a
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
envfile=/etc/proboxai/proboxai.env
node=/usr/local/bin/node
home=$(getent passwd proboxai | cut -d: -f6)
socket=unix:///run/user/$(id -u proboxai)/docker.sock
service=probox-google-fonts-v1
sockvol=probox-google-fonts-socket-v1
cachevol=probox-google-fonts-cache-v1
imagevar=PROBOXAI_PLUGIN_IMAGE
empvar=PROBOXAI_EMPLOYEE_IMAGE_WORKER
flag=PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
engine() { api env -i HOME="$home" PATH="$PATH" DOCKER_HOST="$socket" docker "$@"; }
runtime() {
  api env -i HOME="$home" PATH="$PATH" "$node" --env-file="$envfile" \
    --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env \
    --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env "$@"
}
setting() { runtime -p "process.env.$1 || ''"; }
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || fail "Another app2 rollout is in progress."
cd "$state/current"
before=$(cat .deployment-commit)
[[ $before == "$base" || $before == "$release" ]] || fail "Expected v0.6.3 or this release."
[[ $(ref cat-file -t refs/tags/v0.6.4) == tag && $(ref rev-parse 'refs/tags/v0.6.4^{commit}') == "$release" &&
   $(ref rev-parse "$release~1") == "$base" ]] || fail "Backend tag, commit or base mismatch."
origin_script=$(mktemp /run/probox-origin.XXXXXXXX)
trap 'rm -f -- "$origin_script"' EXIT
ref show "$release:deploy/app2-vercel-origin.sh" > "$origin_script"
echo "1f5163a52086c7b5abb735e8fec7494995d517b7c062313149acde0a4641137d  $origin_script" | sha256sum -c -
[[ $(setting PROBOXAI_PLUGIN_DOCKER_HOST) == "$socket" ]] || fail "Unexpected worker socket."
engine info --format '{{json .SecurityOptions}}' | grep -q name=rootless || fail "Expected rootless Docker."
old=$(setting "$imagevar")
employee=$(setting "$empvar")
[[ $old =~ ^sha256:[0-9a-f]{64}$ && ( -z $employee || $employee == "$old" ) ]] || fail "Unexpected worker pins."
[[ $(runtime -p 'process.env.PROBOXAI_EMPLOYEE_LANE || "both"') == both ]] || fail "Separate worker lanes require coordination."
stage=$(api mktemp -d "$state/fonts-stage.XXXXXXXX")
trial=""
backup=""
restore_env() {
  local tmp
  tmp=$(mktemp /etc/proboxai/.fonts-env.XXXXXX)
  cp -p "$backup/previous" "$tmp"
  cat "$1" > "$tmp"
  mv -Tf "$tmp" "$envfile"
}
finish() {
  local status=$?
  trap - EXIT INT TERM
  rm -f -- "$origin_script"
  if [[ -n $trial ]]; then engine rm -f "$trial" >/dev/null 2>&1 || true; fi
  if [[ $status != 0 && -n $backup && $(cat "$state/current/.deployment-commit") == "$base" ]] &&
    cmp -s "$backup/candidate" "$envfile"; then
    restore_env "$backup/previous"
    echo "Restored previous settings. The verified broker and cache remain available for retry." >&2
  fi
  api rm -rf -- "$stage"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ref archive "$release" deploy/google-fonts/smoke.py deploy/psd-worker.Dockerfile deploy.sh | api tar -x -C "$stage"

# The worker cannot use the network. Its only font-service mount is the socket.
smoke() {
  engine run --rm -i --init --network none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev \
    --tmpfs /workspace:rw,nosuid,nodev,mode=1777 \
    --mount "type=volume,source=$sockvol,target=/run/image-editor-fonts,readonly,volume-nocopy" \
    --entrypoint /opt/image-editor/.venv/bin/python "$candidate" -I - "$@" \
    < "$stage/deploy/google-fonts/smoke.py"
}
verify() {
  local url pid
  [[ $(cat "$state/current/.deployment-commit") == "$release" ]] || fail "Backend selection changed."
  pid=$(systemctl show proboxai.service --property=MainPID --value)
  [[ $pid =~ ^[1-9][0-9]+$ ]] || fail "No live API process."
  python3 -I - "$pid" "$candidate" "$employee" <<'PY'
import pathlib,sys
pid, worker, employee=sys.argv[1:]
env=pathlib.Path("/proc",pid,"environ").read_bytes().split(b"\0")
wanted={"PROBOXAI_PLUGIN_IMAGE": worker,"PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS":"true"}
if employee:
    wanted["PROBOXAI_EMPLOYEE_IMAGE_WORKER"]=worker
for key,value in wanted.items():
    if (key+"="+value).encode() not in env:
        sys.exit("Running API does not have the expected "+key)
PY
  [[ $(engine inspect --type container --format '{{.Image}} {{.State.Running}}' "$service") == "$candidate true" ]] || fail "Broker is not running on the selected image."
  smoke --offline
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      python3 -Ic 'import json,sys; h=json.load(sys.stdin); assert h["status"]=="ok" and all(h["dependencies"][k]=="ok" for k in ("postgres","minio"))'
    curl -fsS --compressed --retry 2 --connect-timeout 10 --max-time 180 "$url/api/v1/docs-json" |
      python3 -Ic 'import json,sys; assert json.load(sys.stdin)["info"]["version"]=="0.6.4"'
    echo "Healthy v0.6.4 at $url"
  done
  # The supplied origin installer takes this same lock and preserves existing origins.
  flock -u 9
  bash "$origin_script"
  echo "APP2_GOOGLE_FONTS=passed VERCEL_ORIGIN=passed backend=$release editor=$editor worker=$candidate"
}
if [[ $before == "$release" ]]; then candidate=$old; verify; exit 0; fi
[[ $(ref rev-parse origin/main) == "$release" && $(ref branch --show-current) == main &&
   -z $(ref status --porcelain) ]] || fail "Expected clean backend main and the published release."
ref merge-base --is-ancestor HEAD "$release" || fail "Backend checkout diverged."
runtime scripts/inspect-employee-rollout.mjs ready
runtime scripts/inspect-employee-rollout.mjs idle
[[ $(setting "$flag") != true ]] || fail "The font service is already enabled on this installation."
[[ -f $envfile && ! -L $envfile ]] || fail "Expected a regular service environment file."
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/fonts.XXXXXXXX)
cp -p "$envfile" "$backup/previous"
echo "Private configuration backup: $backup/previous"

# Keep the deployed Video runtime, CLI and marketplace identity. Only replace the editor.
api git clone --quiet --branch v0.9.4 --depth=1 --no-checkout https://github.com/shaxzodrashid/ImageEditorPlugin.git "$stage/editor"
[[ $(api git -C "$stage/editor" rev-parse HEAD) == "$editor" ]] || fail "Image Editor tag mismatch."
api mkdir "$stage/context"
api git -C "$stage/editor" archive --format=tar -o "$stage/context/image-editor.tar" "$editor"
api cp "$stage/deploy/psd-worker.Dockerfile" "$stage/context/Dockerfile"
hash=$(sha256sum "$stage/context/image-editor.tar" | cut -d' ' -f1)
parent="probox-font-base:${old:7:16}"
tag="probox-fonts:${editor:0:16}-${old:7:16}"
engine tag "$old" "$parent"
engine build --build-arg "WORKER_BASE=$parent" --build-arg "EDITOR_ARCHIVE_SHA256=$hash" \
  --build-arg "EDITOR_REVISION=$editor" -t "$tag" "$stage/context"
candidate=$(engine image inspect --format '{{.Id}}' "$tag")
[[ $candidate =~ ^sha256:[a-f0-9]{64}$ && $(engine image inspect --format '{{.Config.User}}' "$candidate") == node ]] || fail "Invalid worker."
engine run --rm --network none --read-only --tmpfs /tmp --entrypoint /opt/image-editor/.venv/bin/python "$candidate" -I -c \
  'import image_editor_plugin as p; assert p.__version__ == "0.9.4"; print("Editor runtime", p.__version__)'

start_fonts() {
  local name=$1
  shift
  engine run -d --name "$name" --user node --init --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m \
    --mount "type=volume,source=$sockvol,target=/run/image-editor-fonts" \
    --mount "type=volume,source=$cachevol,target=/var/cache/image-editor-fonts" \
    "$@" --entrypoint /opt/image-editor/.venv/bin/python "$candidate" -I -m image_editor_plugin.font_broker
}
wait_ready() {
  local count
  for ((count=0; count<45; count++)); do
    if engine exec "$1" /opt/image-editor/.venv/bin/python -I -c \
      'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect("/run/image-editor-fonts/broker.sock")' 2>/dev/null; then return; fi
    sleep 1
  done
  fail "Font service did not become ready."
}
if engine inspect --type container "$service" >/dev/null 2>&1; then
  [[ $(engine inspect --type container --format '{{.Image}}' "$service") == "$candidate" ]] || fail "Existing broker uses another image. Check the previous rollout."
  engine start "$service" >/dev/null
else
  [[ -z $(engine ps -aq --filter "volume=$sockvol") && -z $(engine ps -aq --filter "volume=$cachevol") ]] || fail "Another container owns the font service volumes."
  trial=$(start_fonts "$service-prime-$$" --rm)
  wait_ready "$trial"
  first=$(smoke)
  echo "$first"
  engine stop "$trial" >/dev/null
  trial=$(start_fonts "$service-offline-$$" --rm --network none)
  wait_ready "$trial"
  second=$(smoke --offline)
  [[ $first == "$second" && $first == *Geologica-Regular* && $first == *Geologica-Bold* ]] || fail "Offline font identity mismatch."
  echo "Offline cache verified after broker and editor replacement."
  engine stop "$trial" >/dev/null
  trial=""
  start_fonts "$service" --restart unless-stopped >/dev/null
fi
wait_ready "$service"
smoke
[[ $(cat "$state/current/.deployment-commit") == "$base" &&
   $(ref ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || fail "Release changed during staging."
runtime scripts/inspect-employee-rollout.mjs idle
python3 -I - "$backup" "$old" "$candidate" "$employee" <<'PY'
import pathlib,re,sys
directory, old, new, employee = sys.argv[1:]
source = pathlib.Path(directory) / "previous"
if source.stat().st_mode & 0o007:
    sys.exit("Expected a private environment file")
s = source.read_text()
def update(text, name, value, allowed, optional=False):
    pattern = r'(?m)^[ \t]*(?:export[ \t]+)?'+name+r'[ \t]*=(.*)$'
    found = re.findall(pattern, text)
    if not found and optional:
        return text.rstrip("\n")+"\n"+name+"="+value+"\n"
    if len(found)!=1 or found[0].strip().strip("\"'") not in allowed:
        sys.exit("Review existing "+name+" setting")
    return re.sub(pattern, name+"="+value, text)
s = update(s, "PROBOXAI_PLUGIN_IMAGE", new, [old])
if employee:
    s = update(s, "PROBOXAI_EMPLOYEE_IMAGE_WORKER", new, [old])
s = update(s, "PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS", "true", ["false",""], True)
source.with_name("candidate").write_text(s)
PY
cmp -s "$backup/previous" "$envfile" || fail "Concurrent service configuration change."
restore_env "$backup/candidate"
[[ $(setting "$imagevar") == "$candidate" && $(setting "$flag") == true &&
   $(setting "$empvar") == "${employee:+$candidate}" ]] || fail "Environment override detected."
api bash -euo pipefail -c '
  source /srv/proboxai/operator/config.sh
  [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
  export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
  bash "$4/deploy.sh" restart
' _ "$release" "$repo" "$state" "$stage"
verify
