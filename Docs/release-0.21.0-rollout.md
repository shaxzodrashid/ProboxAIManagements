# Deploy backend v0.21.0 on app2

Use the [release script](../deploy/app2-release-0.21.0.sh) when v0.20.0
is active on app2. The API hosts the chat and work consumers. This
release keeps the existing Redis configuration and Session CLI 0.179.0.
The ordinary restart command cannot apply the pending migration.

Choose a quiet window. Let queued or running turns and live worker
leases finish. Check space under `/srv/proboxai` for the release and
`/var/backups` for a PostgreSQL archive. The API and embedded workers
pause briefly during migration and restart.

Delegated Sessions within workspace permissions can start automatically
even under **Ask me**. Existing permission checks for unrestricted
execution and private uploads still apply. Provider charges can resume
when workers start. The bot uses the existing token and webhook secret.
No account is enrolled in [Telegram agent conversations](project-employee.md#telegram-conversations)
by this migration.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.21.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.21.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.21.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0210.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.21.0.sh" > "$job"
  echo "bbafb1656f4873e07e217b640cc2db5712ea380d16d72a48dc2cef247a1afb82  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0210 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script checks the previous runtime, main, the annotated tag, the
lockfile and the exact migration set. When the migration is pending it
takes a private dump under `/var/backups/proboxai-rollouts` and checks
the archive with `pg_restore`. Record the reported path privately.
The [deployer](deployment-cli.md) builds and tests the release before
stopping the service. The script checks the drain again under the
deployment lock and applies only `20261229000000_telegram_project_agents`.

The transaction adds the two Telegram channel and delivery tables, a
nullable conversation selection and a delivery channel defaulting to
`app` on existing runs. The script verifies the migration checksum,
defaults, consent constraints, delivery queue indexes and migration
status before the runtime switch.

Wait for `APP2 OK: API 0.21.0`. The checks cover the selected release,
worker listener and lanes, Redis, primary model configuration, local and
public readiness, API version, Telegram webhook and Session contracts.
They send no Telegram messages and make no model requests. A Telegram
configuration warning means the bot integration needs attention.
Verify the API before upgrading the frontend.

If work is active, let it finish and repeat the same block. A retry
accepts the completed migration after verifying its checksum. An
already active v0.21.0 is checked without redeployment. If migration
history is incomplete, inspect the private logs and repair the cause.
Never reset the database or mark an incomplete migration as applied.

A failed handoff triggers runtime recovery. The additive database
changes persist. Public checks can fail after activation, so check
the selected release and readiness first. Before reverting workers,
drain or reconcile wait steps, Session follow-ups and Telegram
deliveries. Preserve delivery receipts and investigate uncertain sends
before any manual retry.
