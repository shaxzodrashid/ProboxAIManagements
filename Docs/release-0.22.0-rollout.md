# Deploy backend v0.22.0 on app2

Start from v0.21.1 with the API and both worker lanes on app2. Stage the
matching frontend first. Choose a quiet window and hold new agent requests
until both releases are verified. Wait for queued turns, running turns and
worker leases to finish. Check free space on `/srv/proboxai` and `/var/backups`.
The API stops briefly for the migrations and restarts with the workers.
Scheduled work can resume and incur provider charges at startup.

The [rollout script](../deploy/app2-release-0.22.0.sh) keeps the existing
Session CLI, worker images, Redis and credentials. [Project plugin access](project-plugins.md#share-a-connection-with-a-project-agent)
requires each owner to opt in. Do not enable connections on their behalf.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.22.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.22.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.22.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0220.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.22.0.sh" > "$job"
  echo "e3ce6c2c8ec2a7c83dc7aa85afcbd27d7d7744573dd7626e80f07ce4400c3329  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0220 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script checks GitHub main, the annotated tag, the release parent, the
migration list and the running API. For pending migrations it makes a private
PostgreSQL backup under `/var/backups/proboxai-rollouts` and verifies the
archive with `pg_restore`. Keep its location private. The deployer builds and
tests the candidate, including offline media checks, while the API is online.
It checks active work before and after stopping the service.

Two migrations run while the service is stopped.

1. `20261229010000_user_locale` adds a nullable [language preference](browser-auth-creation-transport.md#interface-language).
2. `20261230000000_employee_personal_memory` adds [note ownership](project-employee.md#personal-memory),
   source references, categories and an evidence index. Existing notes keep
   their text and default to owner control.

The rollout checks checksums, constraints, defaults and the partial index.
Wait for `APP2 OK: API 0.22.0` after local and public checks of readiness,
OpenAPI, worker lanes, model configuration and Redis. Publish the frontend
immediately after API verification. Verify the new commit in `/build-info.json`,
check sign-in and have users reload older tabs before resuming new work.

If preparation fails, check the private prepare log. If a handoff fails, the
deployer attempts to restore the previous runtime. Completed migrations
remain in place. Check the active release and readiness before retrying.
The same command accepts a completed first migration, both completed
migrations or the already active release after checking their integrity.
Investigate unfinished migrations before retrying. Never reset the database
or mark an incomplete migration applied. Before reverting workers, drain
pending work and reconcile new categories and plugin receipts. Verify any
uncertain external action at its destination before considering a retry.
