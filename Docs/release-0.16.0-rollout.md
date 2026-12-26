# Deploy backend v0.16.0 on app2

Upgrade from v0.15.0 or v0.14.1 with the active Codex CLI 0.179.0 and both
employee lanes running in the API. If starting on v0.14.1, first check the
[Spaces draft request limits](spaces-rollout.md#prepare-the-release-after-approval)
at the proxy. No new environment variables, worker images or CLI build are needed.

Choose a quiet window and let queued turns and employee leases finish.
Check free space for a database dump under `/var/backups/proboxai-rollouts`
and for three indexes on PostgreSQL storage. The index builds allow normal
writes but can increase disk I/O and wait for older transactions.

## Launch from GitHub

Confirm that `origin` in `/srv/proboxai/api` points to the project's GitHub
repository. In a root Bash shell on app2, set `RELEASE` to the independently
verified 40-character commit for GitHub main and the annotated v0.16.0 tag.
Run the following block and keep the terminal open until it finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.16.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.16.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0160.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.16.0.sh" > "$job"
  echo "1583ce54d2613cc6bc29fd31a40b0aa3ef42ee2618d4fc89774166cf99dc0d3f  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0160 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

The [rollout script](../deploy/app2-release-0.16.0.sh) checks the active
release, GitHub references, CLI, idle state and migration history. Before
applying pending migrations it takes a PostgreSQL dump and checks that
`pg_restore` can read the archive. Prisma builds one concurrent index per
migration, outside an explicit transaction. The script checks the migration
checksums and verifies that all three indexes are valid and ready.

The [deployment CLI](deployment-cli.md) builds and tests the candidate while
the old API serves requests. It rechecks idle state before switching the service.
Look for `APP2 OK: API 0.16.0` after the rollout verifies the active commit, CLI,
indexes, local and public readiness, OpenAPI version, employee message links
and Spaces schema. Rerunning the same command on the active release only
performs verification while GitHub main still points to the release.

## If the command stops

Check the selected release and the private preparation log named in the output.

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status
```

For active turns or leases, wait for them to finish and retry. A completed
index is compatible with the previous API and stays in place if a switch
fails. An interrupted concurrent build may leave an invalid index. Inspect
PostgreSQL and Prisma migration history before retrying in that case. Do
not mark an incomplete migration as applied. The deployment CLI attempts
to restore the previous runtime on a failed switch. A later public check
can fail after activation, so check the selected version before taking
recovery action.
