# Deploy backend v0.25.0 on app2

Start from v0.24.0 with the API and both embedded worker lanes on app2.
Stage the matching frontend from GitHub commit
`84df508769a7d9ac1618c959a6270212ce3067d0`. Allow for a short restart.
Hold new requests while switching releases. Wait for queued and running
turns and live leases to finish. Check space on `/srv/proboxai` and
`/var/backups`. Scheduled work can resume when the API starts.

The [rollout script](../deploy/app2-release-0.25.0.sh) keeps the selected
Session CLI, worker images, Redis and credentials. A configured model
gateway must accept the new `issue` step. Review the
[conversation tests](proactive-agent-conversation.md#release-tests) and
[delegated Session limits](project-employee.md#coding-and-project-work).
The browser can confirm an uncertain send without sending it again.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.25.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.25.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  case "$(api_git remote get-url origin)" in
    https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
    *) echo "Check the API GitHub origin" >&2; exit 1 ;;
  esac
  api_git fetch --quiet --no-tags origin refs/tags/v0.25.0
  [[ $(api_git cat-file -t FETCH_HEAD) == tag && $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0250.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.25.0.sh" > "$job"
  echo "3d0bc2c72f83c67c8952b05b3a4f3f4eee046c80596426bf8bc2ea7af917bad7  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0250 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script verifies GitHub main, the annotated tag, its v0.24.0 parent,
the running service, migration history, Redis and FFmpeg. Before migration
it saves a private PostgreSQL archive under `/var/backups/proboxai-rollouts`
and checks it with `pg_restore`. Keep the backup private.

While the current service runs, the [deployer](deployment-cli.md) builds
and tests the pinned candidate. It checks media inputs and exports and
runs the [project CLI test](../scripts/test-employee-project-cli.mjs)
with a loopback provider and synthetic files. The selected CLI must
support scoped changes and keep the shell read-only. A failed check
stops preparation before downtime. Inspect the private prepare log under
`/srv/proboxai/deploy/logs` and fix the cause before retrying.

The deployer checks for active work before and after stopping the service.
During that window, `20261231000000_employee_issue_reports` adds the issue
queue, its due index, a recovery trigger on completed work and a message
revision counter that starts at zero. The script checks the migration
checksum, schema and worker listener before declaring success.

Wait for `APP2 OK: API 0.25.0` and a successful exit. Confirm the selected
commit, both worker lanes, the model catalog and local and public readiness.
The script checks the OpenAPI receipt lookup and deletion approval fields
without making a live model call. Publish the matching frontend on Vercel
and check `/build-info.json`, sign-in and the browser session gateway.

If the handoff fails, the deployer attempts to restore the previous runtime.
The database retains completed migrations. Check the active commit and
readiness after any error. A later verification failure can leave v0.25.0
running. Rerunning the pinned command verifies an active release without
restarting it. Investigate unfinished migrations before retrying.
Never reset the production database or mark a failed migration applied.

Before reverting, drain work and reconcile pending edits, explanations,
delivery receipts and delegated file changes. The older version cannot
enforce the same deletion decisions. Keep affected work paused and fix
forward if those decisions are outstanding.
