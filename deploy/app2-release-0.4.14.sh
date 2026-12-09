#!/usr/bin/env bash
# Run in the app2 root console with the published backend commit.
set -euo pipefail
umask 077
release=${1:?Supply the full backend release commit}
[[ $(id -u) == 0 && $release =~ ^[0-9a-f]{40}$ ]]
repo=/srv/proboxai/api
state=/srv/proboxai/deploy
api() { runuser -u proboxai -- "$@"; }
ref() { api git -C "$repo" "$@"; }
exec 9>/run/lock/proboxai-app2-cutover.lock
flock -n 9 || { echo 'Another app2 cutover is running'; exit 1; }
ref fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.14:refs/tags/v0.4.14
[[ $(ref rev-parse origin/main) == "$release" && $(ref rev-parse 'v0.4.14^{commit}') == "$release" ]]
previous=$(readlink -e "$state/current")
[[ $previous == "$state/releases/"* ]]
node=/usr/local/bin/node
home=$(getent passwd proboxai | cut -d: -f6)
envs=(--env-file=/etc/proboxai/proboxai.env --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env)
runtime() { api env -i HOME="$home" PATH="$PATH" "$node" "${envs[@]}" "$@"; }
verify() {
  [[ $(cat "$state/current/.deployment-commit") == "$release" ]]
  for base in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --max-time 30 "$base/api/v1/health/ready" | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["status"]=="ok" and all(x["dependencies"][s]=="ok" for s in ("postgres","minio"))'
    curl -fsS --max-time 30 "$base/api/v1/docs-json" | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["info"]["version"]=="0.4.14" and any(p.endswith("/library/entries") for p in x["paths"])'
  done
  echo "Verified managed-library backend $release locally and publicly."
}
if [[ $(cat "$previous/.deployment-commit") == "$release" ]]; then verify; exit 0; fi
[[ -z $(ref status --porcelain) ]]
stage=$(api mktemp -d "$state/library-stage.XXXXXXXX")
trap 'api rm -rf -- "$stage"' EXIT
ref archive "$release" | api tar -x -C "$stage"
# Use the already-installed compatible Prisma CLI. The service stays online during migration.
cmp "$previous/pnpm-lock.yaml" "$stage/pnpm-lock.yaml"
cd "$previous"
worker=$(runtime -p 'process.env.PROBOXAI_PLUGIN_IMAGE || ""')
socket=$(runtime -p 'process.env.PROBOXAI_PLUGIN_DOCKER_HOST || ""')
[[ -n $worker && $socket == unix:///* ]]
api env -u DOCKER_CONTEXT docker --host "$socket" image inspect "$worker" >/dev/null
root=$(runtime -p 'process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT || "/srv/proboxai/deploy/managed-workspaces"')
runtime - "$root" <<'JS'
const path=require("node:path"), dir=process.argv[2];
const inside=(a,b)=>{const v=path.relative(a,b);return v===""||(!path.isAbsolute(v)&&v!==".."&&!v.startsWith("../"))};
if (!path.isAbsolute(dir)||(process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS||process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOT||"/opt/apps").split(",").some(r=>inside(r.trim(),dir)||inside(dir,r.trim())))throw Error("Managed workspace overlaps an engineering root");
JS
api mkdir -p -m 0700 -- "$root"
[[ $(realpath "$root") == "$root" && $(stat -c %U "$root") == proboxai && $(stat -c %a "$root") == 700 ]]
api test -w "$root"
# Exercise immutable writes and readback on the actual object store before touching SQL.
runtime - <<'JS'
const s=require("@aws-sdk/client-s3"),{randomUUID}=require("node:crypto");
(async()=>{const e=process.env,Bucket=e.MINIO_LIBRARY_BUCKET||"proboxai-library",c=new s.S3Client({endpoint:e.MINIO_ENDPOINT||"http://127.0.0.1:9000",region:e.MINIO_REGION||"us-east-1",forcePathStyle:e.MINIO_FORCE_PATH_STYLE!=="false",credentials:{accessKeyId:e.MINIO_ACCESS_KEY,secretAccessKey:e.MINIO_SECRET_KEY}});
const send=(Command,args={})=>c.send(new Command({Bucket,...args}));
try{await send(s.HeadBucketCommand)}catch(err){if(err.$metadata?.httpStatusCode!==404)throw err;await send(s.CreateBucketCommand)}
try{const p=JSON.parse((await send(s.GetBucketPolicyCommand)).Policy);if([].concat(p.Statement||[]).some(r=>r.Effect==="Allow"&&(r.Principal==="*"||[].concat(r.Principal?.AWS||[]).includes("*"))))throw Error("Library bucket grants wildcard access")}catch(err){if(err.name!=="NoSuchBucketPolicy"&&err.$metadata?.httpStatusCode!==404)throw err}
const Key="rollout-check/"+randomUUID(),Body=randomUUID();
await send(s.PutObjectCommand,{Key,Body,IfNoneMatch:"*"});try{let blocked=false;try{await send(s.PutObjectCommand,{Key,Body:"replacement",IfNoneMatch:"*"})}catch(err){if(err.$metadata?.httpStatusCode!==412)throw err;blocked=true}if(!blocked||(await (await send(s.GetObjectCommand,{Key})).Body.transformToString())!==Body)throw Error("Immutable object check failed");}finally{await send(s.DeleteObjectCommand,{Key});c.destroy()}
})().catch(err=>{console.error("Library storage preflight failed:",err.name,err.message);process.exitCode=1});
JS
install -d -m 0700 /var/backups/proboxai-rollouts
backup=$(mktemp -d /var/backups/proboxai-rollouts/library.XXXXXXXX)
runtime - <<'JS' >"$backup/database.dump"
const u=new URL(process.env.DATABASE_URL),env={...process.env,PGHOST:u.hostname,PGPORT:u.port||"5432",PGDATABASE:decodeURIComponent(u.pathname.slice(1)),PGUSER:decodeURIComponent(u.username),PGPASSWORD:decodeURIComponent(u.password)};
if(u.searchParams.has("sslmode"))env.PGSSLMODE=u.searchParams.get("sslmode");
const r=require("node:child_process").spawnSync("pg_dump",["--format=custom","--no-password"],{env,stdio:"inherit"});process.exit(r.status??1);
JS
pg_restore --list "$backup/database.dump" >"$backup/database.contents"
echo "Database backup: $backup/database.dump"
if [[ -z $(runtime -p 'process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT || ""') ]]; then
  cp -p /etc/proboxai/proboxai.env "$backup/prior.env"
  printf '\nPROBOXAI_MANAGED_WORKSPACE_ROOT=/srv/proboxai/deploy/managed-workspaces\n' >>/etc/proboxai/proboxai.env
fi
[[ $(runtime -p 'process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT') == "$root" ]]
cli="$previous/node_modules/prisma/build/index.js"
runtime - "$stage/prisma/migrations" <<'JS'
const {PrismaClient}=require("@prisma/client"),{readdirSync}=require("node:fs");
const db=new PrismaClient();
(async()=>{const rows=await db.$queryRawUnsafe('SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"');
const applied=new Set(rows.filter(r=>r.finished_at&&!r.rolled_back_at).map(r=>r.migration_name));
const expected=new Set(readdirSync(process.argv[2],{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name));
if(rows.some(r=>!r.finished_at&&!r.rolled_back_at)||[...applied].some(x=>!expected.has(x))||[...expected].some(x=>!applied.has(x)&&x!=="20261209010000_managed_project_library"))throw Error("Resolve unrelated migration history before this rollout");
})().catch(err=>{console.error(err.message);process.exitCode=1}).finally(()=>db.$disconnect());
JS
runtime "$cli" migrate deploy --schema "$stage/prisma/schema.prisma"
runtime "$cli" migrate status --schema "$stage/prisma/schema.prisma"
api bash -eu -o pipefail -c 'source /srv/proboxai/operator/config.sh; PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 bash "$2/deploy.sh" restart' _ "$release" "$stage"
verify
