bash <<'PROBOX_VERCEL'
set -Eeuo pipefail
umask 077
[[ $EUID == 0 ]]
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || { echo 'Another app2 deployment is running.'; exit 1; }
cd /srv/proboxai/deploy/current
unit=proboxai.service
file=/etc/proboxai/proboxai.env
origin=https://proboxai-frontend.vercel.app
systemctl is-active --quiet "$unit"
check_origin() {
  curl -fsS --max-time 12 -H "Origin: $origin" -H 'Sec-Fetch-Site: same-origin' \
    "$1/api/v1/browser/session" | python3 -Ic 'import json,sys; s=json.load(sys.stdin); assert s["authenticated"] is False and s["csrfToken"]'
}
if ! check_origin http://127.0.0.1:3000 2>/dev/null; then
  [[ -f "$file" && ! -L "$file" ]]
  runtime() {
    runuser -u proboxai -- env -i PATH="$PATH" HOME="$(getent passwd proboxai | cut -d: -f6)" \
      /usr/local/bin/node --env-file=/etc/proboxai/{proboxai,database,minio,anthropic,telegram}.env "$@"
  }
  runtime scripts/inspect-employee-rollout.mjs idle >/dev/null
  pid=$(systemctl show -p MainPID --value "$unit")
  backup=$(mktemp -d /etc/proboxai/.vercel-backup.XXXXXXXX)
  cp -p "$file" "$backup/original"
  cp -p "$file" "$backup/candidate"
  python3 -I - "$pid" "$origin" "$backup/candidate" <<'PY'
from pathlib import Path
import re, sys
pid, url, dest = sys.argv[1:]
env = dict(p.split(b'=',1) for p in Path('/proc',pid,'environ').read_bytes().split(b'\0') if b'=' in p)
origin = url.encode()
items = (env.get(b'BROWSER_SESSION_ORIGINS',b'').strip() or env.get(b'BROWSER_SESSION_ORIGIN',b'')).split(b',')
items = list(dict.fromkeys([s.strip() for s in items]+[origin]))
if not all(re.fullmatch(rb'https://(?:[a-zA-Z0-9.-]+|\[::1\])(?::[0-9]+)?', x) for x in items):
    raise SystemExit('Review existing browser origins first. No changes made.')
path=Path(dest)
data=path.read_bytes()
key=b'BROWSER_SESSION_ORIGINS'
pattern=rb'(?m)^[ \t]*(?:export[ \t]+)?'+key+rb'[ \t]*=[^\r\n]*'
if len(re.findall(pattern,data))>1:
    raise SystemExit('Duplicate browser origin settings. No changes made.')
value=key+b'='+b','.join(items)
path.write_bytes(re.sub(pattern,value,data) if re.search(pattern,data) else data+b'\n'+value+b'\n')
PY
  cmp -s "$file" "$backup/original"
  rollback() {
    trap - ERR
    echo "Restoring original settings from $backup"
    cp -p "$backup/original" "$backup/restore"
    mv -f "$backup/restore" "$file"
    systemctl restart "$unit"
    exit 1
  }
  echo "Private backup in $backup"
  mv -f "$backup/candidate" "$file"
  trap rollback ERR
  runtime -e 'if (!process.env.BROWSER_SESSION_ORIGINS?.split(",").includes(process.argv[1])) process.exit(1)' "$origin"
  systemctl restart "$unit"
  for i in {1..60}; do
    if curl -fsS --max-time 3 http://127.0.0.1:3000/api/v1/health/ready >/dev/null 2>&1; then break; fi
    sleep 2
  done
  curl -fsS --max-time 5 http://127.0.0.1:3000/api/v1/health/ready >/dev/null
  check_origin http://127.0.0.1:3000
  trap - ERR
  echo 'Backend ready and Vercel origin accepted.'
fi
check_origin https://agent.probox.uz
echo 'Public API accepts the Vercel origin.'
PROBOX_VERCEL
