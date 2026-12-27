#!/usr/bin/env bash
# Run as root on app2. Preserve the selected Session CLI and existing worker configuration.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || fail "Expected root and the full v0.18.0 commit"
release=$1
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
tag=refs/tags/v0.18.0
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
   $(ref rev-parse origin/main) == "$release" ]] || fail "Expected GitHub main and annotated v0.18.0 at $release"
[[ $(ref branch --show-current) == main && -z $(ref status --porcelain) ]] || fail "Preserve local API changes first"
ref merge-base --is-ancestor HEAD "$release" || fail "API checkout diverged"
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]] || fail "Unexpected active release"
before=$(cat "$previous/.deployment-commit")
v16=a9c949b032ee246b86f090d55265b6a99b8bc56f
v17=c47bccb29bc11d309b4135853d28367a3d6e48e5
changes=(20261227020000_employee_image_review 20261227030000_employee_decisions)
case "$before" in
  "$v16") changes=(20261227000000_employee_pro 20261227010000_employee_reactions "${changes[@]}") ;;
  "$v17") ;;
  "$release") changes=() ;;
  *) fail "Expected v0.16.0, v0.17.0 or this release, found $before" ;;
esac
ref diff --quiet "$before" "$release" -- pnpm-lock.yaml deploy.sh || fail "Unexpected dependency or deployer changes"
if [[ $before != "$release" ]]; then
  expected=$(printf 'prisma/migrations/%s/migration.sql\n' "${changes[@]}")
  [[ $(ref diff --name-only "$before" "$release" -- prisma/migrations) == "$expected" ]] || fail "Unexpected migration set"
fi
verify_service() {
  local pid
  systemctl is-active --quiet proboxai.service || fail "API is not running"
  pid=$(systemctl show -p MainPID --value proboxai.service)
  [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -e "/proc/$pid/cwd") == "$1" ]] || fail "Running API differs from selected release"
}
verify_service "$previous"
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

app2_pg_backup() {
  local backup=${1:?backup directory required} image
  local -a engine=(docker -H unix:///var/run/docker.sock)
  image=$("${engine[@]}" inspect --type container -f '{{if .State.Running}}{{.Image}}{{end}}' proboxai-postgres-1)
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "PostgreSQL container is not running" >&2; return 1; }
  local -a client=("${engine[@]}" run --rm -i --pull=never --read-only --cap-drop=ALL --security-opt=no-new-privileges --user postgres)
  echo "Backing up the API database with the existing PostgreSQL image..."
  # Expand PG variable names inside the backup container.
  # shellcheck disable=SC2016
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

# Permit a retry after a prefix of the expected migrations. Use raw SQL for new fields
# because the previous release's Prisma client does not know them yet.
inspect_employee_schema() {
  runtime - "$1/prisma/migrations" "$2" "${changes[@]}" <<'NODE'
const { readdirSync, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const db = new (require("@prisma/client").PrismaClient)();
const [dir, mode, ...allowed] = process.argv.slice(2);
const changes = ["20261227000000_employee_pro", "20261227010000_employee_reactions",
  "20261227020000_employee_image_review", "20261227030000_employee_decisions"];
async function inspect() {
  const dirs = readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const rows = await db.$queryRawUnsafe('SELECT migration_name, finished_at, checksum FROM "_prisma_migrations" WHERE rolled_back_at IS NULL');
  const applied = new Map(rows.map(r => [r.migration_name, r.checksum]));
  const pending = dirs.filter(name => !applied.has(name)).sort();
  if (rows.length !== applied.size || rows.some(r => !r.finished_at || !dirs.includes(r.migration_name)) ||
      changes.some(name => !dirs.includes(name)) ||
      pending.length > allowed.length ||
      pending.join(",") !== allowed.slice(allowed.length - pending.length).join(",") ||
      (mode === "ready" && pending.length))
    throw Error("Unexpected migration history. Inspect the database before retrying.");
  for (const name of changes) {
    if (!applied.has(name)) continue;
    const sql = readFileSync(dir + "/" + name + "/migration.sql");
    if (applied.get(name) !== createHash("sha256").update(sql).digest("hex"))
      throw Error("Check migration checksum for " + name);
  }
  if (applied.has(changes[0])) {
    await db.$queryRawUnsafe('SELECT pro FROM "EmployeeRun" LIMIT 0');
    await db.$queryRawUnsafe('SELECT "expiresAt" FROM "EmployeeMemory" LIMIT 0');
    const triggers = await db.$queryRawUnsafe(`
      SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN ('O','A')
        AND pg_table_is_visible(tgrelid) AND starts_with(tgname::text, 'inbox_pro_')`);
    if (triggers.length !== 10) throw Error("Check employee source invalidation triggers");
  }
  if (applied.has(changes[1])) {
    await db.$queryRawUnsafe('SELECT reaction FROM "EmployeeMessage" LIMIT 0');
    const [checks] = await db.$queryRawUnsafe(`
      SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"EmployeeMessage"'::regclass
        AND conname = 'employee_reaction_owner' AND convalidated) AS guard,
        (SELECT count(*) FROM pg_trigger WHERE tgrelid = '"EmployeeMessage"'::regclass
          AND tgname IN ('inbox_change','inbox_message_update') AND tgenabled IN ('O','A')) AS triggers`);
    if (!checks.guard || checks.triggers !== 2n) throw Error("Check employee reaction constraint and triggers");
  }
  if (applied.has(changes[2])) {
    await db.$queryRawUnsafe('SELECT "imageReviewId", "imageApprovalHash" FROM "EmployeeWork" LIMIT 0');
  }
  if (applied.has(changes[3])) {
    await db.$queryRawUnsafe('SELECT "decisionProvider", "decisionFallback", "decisionReview" FROM "ProjectEmployee" LIMIT 0');
    await db.$queryRawUnsafe(`
      SELECT "workId", phase, "evidenceHash", "employeeId", variant, attempts, metrics, outcome, "createdAt"
      FROM "EmployeeDecisionObservation" LIMIT 0`);
    const [checks] = await db.$queryRawUnsafe(`
      SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"ProjectEmployee"'::regclass
        AND conname = 'ProjectEmployee_decisionProvider_check' AND convalidated) AS guard,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"EmployeeDecisionObservation"'::regclass
          AND conname = 'EmployeeDecisionObservation_workId_fkey' AND convalidated AND confdeltype = 'c') AS cascade,
        EXISTS (SELECT 1 FROM pg_index WHERE indrelid = '"EmployeeDecisionObservation"'::regclass
          AND indexrelid = '"EmployeeDecisionObservation_employeeId_variant_createdAt_idx"'::regclass
          AND indisvalid AND indisready) AS indexed`);
    if (!checks.guard || !checks.cascade || !checks.indexed) throw Error("Check employee decision constraints and index");
  }
  if (mode === "idle") {
    const turns = await db.proboxAiTurn.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
    const leases = await db.employeeWork.count({ where: { state: "leased", leaseUntil: { gt: new Date() } } });
    if (turns || leases) throw Error("Wait for active turns and employee leases to finish.");
  }
  console.log(pending.join(",") || "none");
}
inspect().finally(() => db.$disconnect());
NODE
}

if [[ $before != "$release" ]]; then
  cd "$previous"
  runtime -e '
    if (process.env.PROBOXAI_EMPLOYEE_WORKER==="off" || (process.env.PROBOXAI_EMPLOYEE_LANE ?? "both")!=="both")
      throw Error("Drain and coordinate separate employee consumers before upgrading");
    if (process.argv[1] === process.argv[2] && process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS?.trim())
      throw Error("Leave PROBOXAI_EMPLOYEE_PRO_PROJECTS empty when upgrading from v0.16.0");
  ' "$before" "$v16"
  stage=$(api mktemp -d "$state/release-0180.XXXXXXXX")
  trap 'api rm -rf -- "$stage"' EXIT
  ref archive "$release" deploy.sh prisma scripts/inspect-employee-rollout.mjs | api tar -x -C "$stage"
  api ln -s "$previous/node_modules" "$stage/node_modules"
  api ln -s "$previous/dist" "$stage/dist"
  cli="$previous/node_modules/prisma/build/index.js"
  [[ -f $cli ]] || fail "Missing Prisma CLI"

  api touch "$state/deploy.lock"
  exec 7<"$state/deploy.lock"
  flock -n 7 || fail "Another deployment is running"
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  pending=$(inspect_employee_schema "$stage" idle)
  echo "Pending migrations: $pending"
  if [[ $pending != none ]]; then
    install -d -m 0700 /var/backups/proboxai-rollouts
    backup=$(mktemp -d /var/backups/proboxai-rollouts/employee-decisions.XXXXXXXX)
    app2_pg_backup "$backup"
    echo "Verified database archive: $backup/database.dump"
    recheck=$(inspect_employee_schema "$stage" idle)
    [[ $recheck == "$pending" ]] || fail "Preflight changed during backup"
    runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
  fi
  runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
  inspect_employee_schema "$stage" ready >/dev/null
  runtime "$stage/scripts/inspect-employee-rollout.mjs" idle >/dev/null
  [[ $(readlink -e "$state/current") == "$previous" ]] || fail "Active release changed"
  # deploy.sh acquires the same lock, prepares the candidate and checks idle
  # state again before and after stopping the service.
  flock -u 7
  # shellcheck disable=SC2016
  api bash -euo pipefail -c '
    source /srv/proboxai/operator/config.sh
    [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" && ${PROBOX_DEPLOY_REMOTE:-origin} == origin ]]
    export PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_CODEX_BUNDLE="$4"
    export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
    bash "$5/deploy.sh" restart
  ' _ "$release" "$repo" "$state" "$bundle" "$stage"
fi

cd "$state/current"
[[ $(cat .deployment-commit) == "$release" && $(readlink -e .codex-runtime) == "$bundle" ]] ||
  fail "Unexpected active API or CLI"
verify_service "$(pwd -P)"
inspect_employee_schema "$PWD" ready >/dev/null
echo "Verified employee migrations, triggers, review fields and decision storage"
runtime scripts/inspect-employee-rollout.mjs ready
for url in http://127.0.0.1:3000 https://agent.probox.uz; do
  curl -q -fsS --retry 2 --connect-timeout 10 --max-time 30 "$url/api/v1/health/ready" |
    "$node" -e '
      const r=JSON.parse(require("fs").readFileSync(0));
      if(r.service!=="proboxai" || r.status!=="ok" || r.dependencies?.postgres!=="ok" || r.dependencies?.minio!=="ok")
        throw Error("Backend dependencies not ready");
    '
  curl -q -fsS --compressed --retry 2 --connect-timeout 10 --max-time 90 "$url/api/v1/docs-json" |
    "$node" -e '
      const doc=JSON.parse(require("fs").readFileSync(0));
      if(doc.info?.version!=="0.18.0") throw Error("Unexpected API version");
      const inbox = doc.paths["/api/v1/projects/{projectId}/employee"]?.get?.responses?.["200"];
      const views = inbox?.content?.["application/json"]?.schema?.oneOf;
      for (const i of [0, 1]) {
        const view = views?.[i]?.properties;
        const settings = view?.employee?.properties;
        const runtime = view?.runtime?.properties;
        const work = view?.runs?.items?.properties?.work?.items;
        if (!settings?.decisionProvider?.nullable || !settings.decisionProvider.enum?.includes("off") ||
            settings.decisionFallback?.type !== "boolean" || settings.decisionReview?.type !== "boolean" ||
            !["openai", "deepmind"].every(p => settings.decisionProvider.enum.includes(p) &&
              runtime?.decisionProviders?.items?.enum?.includes(p) && runtime?.defaultDecisionProvider?.enum?.includes(p)))
          throw Error("Missing employee decision settings or provider options");
        if (work?.properties?.imageReviewId?.format !== "uuid" || work.required?.includes("imageReviewId"))
          throw Error("Missing optional image review ID");
        const message = view.messages?.items;
        const key = message?.properties?.workId;
        if (key?.format !== "uuid" || !key.nullable || message.required?.includes("workId"))
          throw Error("Missing optional employee message workId");
        const reaction = message.properties.reaction;
        if (reaction?.type !== "string" || reaction.maxLength !== 32 || message.required?.includes("reaction"))
          throw Error("Missing optional employee reaction");
      }
    '
  echo "Verified readiness, API version, decision settings and image reviews at $url"
done
echo "APP2 OK: API 0.18.0 at $release, Session CLI 0.179.0 at $bundle"
