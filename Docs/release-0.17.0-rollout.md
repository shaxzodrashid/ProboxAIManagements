# Deploy backend v0.17.0 on app2

Start from v0.16.0 with both employee lanes in the API and the existing
Session CLI 0.179.0. Leave `PROBOXAI_EMPLOYEE_PRO_PROJECTS` unset or empty.
The [model-led path](project-employee.md#enable-or-roll-back) requires a separate
decision after all consumers and the inbox UI have been upgraded.

Choose a quiet window. Let active turns and employee leases finish. Check
that the filesystem under `/var/backups` has room for a PostgreSQL dump.
The schema changes take table locks, and validating the reaction constraint
can briefly block writes. Expect a short API restart.

## Launch from GitHub

Use a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit for GitHub main and the annotated v0.17.0 tag. Keep the terminal open
until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.17.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.17.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0170.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.17.0.sh" > "$job"
  echo "d904731cfe42bd7a24b2151c65d78c0277273bf7ab2e2193206baa055ccd4d1c  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0170 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

The [rollout script](../deploy/app2-release-0.17.0.sh) checks the GitHub
references, running service, CLI, worker configuration and migration history.
Before applying pending migrations it saves a database dump under
`/var/backups/proboxai-rollouts` and verifies it with `pg_restore`. Keep
the backup path printed by the command.

1. `20261227000000_employee_pro` preserves the engine for existing runs,
   adds memory expiry and updates the inbox when access to sources changes.
2. `20261227010000_employee_reactions` adds the owner message reaction and
   publishes changes to the original message.

After the schema checks, the [deployment CLI](deployment-cli.md) regenerates
Prisma, tests and builds the candidate, then checks for active work again
before switching. Look for `APP2 OK: API 0.17.0` after the script verifies the
running commit, CLI, migrations, local and public readiness and both inbox
schemas. Rerunning on v0.17.0 verifies the release without another restart
while GitHub main still points to the same commit.

## If the command stops

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status
```

For active work, wait for it to finish and retry. For a failed migration,
inspect the Prisma history and private logs before retrying. Do not mark an
incomplete migration as applied. Completed migrations can remain in place
with v0.16.0 while model-led intake is off.

The deployment CLI attempts to restore the previous runtime on a failed
switch. A public check can fail after activation, so verify the selected
release first. If model-led turns have been enabled since deployment, clear the project
list on every replica and drain or cancel all existing model-led runs before
reverting worker binaries. Retain the schema and receipts.
