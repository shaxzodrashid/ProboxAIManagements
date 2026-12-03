# Sourced by app2-stage-plugin-worker.sh in --stage-catalog mode.
limit_catalog_tasks() {
  # The host system manager controls this ancestor of the rootless daemon.
  # The separate system proboxai.service continues in its own cgroup.
  local unit="user@$uid.service" group dir current ceiling
  group=$(systemctl show "$unit" -p ControlGroup --value)
  [[ $group == /* && $group != / ]] || fail 'Cannot identify the service user manager cgroup.'
  dir=/sys/fs/cgroup/pids$group
  [[ -r $dir/pids.current && -r $dir/pids.max ]] || fail 'The service user manager has no kernel pids controller.'
  current=$(cat "$dir/pids.current")
  ceiling=$(cat "$dir/pids.max")
  [[ $current =~ ^[0-9]+$ && $current -lt 512 ]] || fail 'The user manager already uses the shared process budget.'
  [[ $ceiling == max || $ceiling =~ ^[0-9]+$ ]] || fail 'Cannot determine the existing process ceiling.'
  if [[ $ceiling == max || $ceiling -gt 512 ]]; then
    printf 'Setting %s TasksMax=512 (previous kernel ceiling: %s).\n' "$unit" "$ceiling"
    systemctl set-property "$unit" TasksMax=512
  fi
  ceiling=$(cat "$dir/pids.max")
  [[ $ceiling =~ ^[0-9]+$ && $ceiling -gt 0 && $ceiling -le 512 ]] || fail 'The system manager did not enforce the process ceiling.'
  catalog_capped_cgroup=$group
}

stage_curated_catalog() {
  local base_tag="probox-plugin-base:${base_image#sha256:}" tag base_hash
  if ! engine image inspect "$base_image" >/dev/null 2>&1; then
    # Only the operator reads the chosen image from the system engine.
    env -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock image save "$base_image" | engine image load
  fi
  engine tag "$base_image" "$base_tag"
  base_hash=$(engine run --rm --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
    --entrypoint sha256sum "$base_tag" /usr/local/bin/codex)
  [[ ${base_hash%% *} == "$digest" ]] || fail 'The tested base contains a different Codex executable.'
  mkdir -m 0755 "$stage/catalog"
  install -m 0644 "$catalog_dir/Dockerfile" "$catalog_dir/codex" "$stage/catalog/"
  tag="probox-plugin-catalog:app2-${release:0:12}-${base_image:7:12}"
  engine build --build-arg "WORKER_BASE=$base_tag" --tag "$tag" "$stage/catalog"
  image=$(engine image inspect --format '{{.Id}}' "$tag")
  # Use the same flags and entrypoints the API uses. --rm also collects the
  # disposable anonymous profile. The smoke test does not install for a user.
  engine run --rm -i --init --read-only --cap-drop=ALL --security-opt=no-new-privileges \
    --pids-limit=512 --tmpfs '/tmp:rw,nosuid,nodev' --volume /profile --env HOME=/profile \
    --env CODEX_HOME=/profile/.codex --workdir /tmp --entrypoint sh "$image" -es -- "${catalog_capped_cgroup:-}" <<'CHECK'
test "$(id -u)" != 0 && test -w "$CODEX_HOME"
if test -f /sys/fs/cgroup/cgroup.controllers; then
  mount=/sys/fs/cgroup
  member=$(awk -F: '$1 == "0" { print $3; exit }' /proc/self/cgroup)
else
  mount=/sys/fs/cgroup/pids
  member=$(awk -F: '$2 ~ /(^|,)pids(,|$)/ { print $3; exit }' /proc/self/cgroup)
fi
test -n "$member"
# With v1 Docker may mount just the worker's subtree, while /proc/self/cgroup
# still reports its full host path. Resolve that path relative to the mount root.
root=$(awk -v point="$mount" '$5 == point { print $4; exit }' /proc/self/mountinfo)
bounded=false
if test -n "${1:-}"; then
  case "$member" in "$1"|"$1"/*)
    echo "Verified container membership in capped host cgroup $1"
    bounded=true ;;
  esac
fi
case "$member" in
  "$root"|/) dir=$mount ;;
  *) if test "$root" = /; then
       dir="$mount$member"
     else
       case "$member" in "$root"/*) dir="$mount${member#"$root"}" ;; *) dir='' ;; esac
     fi ;;
esac
while test -d "$dir"; do
  if test -r "$dir/pids.max"; then
    cap=$(cat "$dir/pids.max")
    case "$cap" in ''|*[!0-9]*) ;; *)
      if test "$cap" -gt 0 && test "$cap" -le 512; then
        echo "Verified kernel PID ceiling: $cap at $dir"
        bounded=true
        break
      fi ;;
    esac
  fi
  test "$dir" != "$mount" || break
  dir=${dir%/*}
done
test "$bounded" = true || { echo 'Cannot verify a kernel PID ceiling on this container or its ancestors.' >&2; exit 1; }
codex plugin list --available --json > /tmp/catalog.json
node -e 'const x = require("/tmp/catalog.json"); if (x.installed.length || !x.available.some(p => p.pluginId === "notion@openai-api-curated")) process.exit(1); console.log("Fresh profile:", x.available.length, "packages")'
codex plugin add notion@openai-api-curated --json > /tmp/install.json
node -e 'const x = require("/tmp/install.json"); if (x.pluginId !== "notion@openai-api-curated" || !x.version) process.exit(1); console.log("Installed in disposable profile:", x.pluginId, x.version)'
CHECK
  # Check the actual native shell in the staged rootless image. A successful
  # plugin catalog or MCP handshake does not exercise Bubblewrap.
  (
    # Rootless Docker and the API may have separate /tmp mounts. The private
    # parent is service-owned and the worker sees a single read-only executable.
    local runtime
    runtime=$(as_worker mktemp -d "$user_home/.probox-plugin-stage.XXXXXXXX")
    trap 'as_worker rm -f -- "$runtime/bwrap" "$runtime/seccomp.json"; as_worker rmdir -- "$runtime"' EXIT
    as_worker tee "$runtime/bwrap" < "$catalog_dir/../plugin-session-bwrap" >/dev/null
    as_worker chmod 0555 "$runtime/bwrap"
    as_worker tee "$runtime/seccomp.json" < "$catalog_dir/../plugin-session-seccomp.json" >/dev/null
    engine run --rm -i --init --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
      --security-opt "seccomp=$runtime/seccomp.json" --pids-limit=512 \
      --mount "type=bind,source=$runtime/bwrap,target=/usr/local/bin/bwrap,readonly" \
      --tmpfs '/tmp:rw,nosuid,nodev' --tmpfs '/workspace:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700' \
      --volume /profile --env HOME=/profile --env CODEX_HOME=/profile/.codex \
      --workdir /workspace --entrypoint sh "$image" -es <<'CHECK_SHELL'
codex sandbox -c 'sandbox_mode="workspace-write"' -- sh -ec 'echo verified > shell-check && test ! -w /profile'
codex sandbox -c 'sandbox_mode="read-only"' -- sh -ec '
  test "$(cat shell-check)" = verified
  if touch readonly-check 2>/dev/null; then exit 1; fi'
echo 'PLUGIN_SESSION_SHELL=passed'
CHECK_SHELL
  )
}
