# Deploy backend v0.25.1 on app2

Use this recovery release when v0.25.0 stopped at the project CLI check
and the API still serves v0.24.0. The frontend at GitHub commit
`84df508769a7d9ac1618c959a6270212ce3067d0` is compatible with this patch.
Keep the API and both embedded worker lanes on app2. Allow for a short restart.
Hold new requests while switching releases. Wait for queued and running
turns and live leases to finish. Check space on `/srv/proboxai` and
`/var/backups`. Scheduled work can resume when the API starts.

The [rollout script](../deploy/app2-release-0.25.1.sh) keeps the selected
Session CLI, worker images, Redis and credentials. A configured model
gateway must accept the new `issue` step. Review the
[conversation tests](proactive-agent-conversation.md#release-tests) and
[delegated Session limits](project-employee.md#coding-and-project-work).
The browser can confirm an uncertain send without sending it again.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.25.1 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.25.1 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  case "$(api_git remote get-url origin)" in
    https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
    *) echo "Check the API GitHub origin" >&2; exit 1 ;;
  esac
  api_git fetch --quiet --no-tags origin refs/tags/v0.25.1
  [[ $(api_git cat-file -t FETCH_HEAD) == tag && $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0251.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.25.1.sh" > "$job"
  echo "1fb5771de0f1a4699143214dcf4de5de49266016d3566a1bdc39d88ac0d6b9a6  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0251 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script verifies GitHub main, the annotated v0.25.1 tag, the v0.25.0
parent and the v0.24.0 baseline. It keeps Session CLI 0.179.0 at
`ae4882f63aaf81b594718bf0353d7afd3e1cd85c`. Before backup or build it
runs a project CLI check from the pinned GitHub source using the existing
dependencies. The lockfile is unchanged. The test uses a temporary home,
a synthetic catalog and a dummy API key. The native OpenAI adapter sends
its test requests to a local HTTP server. A rejection stops the rollout
with the active service untouched.

The script checks the running service, migration history, Redis and FFmpeg.
Before migration
it saves a private PostgreSQL archive under `/var/backups/proboxai-rollouts`
and checks it with `pg_restore`. Keep the backup private.

While the current service runs, the [deployer](deployment-cli.md) builds
and tests the pinned candidate. It checks media inputs and exports and
repeats the [project CLI test](../scripts/test-employee-project-cli.mjs)
with the new install. The CLI must allow the scoped change and ordinary
project reads, block shell writes and hide protected files including
`.ssh/config` and `nested/.git/config`. A failed check
stops preparation before downtime. Inspect the private prepare log under
`/srv/proboxai/deploy/logs` and fix the cause before retrying.

The deployer checks for active work before and after stopping the service.
During that window, `20261231000000_employee_issue_reports` adds the issue
queue, its due index, a recovery trigger on completed work and a message
revision counter that starts at zero. The script checks the migration
checksum, schema and worker listener before declaring success.

Wait for `APP2 OK: API 0.25.1` and a successful exit. Confirm the selected
commit, both worker lanes, the model catalog and local and public readiness.
The script checks the OpenAPI receipt lookup and deletion approval fields
without making a live model call. Confirm the Vercel frontend commit
above and check `/build-info.json`, sign-in and the browser session gateway.

If the handoff fails, the deployer attempts to restore the previous runtime.
The database retains completed migrations. Check the active commit and
readiness after any error. A later verification failure can leave v0.25.1
running. Rerunning the pinned command verifies an active release without
restarting it. Investigate unfinished migrations before retrying.
Never reset the production database or mark a failed migration applied.

Before reverting, drain work and reconcile pending edits, explanations,
delivery receipts and delegated file changes. The older version cannot
enforce the same deletion decisions. Keep affected work paused and fix
forward if those decisions are outstanding.
