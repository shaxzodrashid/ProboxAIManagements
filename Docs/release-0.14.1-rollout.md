# Deploy backend v0.14.1 on app2

This patch updates project agent routing on v0.14.0. It keeps the selected
Session CLI and worker images. It requires no database migration. Schedule
a quiet window with both agent lanes running in the API. Allow active work
to finish. Queued work can use paid provider calls when workers resume.

## Launch from GitHub

In a root Bash shell on app2, set `RELEASE` to the independently verified
commit for the annotated v0.14.1 tag and GitHub main. Use the project's
GitHub repository as the API checkout's origin. The following block verifies
the pin and the [rollout script](../deploy/app2-release-0.14.1.sh).

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.14.1 commit} =~ ^[0-9a-f]{40}$ ]]
  api() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api fetch --quiet --no-tags origin refs/tags/v0.14.1
  [[ $(api rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0141.XXXXXXXX)
  api show "$RELEASE:deploy/app2-release-0.14.1.sh" > "$job"
  echo "e7fb2d7e4433045e14e13855ea647fd03e68f3a6c5d4068dbaa94bde6d36493c  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0141 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

Keep the terminal open through preparation and verification. The deployment
checks the commit, active bundle, idle state and migration status. It runs the
build and tests before switching, then verifies the compiled clarification
logic, PostgreSQL, MinIO and the local and public API versions. Look for
`Agent clarification check passed` and `APP2 OK: API 0.14.1`.

## Recovery

If preparation stops, inspect the private log path in the output. Resolve any
GitHub access issue on app2. If an active turn or an agent lease blocks the
switch, let it finish before retrying. The deployer attempts to restore the
previous runtime on a failed switch. Check the selected version with
`runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status`.
Repeating the command on an already active v0.14.1 runs verification without
a restart. Previously blocked messages stay unchanged until the owner retries
them or sends a new request.
