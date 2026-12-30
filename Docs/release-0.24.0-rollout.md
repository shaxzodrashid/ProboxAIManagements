# Deploy backend v0.24.0 on app2

Start with the API and both embedded worker lanes running v0.23.0.
Choose a quiet window and hold new agent requests through verification.
Let queued and running turns and live worker leases finish. Check free
space on `/srv/proboxai`. Allow for a brief API restart. Scheduled work
can resume when the workers start.

The [rollout script](../deploy/app2-release-0.24.0.sh) keeps the existing
database schema, Session CLI, worker images and configuration. The current
frontend can continue to serve users.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.24.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.24.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  case "$(api_git remote get-url origin)" in
    https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
    *) echo "Check the API GitHub origin" >&2; exit 1 ;;
  esac
  api_git fetch --quiet --no-tags origin refs/tags/v0.24.0
  [[ $(api_git cat-file -t FETCH_HEAD) == tag && $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0240.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.24.0.sh" > "$job"
  echo "796cff5f5b8fcb2750c10686cb14b4eb3e77558f8d762ae058ba532e49dd66f2  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0240 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script checks GitHub main, the annotated tag, the release parent,
the active API and CLI, FFmpeg, Redis and the embedded workers. The
[deployer](deployment-cli.md) builds and tests the pinned release while
the current API runs. It verifies the schema and exercises Image Editor
and Video offline. It checks idle work before and after stopping the API.

Wait for `APP2 OK: API 0.24.0` and a successful exit. The last checks
cover the running commit, worker lanes, database listener, model catalog,
Redis, local and public readiness, and the managed export error fields
in OpenAPI. They do not make live model calls.

Preparation failures leave the current API running. Inspect the private
prepare log under `/srv/proboxai/deploy/logs`. If activation or local
health verification fails, the deployer attempts to restore the previous
runtime. A later failure can leave v0.24.0 active. Verify the selected
commit and readiness. Rerunning the same command checks an active
v0.24.0 without restarting it.

Before a manual downgrade, drain work and check for pending corrections
and [single-file receipts](project-employee.md#managed-media). The older
API does not enforce the new file restrictions. If new receipts exist,
keep affected work paused and fix forward. Never replay an instruction
with an uncertain acknowledgement.
