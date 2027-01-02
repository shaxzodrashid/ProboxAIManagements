# Deploy backend v0.26.0 on app2

The [rollout](../deploy/app2-release-0.26.0.sh) upgrades the API and both
embedded worker lanes together from v0.25.1 at
`41f635d74437326857ff683ca9d5664354f0e84f`. It preserves Redis, worker
images, credentials and the selected Session CLI 0.179.0 at
`ae4882f63aaf81b594718bf0353d7afd3e1cd85c`. It checks the reviewed lockfile
with `ws` 8.23.4. No CLI or frontend deployment is included.

## Before the restart

- Schedule a maintenance window. Hold new requests and drain queued and
  running turns and live leases. Review schedules, uncertain Telegram
  sends, file journals and pending approvals. Scheduled jobs can incur
  charges as soon as the workers restart. Separate consumers require a
  coordinated cutover outside this script.
- Confirm file storage backups and space on `/srv/proboxai` and
  `/var/backups`. The script creates and checks a private PostgreSQL
  archive under `/var/backups/proboxai-rollouts` before applying pending SQL.
- Check [agent prerequisites](project-employee.md#upgrade) and the
  [release checklist](proactive-agent-reliability-checks.md#release-checks).
  The early CLI test uses a loopback model and existing dependencies.
  It tests the file mutation helper and any configured project browser
  or build helper. With both configured it requires both isolation receipts.
  Unconfigured optional helpers stay disabled. The fresh install repeats
  the core CLI check, runs the test suite and verifies media inputs and exports.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.26.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.26.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  case "$(api_git remote get-url origin)" in
    https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
    *) echo "Check the API GitHub origin" >&2; exit 1 ;;
  esac
  api_git fetch --quiet --no-tags origin refs/tags/v0.26.0
  [[ $(api_git cat-file -t FETCH_HEAD) == tag && $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0260.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.26.0.sh" > "$job"
  echo "2425c58ce8bd2e8d0d40fdab15129b2d89b0fdeaacc17d68aa9d4ed59bbfc2d6  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0260 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The launcher checks the tag and script digest. The operator verifies GitHub
main, release ancestry, the CLI, the running service and the six new migrations.
The deployer holds a lock and rechecks idle work after stopping the service.
Only then does the operator apply the migrations through
`20270102020000_employee_issue_links` and verify checksums, columns, triggers
and the issue link index. The upgrade preserves historical text. Ambiguous
Telegram destinations stay in the app. Legacy file deletion approvals need
a fresh review of the current versions.

Wait for `APP2 OK: API 0.26.0` and exit status zero. The checks cover the
worker listener, model catalog, Redis, PostgreSQL, MinIO and both local and
public readiness and OpenAPI contracts. Deploy the matching frontend before
reopening intake. Check sign-in, inbox reconnects, two-way reactions, private
delivery status and deletion review with a controlled test account.

If preparation fails, check the private log in `/srv/proboxai/deploy/logs`.
After the schema window opens, a failed handoff leaves the service stopped
for inspection. Do not start v0.25.1 workers on migrated data. Check the
selected commit, database migration history, worker state, file receipts
and delivery outboxes. Fix forward with a compatible release or coordinate
restoration from verified backups and reconcile external actions. Never
reset the database or replay uncertain sends.

A failure in the final checks can leave v0.26.0 running. If the pinned
release is already active, repeating the command verifies it without
another restart. If the service is stopped, resolve the failed cutover
before resuming any work.
