# Deploy backend v0.18.0 on app2

Use this procedure when app2 runs v0.17.0 or v0.16.0 with both employee
lanes in the API and Session CLI 0.179.0. The [rollout script](../deploy/app2-release-0.18.0.sh)
keeps the selected CLI and the current service configuration. If separate
workers consume jobs, drain them and coordinate the API and worker upgrade
before restarting any consumer.

Choose a quiet window. Wait for active turns and employee leases to finish.
Allow space for a database dump under `/var/backups` and a new build on
`/srv/proboxai`. The migrations take table locks and the switch briefly
restarts the service. From v0.16.0, leave `PROBOXAI_EMPLOYEE_PRO_PROJECTS`
empty until the API, workers and inbox UI support model-led turns.

## Launch from GitHub

Use a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.18.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.18.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.18.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0180.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.18.0.sh" > "$job"
  echo "7d6e555ca07b2242e8cacd62099702b689b7ad831bc3b347ffd302bf56d3f8e8  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0180 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

The script checks the GitHub origin, tag, main, active build, CLI, worker
configuration and database history. Before applying pending migrations it
saves a PostgreSQL dump in `/var/backups/proboxai-rollouts` and checks the
archive with `pg_restore`. Keep the printed backup path.

- From v0.16.0 it first applies the [two v0.17.0 migrations](release-0.17.0-rollout.md)
  for model-led runs, expiring memories, source updates and reactions.
- `20261227020000_employee_image_review` adds optional review identifiers
  and approval hashes. Existing approvals continue to cover individual steps.
- `20261227030000_employee_decisions` adds employee provider preferences
  and the observation table. Existing employees inherit the installation
  default and start with task review comparison off.

The [deployment CLI](deployment-cli.md) generates the Prisma client, tests
and builds the release, checks the CLI and rechecks idle state before
activation. Look for `APP2 OK: API 0.18.0` after the script verifies the
running commit, schema, local and public readiness and both inbox views.
Rerunning on the same active release checks it without another restart
while GitHub main still points to the release.

## After activation

Upgrade the inbox UI after the backend. Leave new [decision provider](employee-decisions.md)
defaults unset unless approved. Selecting a provider enables backup sharing
by default. The existing legacy OpenAI switch still applies if configured.
[PDF creation](project-employee.md#creating-a-private-pdf) requires a separate
worker interpreter with ReportLab 4.4.10. Resending an existing PDF works
without it.

## If the command stops

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status
```

For active work, wait and retry. For migration errors, inspect the private
logs and Prisma history first. The script accepts a completed prefix of
the migrations. Never mark an incomplete migration as applied.

The deployment CLI attempts to restore the previous runtime if activation
fails. A public check can fail after a successful switch, so confirm the
active release before intervening. Keep the additive schema and receipts.
Before reverting workers, pause intake and drain or cancel work using
grouped image approvals, resends or PDF reports. If reverting to v0.16.0,
also disable model-led intake and drain or cancel existing model-led runs.
