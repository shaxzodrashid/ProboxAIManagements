# Deploy backend v0.14.0 on app2

Upgrade from v0.13.0 (`02c881c`) or its recovery commit (`00e85e1`) in a
quiet window. The [rollout script](../deploy/app2-release-0.14.0.sh) keeps
the selected Codex 0.179.0 package, including the Claude fix if installed.
It does not rebuild Rust, change worker images or apply migrations.

## Before the restart

- Check scheduled work. Unpaused jobs can incur provider charges when the
  service starts. This procedure assumes both employee lanes run in the API.
  Coordinate separately deployed consumers before upgrading.
- Active Sessions can now run for 12 hours by default. Two hours without
  progress still stops a run. To retain the previous total cap, set
  `PROBOXAI_SESSION_MAX_MINUTES=120` in `/etc/proboxai/proboxai.env` before
  restarting. See [Session time limits](session-app-server.md#session-time-limits).
- The new [timeout details](session-ui-event-catalogue.md#failed-turns-in-view-details)
  are optional. The updated web client can display the reason and duration
  after the backend upgrade.

## Launch from GitHub

Use a root Bash shell on app2. Set `RELEASE` to the independently verified
40-character commit for the annotated tag. The API checkout must use the
project's GitHub repository as `origin`. Resolve fetch failures on app2.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  : "${RELEASE:?Set RELEASE to the verified v0.14.0 commit}"
  [[ $RELEASE =~ ^[0-9a-f]{40}$ ]]
  mountpoint -q /srv/proboxai
  api() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api fetch --quiet --no-tags origin refs/tags/v0.14.0
  [[ $(api rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0140.XXXXXXXX)
  api show "$RELEASE:deploy/app2-release-0.14.0.sh" > "$job"
  echo "e42de578545ca143c6028800749ecbf8e434d38ec8a39eb1fd673045fada9e55  $job" | sha256sum -c -
  systemd-run --collect --unit=proboxai-release-0140 /bin/bash "$job" "$RELEASE"
  journalctl -fu proboxai-release-0140
)
```

The job requires GitHub main and the annotated tag to match the pin. It
checks the active API and CLI, runs the [deployment checks](deployment-cli.md)
including the Astra smoke test and checks for idle turns and employee leases
before switching. The service stays up during preparation.

Wait for `APP2 OK: API 0.14.0` with the pinned commit and the original CLI
path. The job prints the effective total limit and checks PostgreSQL, MinIO,
the API version and the timeout schema on loopback and at
`https://agent.probox.uz`. Ctrl+C stops following the journal. A disconnect
leaves the systemd job running.

## Retry and recovery

Inspect the latest run with `journalctl -u proboxai-release-0140 -n 80 --no-pager`
and the private preparation log printed on failure. If active work blocks
the restart, let it finish and repeat the launch. Resolve any migration
mismatch separately. This release has no schema changes.

The deployer attempts to restore the previous runtime if activation fails.
Check the selected release with
`runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status`.
If a public check fails after a healthy local switch, inspect the proxy
and the active version. Repeating the launch with v0.14.0 already selected
runs verification again without a restart.
