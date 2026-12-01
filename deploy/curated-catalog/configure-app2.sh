#!/usr/bin/env bash
# Run after the catalog stage succeeds, before the normal backend deployment.
set -euo pipefail
[[ $(id -u) == 0 && $# == 1 && $1 =~ ^sha256:[0-9a-f]{64}$ ]] || {
  echo 'Usage (app2 root): bash configure-app2.sh sha256:STAGED_CATALOG_IMAGE' >&2; exit 2;
}
image=$1
account=proboxai
socket=unix:///run/user/$(id -u "$account")/docker.sock
engine() { runuser -u "$account" -- env -u DOCKER_CONTEXT docker --host "$socket" "$@"; }
engine info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless'
[[ $(engine image inspect "$image" --format '{{.Id}}') == "$image" ]]
engine run --rm --init --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit=512 --tmpfs '/tmp:rw,nosuid,nodev' --volume /profile --env HOME=/profile \
  --env CODEX_HOME=/profile/.codex --workdir /tmp --entrypoint codex "$image" plugin list --available --json |
  python3 -c 'import json,sys; assert any(p["pluginId"] == "notion@openai-api-curated" for p in json.load(sys.stdin)["available"])'
pid=$(systemctl show proboxai.service -p MainPID --value)
[[ $pid =~ ^[1-9][0-9]+$ && -r /proc/$pid/environ ]]
python3 - "$image" "$socket" "$pid" <<'PY'
import fcntl, os, pathlib, re, secrets, stat, sys, tempfile
path = pathlib.Path("/etc/proboxai/proboxai.env")
lock = os.open(path.with_name(".plugin-env.lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(lock, fcntl.LOCK_EX)
metadata = path.lstat()
if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o007:
    sys.exit("STOP: expected an existing private regular service environment file.")
original = path.read_text()
values = {
    "PROBOXAI_PLUGIN_IMAGE": sys.argv[1],
    "PROBOXAI_PLUGIN_DOCKER_HOST": sys.argv[2],
    "PROBOXAI_PLUGIN_CALLBACK_URL": "https://agent.probox.uz/api/v1/plugins/oauth/callback",
}
active = dict(field.split(b"=", 1) for field in pathlib.Path("/proc", sys.argv[3], "environ").read_bytes().split(b"\0") if b"=" in field)
key = "PROBOXAI_PLUGIN_CREDENTIAL_KEY"
matches = re.findall(r"^\s*" + key + r"=([^\n]*)$", original, re.M)
if len(matches) > 1:
    sys.exit("STOP: multiple plugin credential keys in the service environment file.")
existing = matches[0].strip().strip("'\u0022") if matches else ""
running = active.get(key.encode(), b"").decode()
if existing and running and existing != running:
    sys.exit("STOP: stored and running plugin credential keys differ; reconcile before activation.")
if not existing and not running:
    values[key] = secrets.token_urlsafe(32)
elif not re.fullmatch(r"[A-Za-z0-9_-]{43}", existing or running):
    sys.exit("STOP: the existing plugin credential key needs operator review.")
elif not existing:
    values[key] = running
updated = original
for name, value in values.items():
    pattern = r"^[ \t]*" + name + r"=[^\n]*$"
    updated, count = re.subn(pattern, name + "=" + value, updated, flags=re.M)
    if count > 1:
        sys.exit("STOP: multiple entries for " + name)
    if not count:
        updated = updated.rstrip("\n") + "\n" + name + "=" + value + "\n"
if updated == original:
    print("Plugin environment is already configured.")
else:
    with tempfile.NamedTemporaryFile(prefix=".pre-plugin-", dir=path.parent, delete=False) as backup:
        backup.write(original.encode())
    with tempfile.NamedTemporaryFile(mode="w", prefix=".plugin-", dir=path.parent, delete=False) as pending:
        pending.write(updated)
        pending.flush()
        os.fsync(pending.fileno())
        os.fchown(pending.fileno(), metadata.st_uid, metadata.st_gid)
        os.fchmod(pending.fileno(), stat.S_IMODE(metadata.st_mode))
    if path.read_text() != original:
        os.unlink(pending.name)
        sys.exit("STOP: service environment changed concurrently.")
    os.replace(pending.name, path)
    print("Plugin environment configured. Previous contents saved in", backup.name)
PY
