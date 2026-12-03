#!/usr/bin/env bash
# Run from the app2 root console. Stage the project marketplace worker before activation.
set -euo pipefail
fail() { printf 'STOP: %s\n' "$*" >&2; exit 1; }
case "$#:${1:-}" in
  0:) mode=rootless ;;
  1:--system-docker-smoke) mode=system-smoke ;;
  2:--stage-catalog) mode=catalog ;;
  *) fail 'Usage: bash app2-stage-plugin-worker.sh [--system-docker-smoke | --stage-catalog sha256:TESTED_BASE_IMAGE]' ;;
esac
if [[ $mode == catalog ]]; then
  base_image=$2
  [[ $base_image =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Supply the image ID from the operator worker smoke test.'
  catalog_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/curated-catalog" && pwd -P)
  [[ -r $catalog_dir/Dockerfile && -r $catalog_dir/codex ]] || fail 'Missing catalog build files.'
  # shellcheck source=curated-catalog/stage.sh
  source "$catalog_dir/stage.sh"
fi
[[ $(id -u) == 0 ]] || fail 'Run this from the app2 root console.'
account=proboxai
repo=/srv/proboxai/api
uid=$(id -u "$account")
user_home=$(getent passwd "$account" | cut -d: -f6)
runtime=/run/user/$uid
socket=unix://$runtime/docker.sock
pid=$(systemctl show proboxai.service -p MainPID --value)
[[ $pid =~ ^[0-9]+$ && $pid -gt 1 ]] || fail 'The ProboxAI service is not running.'
release=$(cat "/proc/$pid/cwd/.deployment-commit")
[[ $release =~ ^[a-f0-9]{40}$ ]] || fail 'Cannot identify the active release commit.'
recipe_revision=${PROBOXAI_PLUGIN_WORKER_REVISION:-$release}
[[ $recipe_revision =~ ^[a-f0-9]{40}$ ]] || fail 'The worker recipe revision must be a full Git commit.'
# Check the static app2 binary against the previously recorded operator verification.
binary=$(python3 - "$pid" <<'PY'
import os, sys
with open("/proc/" + sys.argv[1] + "/environ", "rb") as f:
    for field in f.read().split(b"\0"):
        if field.startswith(b"PROBOXAI_CODEX_BIN="):
            print(os.fsdecode(field.split(b"=", 1)[1]))
            break
PY
)
binary=${binary:-/srv/proboxai/codex-releases/0.169.0-395a6b9a02277b6d/bin/codex}
digest=12d4fbe291da2e4b475f99d424e9370e64624ca80c40965bd66ec41c956ea6e7
[[ $binary == /* && -f $binary && -x $binary ]] || fail 'Cannot locate the verified static Codex binary.'
cd /
stage=$(mktemp -d /tmp/probox-plugin-build.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
chmod 0755 "$stage"
runuser -u "$account" -- git -C "$repo" show "$recipe_revision:deploy/plugin-worker.Dockerfile" > "$stage/Dockerfile"
# app2 v0.4.4 uses a BuildKit-only COPY. Adapt only that reviewed release recipe.
if [[ $(git hash-object --no-filters "$stage/Dockerfile") == 6a19e81a983f114a76aaf44cf1202330c4292128 ]]; then
  # The stat command is evaluated by Docker inside the image.
  # shellcheck disable=SC2016
  sed -i '/^COPY --chmod=0755 codex \/usr\/local\/bin\/codex$/c\
COPY codex /usr/local/bin/codex\
RUN test "$(stat -c %a /usr/local/bin/codex)" = 755 || chmod 0755 /usr/local/bin/codex' "$stage/Dockerfile"
fi
install -m 0755 "$binary" "$stage/codex"
printf '%s  %s\n' "$digest" "$stage/codex" | sha256sum -c -
chmod 0644 "$stage/Dockerfile"
recipe=$(git hash-object --no-filters "$stage/Dockerfile")
editor_recipe=3787454a141bfe6618bb51e25958bef8f7e31402
if [[ $recipe == "$editor_recipe" && $mode != catalog ]]; then
  editor_repo=/srv/proboxai/image-editor-src
  editor_commit=24d401800be0060d913349cfcc85e9cab101106e
  runuser -u "$account" -- git -c safe.directory="$editor_repo" -c core.autocrlf=false -c tar.umask=0002 \
    -C "$editor_repo" archive --format=tar "$editor_commit" > "$stage/image-editor.tar"
  echo '30cc9c4986d6f59fa81ead41de3dad68b0b972ac7aefec0355859c30e54ec8a8  image-editor.tar' | (cd "$stage" && sha256sum -c -)
  tar -xOf "$stage/image-editor.tar" deploy/app2/verify-codex.py > "$stage/verify-editor.py"
  chmod 0644 "$stage/image-editor.tar"
fi

build_and_test_worker() {
  local tag
  tag="probox-plugin-worker:app2-${recipe_revision:0:12}-${digest:0:12}"
  engine build --tag "$tag" "$stage"
  image=$(engine image inspect --format '{{.Id}}' "$tag")
  local -a worker_flags=(--rm --init --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=512
    --tmpfs '/tmp:rw,nosuid,nodev' --volume /profile --env HOME=/profile --env CODEX_HOME=/profile/.codex --workdir /tmp)
  # Host cgroup namespaces can expose the process's full path; private ones usually report /.
  engine run -i "${worker_flags[@]}" --entrypoint sh "$image" -es <<'CHECK_RUNTIME'
test "$(id -u)" != 0 && test -w /profile/.codex || { echo 'Worker profile permissions failed.' >&2; exit 1; }
if test -f /sys/fs/cgroup/cgroup.controllers; then
  mount=/sys/fs/cgroup
  member=$(awk -F: '$1 == "0" { print $3; exit }' /proc/self/cgroup)
else
  mount=/sys/fs/cgroup/pids
  member=$(awk -F: '$2 ~ /(^|,)pids(,|$)/ { print $3; exit }' /proc/self/cgroup)
fi
for limit in "$mount${member%/}/pids.max" "$mount/pids.max"; do
  test -r "$limit" || continue
  if test "$(cat "$limit")" = 512; then
    echo 'Worker process limit: 512'
    exit 0
  fi
  break
done
echo 'Could not verify the effective worker process limit of 512.' >&2
exit 1
CHECK_RUNTIME
  engine run "${worker_flags[@]}" --entrypoint codex "$image" plugin list --available --json > "$stage/catalog.json"
  python3 - "$stage/catalog.json" "$recipe" "$editor_recipe" <<'CHECK_CATALOG'
import json, sys
with open(sys.argv[1]) as catalog_file:
    catalog = json.load(catalog_file)
installed, available = catalog["installed"], catalog["available"]
assert isinstance(installed, list) and isinstance(available, list)
if sys.argv[2] == sys.argv[3]:
    selector = "image-editor@image-editor-local"
    assert any(p["pluginId"] == selector for p in available), "Missing Image Editor marketplace entry"
    assert all(p["pluginId"] != selector for p in installed), "Image Editor must be opt-in per project"
print("catalog: installed=%d available=%d" % (len(installed), len(available)))
CHECK_CATALOG
  if [[ $recipe == "$editor_recipe" ]]; then
    # Start with an empty profile, install via the catalog and run the upstream editor acceptance test.
    engine run -i "${worker_flags[@]}" --network none --tmpfs /workspace:rw,nosuid,nodev,mode=1777 \
      --entrypoint sh "$image" -ec '
      codex plugin add image-editor@image-editor-local --json </dev/null >/dev/null
      exec python - /usr/local/bin/codex /workspace' < "$stage/verify-editor.py"
    echo 'IMAGE_EDITOR_MARKETPLACE=passed'
  fi
}

if [[ $mode == system-smoke ]]; then
  # Verify the release build recipe before handing its build context to the system daemon.
  [[ $recipe == f430eb5fe97bc3d60dacfc1b2b8cd119c2f65307 || $recipe == "$editor_recipe" ]] || fail 'The Dockerfile differs from the reviewed worker recipes for the legacy builder.'
  engine() { env -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock "$@"; }
  engine info --format 'Docker {{.ServerVersion}}, cgroup version {{.CgroupVersion}}, driver {{.CgroupDriver}}'
  build_and_test_worker
  printf 'SYSTEM_DOCKER_SMOKE=passed\nTESTED_IMAGE=%s\n' "$image"
  exit 0
fi

if [[ $(stat -fc %T /sys/fs/cgroup) != cgroup2fs ]]; then
  [[ $mode == catalog && -d /sys/fs/cgroup/pids ]] || fail 'A v1 host needs --stage-catalog and the kernel pids controller, or use --system-docker-smoke for an operator-only test.'
fi
[[ $(cat /proc/sys/user/max_user_namespaces) -gt 0 ]] || fail 'User namespaces are disabled on this host.'
# Keep any existing mappings. Allocate missing ranges from the configured local pools,
# excluding assigned ranges and account/group IDs visible to this host.
python3 - "$account" "$uid" <<'PY'
import pathlib, subprocess, sys
account, uid = sys.argv[1:]
def lines(path):
    return [line.partition("#")[0].strip() for line in pathlib.Path(path).read_text().splitlines()]
providers = [line.split(":", 1)[1].split() for line in lines("/etc/nsswitch.conf") if line.startswith("subid:")]
if any(p != ["files"] for p in providers):
    sys.exit("STOP: subordinate IDs are managed by an external identity provider.")
settings = dict(line.split()[:2] for line in lines("/etc/login.defs") if len(line.split()) >= 2)
args = []
for kind, db in [("uid", "passwd"), ("gid", "group")]:
    records = [row.split(":") for row in lines("/etc/sub" + kind) if row]
    own = [int(size) for name, _, size in records if name in (account, uid)]
    if own:
        if max(own) < 65536:
            sys.exit("STOP: existing sub" + kind + " allocation needs operator review.")
        continue
    used = [(int(start), int(start) + int(size) - 1) for _, start, size in records]
    for row in subprocess.check_output(["getent", db]).decode().splitlines():
        real = int(row.split(":")[2])
        used.append((real, real))
    start = int(settings.get("SUB_" + kind.upper() + "_MIN", "100000"))
    limit = int(settings.get("SUB_" + kind.upper() + "_MAX", "600100000"))
    for low, high in sorted(used):
        if start + 65535 < low:
            break
        if high >= start:
            start = high + 1
    end = start + 65535
    if end > limit:
        sys.exit("STOP: no free 65536-ID block for sub" + kind)
    args += ["--add-sub" + kind + "s", f"{start}-{end}"]
if args:
    subprocess.run(["usermod", *args, account], check=True)
PY
loginctl enable-linger "$account"
systemctl start "user@$uid.service"
if [[ $mode == catalog && $(stat -fc %T /sys/fs/cgroup) != cgroup2fs ]]; then
  limit_catalog_tasks
fi
# The setup tool selects a Docker context. Keep its client settings private to this worker.
client_config=$user_home/.config/proboxai-plugin-docker
as_worker() {
  runuser -u "$account" -- env -u DOCKER_CONTEXT \
    HOME="$user_home" XDG_RUNTIME_DIR="$runtime" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" DOCKER_CONFIG="$client_config" "$@"
}
as_worker mkdir -p -m 0700 "$client_config"
engine() { as_worker docker --host "$socket" "$@"; }
if ! engine info >/dev/null 2>&1; then
  as_worker dockerd-rootless-setuptool.sh install --force
  as_worker systemctl --user start docker.service
fi
engine info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless' || fail 'The selected daemon is not rootless.'
engine info --format 'Docker {{.ServerVersion}}, cgroup driver {{.CgroupDriver}}'
if [[ $mode == catalog ]]; then
  stage_curated_catalog
else
  build_and_test_worker
fi
printf 'WORKER_STAGE=passed\nDOCKER_HOST=%s\nPROBOXAI_PLUGIN_IMAGE=%s\n' "$socket" "$image"
