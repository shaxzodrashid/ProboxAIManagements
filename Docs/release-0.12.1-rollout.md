# Deploy backend v0.12.1 on app2

This release includes the agent watches, run history and article reviews from
v0.12.0 and adds [web and Telegram notifications](notifications.md). Use this
job directly from any version listed below. If an earlier rollout is in
progress, let it finish before starting this one.

## Before starting

- Schedule a quiet window. The migration adds indexes and triggers and may
  briefly block writes. On app2 the API and both employee lanes run in one
  service. Drain any additional workers and upgrade all consumers together.
  Older workers can treat a watch label as an instruction.
- Keep the existing build directory and Docker cache. The
  [app2 job](../deploy/app2-release-0.12.1.sh) reuses a completed archive for
  [the pinned Codex 0.179.0 fork](https://github.com/shaxzodrashid/ProboxAI/commit/9b7255d0941f579890f03f9339a2fb57b03e5454).
  Otherwise the service account needs read access to the private fork. The job
  verifies the Git objects in a separate root-owned checkout and can resume
  the Docker build. Compilation can take much longer than the API update.
- The job stops on an unknown or failed migration, active Session turns or
  live agent leases. It creates and verifies a private PostgreSQL backup
  before applying pending migrations. Keep the printed backup location.
- Deploy the web client after the API. With `TELEGRAM_BOT_TOKEN` configured,
  new alerts can reach a linked, verified private chat after 20 seconds
  without a display or read receipt. This includes the time before the new
  web client is available. Older delivery records are never replayed.

| Currently selected API  | Expected upgrade                                                         |
| ----------------------- | ------------------------------------------------------------------------ |
| 0.9.1                   | Both 0.10.0 model input migrations, then agent watches and notifications |
| 0.10.0 or 0.11.0        | Agent watches and notifications                                          |
| 0.12.0                  | Notifications only                                                       |
| This exact 0.12.1 build | Repeat verification without restarting                                   |

The last two migrations are `20261221093000_employee_activity_and_watches`
and `20261221140000_notifications`. A retry skips applied migrations.

## Start from a root Bash shell

Set `RELEASE` to the independently verified 40-character backend commit.
The job checks the annotated tag and remote `main`. It runs in a transient
systemd service so the build continues if the terminal disconnects.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  : "${RELEASE:?Set RELEASE to the full verified v0.12.1 commit}"
  [[ $RELEASE =~ ^[0-9a-f]{40}$ ]]
  api() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
  api fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.12.1:refs/tags/v0.12.1
  [[ $(api rev-parse 'refs/tags/v0.12.1^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0121.XXXXXXXX)
  api show "$RELEASE:deploy/app2-release-0.12.1.sh" > "$job"
  echo "4fc9ec246f993b720c09a43cd845c8ecfd40359ef63e259709dd40c77dd06f19  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0121 --collect /bin/bash "$job" "$RELEASE"
)
```

Follow progress with `journalctl -fu proboxai-release-0121`. Check the
timestamp if you have run this job before. Stop following with Ctrl+C.

## Check the release and recover

Wait for `APP2 OK: API 0.12.1` and confirm the expected backend and CLI
commits. The job checks migration history, PostgreSQL and MinIO readiness,
the OpenAPI version, the run index, article submissions and all four
notification routes locally and at `https://agent.probox.uz`. With browser
sessions enabled, anonymous notification requests must return HTTP 401.
These probes do not create agent runs or send Telegram messages.

Check `runtime.taskWatches` and `runtime.runIndex` in an authorized
[agent snapshot](project-employee.md). Keep watch creation disabled until
every consumer runs the new code. After releasing the web client, use a test
project and a test account to check **Alerts**. A focused tab should show a
new alert and confirm display through the existing browser session. Opening
the alert should mark it read and take the owner to the correct agent run.

If a turn or lease blocks the rollout, let it finish and rerun the same
command. Inspect failed migrations before retrying. If an external check fails
after the local service switched, check the selected commit and proxy first.
Rerun the job to repeat verification. The [deployment CLI](deployment-cli.md)
can restore the previous runtime on activation failure. It leaves database
changes in place. Before returning to a worker older than v0.12.0, stop new
watch creation, disable all watches and verify there are no enabled schedules
with a non-null `watch` field.
