# Deploy backend v0.13.0 on app2

Upgrade from v0.12.1 in a quiet window. The [release job](../deploy/app2-release-0.13.0.sh)
retains the active Codex 0.179.0 package. The service must run both employee
lanes together. If you run separate consumers, drain and upgrade them together
with the API before resuming work.

## Changes and prerequisites

- The only new migration is `20261222120000_agent_failure_alerts`. It adds
  triggers to withdraw obsolete alerts after a step or schedule recovers.
  Creating the triggers can briefly block writes.
- The job stops for active Session turns, live employee leases, an unexpected
  release or an incomplete migration. Before applying the migration, it saves
  a private PostgreSQL dump, verifies that the archive can be read and repeats
  the idle check. Keep the printed backup path.
- The updated web client accepts both the previous API and the new optional
  [failure details](session-ui-event-catalogue.md#failed-turns-in-view-details).
  Older events keep their fallback. The API starts producing the new
  [agent alerts](notifications.md#agent-failures) after the switch. Existing
  browser and Telegram settings apply.

## Launch from a root Bash shell

Set `RELEASE` to the verified 40-character backend commit. The job checks
the annotated tag and remote main before updating. A transient systemd service
keeps running if the terminal disconnects.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  : "${RELEASE:?Set RELEASE to the full verified v0.13.0 commit}"
  [[ $RELEASE =~ ^[0-9a-f]{40}$ ]]
  api() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
  api fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.13.0:refs/tags/v0.13.0
  [[ $(api rev-parse 'refs/tags/v0.13.0^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0130.XXXXXXXX)
  api show "$RELEASE:deploy/app2-release-0.13.0.sh" > "$job"
  echo "4197bd51775815b78fc6736b32dba8f813b595ebbeb5e28662f436758f26bc4c  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0130 --collect /bin/bash "$job" "$RELEASE"
)
```

Follow this run with `journalctl -fu proboxai-release-0130`. Use Ctrl+C to
stop following the journal. Confirm the timestamp and wait for
`APP2 OK: API 0.13.0` with the expected commit. The job verifies the migration
history, both triggers, the selected CLI and the local and public API. It checks
PostgreSQL and MinIO readiness, the new Session event schema, notification routes
and anonymous access. It sends no test messages or provider requests.

## Retry or recover

If an active turn or lease blocks the job, let it finish and rerun the same
command. Inspect any failed migration before retrying. After a successful
migration a retry skips the backup and migration. Once the target is selected,
rerunning the job repeats verification without restarting.

The [deployment CLI](deployment-cli.md) attempts to restore the previous
runtime if activation fails. Database changes remain in place. The additive
triggers also work with v0.12.1. If a public check fails after a healthy local
switch, inspect the selected version and proxy before retrying.
