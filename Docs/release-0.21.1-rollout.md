# Deploy backend v0.21.1 on app2

Run the [pinned rollout](../deploy/app2-release-0.21.1.sh) with v0.21.0
active. The patch preserves the database, Session CLI, worker images,
Redis configuration and service umask. Allow a brief API restart in a
quiet window. Let queued and running turns and active agent leases finish.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.21.1 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.21.1 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.21.1
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0211.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.21.1.sh" > "$job"
  echo "d972491c5b2a57d09dcd8880b1a2425a67360ddf59f71e20ed6e4d77df67aba4  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0211 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script checks the active release, GitHub main, annotated tag, parent
commit and unchanged migration and dependency files. It builds and tests
the candidate under the deployment lock with the current API still running.

The [media check](../scripts/verify-media-inputs.mjs) runs as the service
account with umask 0077. It stages a synthetic PNG and a streamed MP4 and
reopens them after a checkpoint. The installed worker runs without network
access. It imports and exports a PNG, probes the MP4, creates a contact
sheet and writes a video. The API validates both deliverables before
the temporary workspace is removed. This check uses no customer data
or model requests.

The deployer verifies idle work before and after stopping the API. It
restores the previous runtime if activation or local health checks fail.
A failed media check leaves the running release in place. Inspect the
private prepare log under `/srv/proboxai/deploy/logs` before retrying.
Keep credentials and session contents out of shared logs.

Wait for `APP2 OK: API 0.21.1`. The final checks include the running
release, embedded worker lanes, Redis, model configuration, PostgreSQL,
MinIO, and the new error code in local and public OpenAPI documents.
If a final check fails, verify the selected release before retrying.
Repeating the command on v0.21.1 reruns verification without a restart.
The rollout does not resubmit failed or superseded assignments.
