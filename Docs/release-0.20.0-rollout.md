# Deploy backend v0.20.0 on app2

Use the [release script](../deploy/app2-release-0.20.0.sh) from GitHub on
app2 with v0.19.0 active. The API hosts both chat and work consumers.
The script checks the worker listener, keeps the selected Session CLI
0.179.0, and verifies the existing Redis cache. It stops if separate
consumers are detected.

Use a quiet window. Leave space under `/srv/proboxai` for a release
and `/var/backups` for a PostgreSQL archive. Allow work leases and
running or queued Sessions to finish. The API and embedded workers
pause briefly for migration and restart. Unpaused assignments can incur
provider charges as soon as the workers restart.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.20.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.20.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.20.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0200.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.20.0.sh" > "$job"
  echo "3dd943578763faf89c44803a19b51eddb5eeaf3fdcaffd8fb1b1305dabae55c1  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0200 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

Before deployment the script confirms the active commit, GitHub main
and the annotated tag, the exact migration set and the pinned lockfile.
When migrations are pending it takes a private PostgreSQL dump under
`/var/backups/proboxai-rollouts` and verifies that the archive can be read.
Save the printed location privately. The [deployer](deployment-cli.md)
prepares and tests the candidate with the service still running.
The rollout rechecks the drain after stopping and applies the pending
migrations in order while the deployer holds the service lock.

1. `20261228020000_employee_priorities` adds priority pairs. Existing
   agents keep their planning model as primary and start with quality
   and speed. Open assignments lose the call ceiling. Only unprocessed
   intake moves to the primary protocol.
2. `20261228030000_employee_progress` adds the nullable progress review
   time and the worker index. Existing messages and reactions remain intact.

Wait for `APP2 OK: API 0.20.0` before deploying the frontend. This checks
all migration records, both new checksums, the priority constraint and
progress index, the worker configuration and database listener, the
primary catalog route, Redis, and local and external API contracts.
These checks send no messages and make no model calls.

A clean retry accepts a completed prefix of these two migrations.
If turns or leases were busy, wait for them to finish and rerun the same
pinned block. If a migration failed, inspect its recorded state and
repair the cause before retrying. Never reset the database or mark an
unfinished migration as applied. An unsuccessful handoff triggers runtime
recovery but does not undo migrations. Check service readiness and the
private prepare log. If new work has been accepted, drain or reconcile it
before any manual rollback. Do not run older consumers on sub-agent steps.
A rerun on the same active commit checks the release without redeploying.
