#!/usr/bin/env bash
# One-time upgrade from the app2 v0.4.19 installation. Run from the root console.
set -Eeuo pipefail
umask 077
release=${1:?Supply the published full commit}
mode=${2:---inspect}
[[ $# -le 2 && $(id -u) == 0 && $release =~ ^[a-f0-9]{40}$ && ( $mode == --inspect || $mode == --deploy ) ]]
base=f3a7d1a19fae838ef6705bb82217e177d52e9073
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
service=proboxai.service
node=/usr/local/bin/node
home=$(getent passwd proboxai | cut -d: -f6)
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
envs=(--env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env)
runtime() { api env -i HOME="$home" PATH="$PATH" "$node" "${envs[@]}" "$@"; }
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || { echo 'Another app2 cutover is running'; exit 1; }
ref fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.5.0:refs/tags/v0.5.0
[[ $(ref cat-file -t refs/tags/v0.5.0) == tag ]]
[[ $(ref rev-parse 'v0.5.0^{commit}') == "$release" ]]
ref merge-base --is-ancestor "$base" "$release"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* && -f "$previous/.deployment-commit" ]]
api /srv/proboxai/operator/proboxai-deploy status
exec 8<"$state/deploy.lock"
flock -n 8 || { echo 'Another service operation is running'; exit 1; }
[[ $(readlink -e "$state/current") == "$previous" ]]
verify() {
  local url
  for url in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
      python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --retry 2 --connect-timeout 10 --max-time 100 "$url/api/v1/docs-json" |
      python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.5.0" and "autoReview" in x["components"]["schemas"]["EmployeeSettingsDto"]["properties"] and "semanticRouting" in json.dumps(x["paths"]["/api/v1/projects/{projectId}/employee"]["get"]["responses"]["200"]) and any(q["name"]=="sinceVersion" for q in x["paths"]["/api/v1/projects/{projectId}/employee"]["get"]["parameters"])'
    echo "Health, v0.5.0 and employee contracts verified at $url"
  done
  cd "$state/current"
  runtime scripts/inspect-employee-rollout.mjs ready
  runtime scripts/check-employee-models.mjs || echo 'Check shared provider configuration.'
  echo "Verified v0.5.0 $release. Provider billing and real Session execution were not probed."
}
if [[ $(cat "$previous/.deployment-commit") == "$release" ]]; then verify; exit 0; fi
[[ $(cat "$previous/.deployment-commit") == "$base" && $(ref rev-parse origin/main) == "$release" ]]
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain --untracked-files=all) ]]
[[ $(ref rev-parse HEAD) == "$base" || $(ref rev-parse HEAD) == "$release" ]]
app2_pg_backup() {
  local backup=${1:?backup directory required} image
  local -a engine=(docker -H unix:///var/run/docker.sock)
  image=$("${engine[@]}" inspect --type container -f '{{if .State.Running}}{{.Image}}{{end}}' proboxai-postgres-1)
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "PostgreSQL container is not running" >&2; return 1; }
  local -a client=("${engine[@]}" run --rm -i --pull=never --read-only --cap-drop=ALL --security-opt=no-new-privileges --user postgres)
  echo "Backing up the API database with the existing PostgreSQL image..."
  runtime -e '
    let u; try { u = new URL(process.env.DATABASE_URL); } catch { throw Error("Invalid DATABASE_URL"); }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!["postgresql:","postgres:"].includes(u.protocol) || !["127.0.0.1","localhost","::1"].includes(host) ||
        ["host","hostaddr","port","dbname","service"].some(k => u.searchParams.has(k)))
      throw Error("Unexpected app2 database target; stopping before migration");
    const v = [host,u.port || "5432",decodeURIComponent(u.pathname.slice(1)),decodeURIComponent(u.username),
               decodeURIComponent(u.password),u.searchParams.get("sslmode") || process.env.PGSSLMODE || "prefer"];
    if (!v[2] || !v[3] || v.some(x => x.includes("\0"))) throw Error("Invalid database connection fields");
    process.stdout.write(v.join("\0") + "\0");
  ' | "${client[@]}" --network=host --entrypoint=bash "$image" -euc '
    for k in PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD PGSSLMODE; do
      IFS= read -r -d "" "$k"
      export "$k"
    done
    exec pg_dump --no-password --format=custom
  ' > "$backup/database.dump.partial"
  test -s "$backup/database.dump.partial"
  echo "Checking the archive without connecting to a database..."
  "${client[@]}" --network=none --entrypoint=pg_restore "$image" --list \
    < "$backup/database.dump.partial" > "$backup/database.contents"
  "${client[@]}" --network=none --entrypoint=pg_restore "$image" --file=/dev/null \
    < "$backup/database.dump.partial"
  mv -- "$backup/database.dump.partial" "$backup/database.dump"
  (cd "$backup" && sha256sum database.dump > database.dump.sha256)
}

# Compile and test the exact archive while the old API is still available.
candidate=$(api mktemp -d "$state/releases/$release.XXXXXXXX")
log=$(api mktemp "$state/logs/employee-0.5.0.XXXXXXXX")
ref archive "$release" | api tar -xf - -C "$candidate"
api chmod 0555 "$candidate/deploy/plugin-session-bwrap"
api bash -ec 'printf "%s\n" "$2" > "$1/.deployment-commit"; echo 0.5.0 > "$1/.deployment-openapi-version"' _ "$candidate" "$release"
cd "$candidate"
echo "Building and testing $release with v0.4.19 online. Private preparation log: $log"
api env -i HOME="$home" PATH="$PATH" NODE_ENV=test COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_DEFAULT_TO_LATEST=0 COREPACK_ENABLE_AUTO_PIN=0 DATABASE_URL='postgresql://build_only@127.0.0.1:1/build_only' bash -euc '
  pnpm install --frozen-lockfile --prod=false
  pnpm prisma:generate
  pnpm release:check -- --artifact
  pnpm deploy:check
  pnpm deploy:test
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm build
  test -s dist/main.js
  test "$(/usr/local/bin/node -p "require(\"./package.json\").version")" = 0.5.0
' >>"$log" 2>&1 || { echo "Preparation failed, service unchanged. See $log"; exit 1; }
runtime scripts/inspect-employee-rollout.mjs inspect
runtime -e '
  const image=process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER;
  if (image && image!==process.env.PROBOXAI_PLUGIN_IMAGE) throw Error("Image Editor worker pin changed.");
  if ((process.env.PROBOXAI_EMPLOYEE_LANE || "both") !== "both") throw Error("Coordinate the separate worker services before migration.");
'
if [[ $mode == --inspect ]]; then echo "Inspection complete. Service and database unchanged."; exit 0; fi
runtime scripts/inspect-employee-rollout.mjs idle
[[ $(readlink -e "$state/current") == "$previous" && -z $(ref status --porcelain --untracked-files=all) ]]
[[ $(ref rev-parse origin/main) == "$release" ]]
ref merge --ff-only "$release"
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/employee-conversation.XXXXXXXX)
select_release() {
  api ln -s -- "$1" "$state/current.next.$$"
  api mv -Tf -- "$state/current.next.$$" "$state/current"
}
recover() {
  local code=$?
  trap - EXIT INT TERM
  if (( code != 0 )); then
    echo "Cutover failed. Inspect $log and $backup." >&2
    if [[ $(readlink -e "$state/current") == "$candidate" ]]; then
      systemctl stop "$service" || exit 1
      # A 0.4 worker can misinterpret 0.5 chat as a billable assignment.
      echo "Candidate stopped. Verify new inbox work and receipts before restoring a compatible API and worker." >&2
      exit "$code"
    fi
    if [[ $(readlink -e "$state/current") == "$previous" ]]; then
      systemctl start "$service" || echo "Check the previous service manually." >&2
      echo "Previous runtime selected. Database changes are not reversed. Check employee work before retry." >&2
    fi
  fi
  exit "$code"
}
trap recover EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo 'Stopping the embedded consumer and rechecking for in-flight work.'
systemctl stop "$service"
if systemctl is-active --quiet "$service"; then exit 1; fi
runtime scripts/inspect-employee-rollout.mjs idle
app2_pg_backup "$backup"
echo "Verified database archive: $backup/database.dump"
runtime node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma
runtime node_modules/prisma/build/index.js migrate status --schema prisma/schema.prisma
runtime scripts/inspect-employee-rollout.mjs ready
select_release "$candidate"
systemctl start "$service"
healthy=0
for ((i=0;i<60;i++)); do
  if systemctl is-active --quiet "$service" &&
    curl -fsS --connect-timeout 2 --max-time 4 http://127.0.0.1:3000/api/v1/health/ready 2>/dev/null |
      python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))' 2>/dev/null &&
    curl -fsS --connect-timeout 2 --max-time 5 http://127.0.0.1:3000/api/v1/docs-json 2>/dev/null |
      python3 -c 'import json,sys; assert json.load(sys.stdin)["info"]["version"]=="0.5.0"' 2>/dev/null; then
    healthy=1
    break
  fi
  sleep 1
done
[[ $healthy == 1 ]]
if [[ $(runtime -p 'process.env.BROWSER_SESSIONS_ENABLED === "true" ? "yes" : "no"') == yes ]]; then
  api "$node" scripts/verify-browser-catalog-gateway.mjs http://127.0.0.1:3000 0.5.0
fi
trap - EXIT INT TERM
api bash -ec 'printf "%s 0.5.0 %s\n" "$(date -u +%Y%m%dT%H%M%SZ)" "$2" >> "$1/deployments.log"' _ "$state" "$release"
echo "v0.5.0 active. Previous release retained at $previous."
verify
