# Deploy backend v0.19.0 on app2

Use the [release script](../deploy/app2-release-0.19.0.sh) on app2 with
v0.18.0 active, both employee lanes running in the API and the selected
Session CLI at 0.179.0. It preserves the CLI and existing worker settings.
If separate workers consume jobs, drain them and coordinate their upgrade
with the API before restarting consumers.

Choose a quiet window. Let turns and employee leases finish. The two
migrations take table locks and the API briefly restarts. Check free space
under `/srv/proboxai` for the build and `/var/backups` for the database
dump. Allow 384 MiB for the cache container and one additional PostgreSQL
connection per API process serving board streams.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.19.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.19.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.19.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0190.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.19.0.sh" > "$job"
  echo "27e19f9a0aabbff0e0cae29ae936e06cc19e4045227c58346049f8868dd42192  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0190 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Redis setup

Leave port `127.0.0.1:6379` free and allow Docker to pull the pinned
official Redis 7.4.12 Alpine image. The script starts only
`proboxai-task-cache`, with a 256 MiB cache, allkeys-lru eviction,
persistence disabled and the `unless-stopped` restart policy. Leave the
development Compose stack off on app2.

The first run generates a random password under the root-only
`/etc/proboxai/redis-cache` directory. The container receives a read-only
ACL with a password hash. It disables the default user and limits the API
user to the `proboxai-app2:` key prefix. The script tests authenticated
writes and reads, backs up `/etc/proboxai/proboxai.env` and adds
`REDIS_URL` and `REDIS_PREFIX`. Save the printed backup paths privately.
Keep all environment files and credentials out of logs and the frontend.

An existing unmanaged cache or nonempty Redis setting needs operator
review. Do not overwrite or stop another service to free the port.
Rerunning the rollout reuses managed credentials. To check the cache
independently after activation, run as root on app2.

```bash
cd /srv/proboxai/deploy/current
runuser -u proboxai -- env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node \
  --env-file=/etc/proboxai/{proboxai,database,minio,anthropic,telegram}.env \
  scripts/verify-redis-cache.mjs
```

This writes a random, short-lived probe and confirms a cache hit through
the built API client. The normal readiness endpoint checks PostgreSQL and
MinIO. If Redis disconnects, reads fall back to PostgreSQL.

## Database and activation

Before pending migrations the script verifies a PostgreSQL dump under
`/var/backups/proboxai-rollouts` using the installed PostgreSQL image.
It checks migration history, checksums and idle state.

- `20261228000000_task_board_revision` adds a per-board revision and
  triggers for committed updates. Existing boards start at zero.
- `20261228010000_task_creation_receipts` records project task submissions
  for safe retries. Neither migration needs a backfill.

The [deployment CLI](deployment-cli.md) installs the locked dependencies
including ioredis, generates Prisma, tests and builds the release, checks
the Session CLI and rechecks idle state. The rollout checks the running
commit and Redis settings, verifies the cache hit, and checks local and
public readiness and task routes. Wait for `APP2 OK: API 0.19.0` before
upgrading the frontend. Keep streaming unbuffered and allow 1 MiB JSON
task submissions through the proxy. See [task views](redis-and-task-views.md).

## If the command stops

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status
docker ps -a --filter name=proboxai-task-cache
```

For busy workers, wait and retry. For a migration error, inspect private
logs and Prisma history. A completed first migration is safe to resume.
Never mark a failed migration as complete. The CLI attempts to restore
the previous runtime on activation failure. A subsequent Redis or public
check can fail after the switch. Check the active version before retrying.
While GitHub main still points at this release the same command can verify
an active v0.19.0 without another API restart.

Keep the additive schema and receipts if reverting the API. Revert clients
using the new endpoints first. v0.18.0 ignores the cache settings. To undo
the environment change, compare the private backup with current settings
and remove only this rollout's Redis block during a coordinated restart.
After restoring an older database snapshot, discard the dedicated cache
before serving traffic again to avoid reusing newer board revisions.
