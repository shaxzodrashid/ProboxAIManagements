# Deploy backend v0.12.0 on app2

Use this procedure on the existing app2 installation with a single API service
running both employee lanes. The API, chat and work consumers must switch
together. If other hosts or separate workers consume schedules, drain them and
coordinate their upgrade before enabling watches. An older worker can treat a
watch label as an instruction.

## Before starting

- Schedule a quiet window. The migration installs triggers on employee and task
  tables and creates a GIN index on employee evidence. Writes may wait while it runs.
- Confirm that no earlier CLI rollout is still running. The job shares the
  rollout locks with v0.11.0. Keep the existing build directory and Docker cache.
- The [app2 job](../deploy/app2-release-0.12.0.sh) reuses a completed archive for
  [the pinned Codex 0.179.0 fork](https://github.com/shaxzodrashid/ProboxAI/commit/9b7255d0941f579890f03f9339a2fb57b03e5454).
  Otherwise the service account needs read access to the private fork. The job
  verifies the Git objects in a separate root-owned checkout and can resume
  the Docker build. Compilation can take much longer than the API update.
- The job checks the selected release and migration history. It stops on an
  unknown or failed migration, active Session turns or live agent leases.
  It creates and verifies a private PostgreSQL backup before applying pending
  migrations. Keep the printed backup location.

| Currently selected API  | Expected upgrade                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------- |
| 0.9.1                   | Both 0.10.0 model input migrations, then `20261221093000_employee_activity_and_watches` |
| 0.10.0 or 0.11.0        | Only `20261221093000_employee_activity_and_watches`                                     |
| This exact 0.12.0 build | Run verification again without restarting                                               |

## Start from a root Bash shell

Set `RELEASE` to the independently verified 40-character backend commit.
The job only upgrades to the matching annotated tag and remote `main`.
It runs in a transient systemd service so disconnecting the terminal
leaves the build running.

```bash
(
  set -euo pipefail
  cd /
  : "${RELEASE:?Set RELEASE to the full verified v0.12.0 commit}"
  [[ $RELEASE =~ ^[0-9a-f]{40}$ ]]
  api() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
  api fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.12.0:refs/tags/v0.12.0
  [[ $(api rev-parse 'refs/tags/v0.12.0^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0120.XXXXXXXX)
  api show "$RELEASE:deploy/app2-release-0.12.0.sh" > "$job"
  echo "423c910aeedb85ebcb49a5401a76619462ab964766317111becdd0e9ca2ad24f  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0120 --collect /bin/bash "$job" "$RELEASE"
)
```

Follow progress with `journalctl -fu proboxai-release-0120`. Check the
timestamp if you have run this job before. Stop following with Ctrl+C.

## Check the release and recover

Wait for `APP2 OK: API 0.12.0` and confirm the expected backend and CLI
commits. The job checks the selected runtime, migration history, PostgreSQL
and MinIO readiness, OpenAPI version, and the run index and article submission
routes both locally and at `https://agent.probox.uz`. These probes do not
create an agent run, submit a draft or vote.

Before releasing the web client, check `runtime.taskWatches` and
`runtime.runIndex` in an authorized [agent snapshot](project-employee.md).
Keep watch creation disabled until every consumer runs the new code.
Use a test project for the first [article review](browser-article-reviews.md).

If a turn or lease blocks the rollout, let it finish and rerun the same
command. A successful migration survives a failed preparation. Inspect
failed migrations before retrying. If an external check fails after the
local service switched, check the selected commit and proxy first. Rerun
the job to repeat verification. The [deployment CLI](deployment-cli.md)
can restore the previous runtime on activation failure. It leaves the
database changes in place. Before a manual return to older workers, stop
new watch creation, disable all watches and verify there are no enabled
schedules with a non-null `watch` field.
