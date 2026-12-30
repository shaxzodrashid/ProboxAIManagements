# Deploy backend v0.23.0 on app2

Start from v0.22.0 with the API and both worker lanes on app2. Stage the
matching frontend first. Choose a quiet window and hold new agent requests
until both releases are verified. Wait for queued turns, running turns and
worker leases to finish. Check free space on `/srv/proboxai` and `/var/backups`.
The API stops briefly for the migrations and restarts with the workers.
Scheduled work can resume and incur provider charges at startup.

The [rollout script](../deploy/app2-release-0.23.0.sh) keeps the existing
Session CLI, worker images, Redis and credentials. Install FFmpeg with
the libwebp encoder on the API host for [inbox previews](project-employee.md#inbox-thumbnails-and-original-files).
Set `PROBOXAI_THUMBNAIL_FFMPEG` to its absolute path if it is outside the
service PATH. Before maintenance the script encodes a synthetic frame as
the service user and stops if the test fails.

## Launch from GitHub

Run in a root Bash shell on app2. Set `RELEASE` to the verified 40-character
commit shared by GitHub main and the annotated v0.23.0 tag. Keep the
terminal open until the command finishes.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set RELEASE to the verified v0.23.0 commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  case "$(api_git remote get-url origin)" in
    https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
    *) echo "Check the API GitHub origin" >&2; exit 1 ;;
  esac
  api_git fetch --quiet --no-tags origin refs/tags/v0.23.0
  [[ $(api_git cat-file -t FETCH_HEAD) == tag && $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]] || { echo "Release mismatch" >&2; exit 1; }
  job=$(mktemp /run/proboxai-0230.XXXXXXXX)
  trap 'rm -f -- "$job"' EXIT
  api_git show "$RELEASE:deploy/app2-release-0.23.0.sh" > "$job"
  echo "760f3049c304a6bf9acc9c0d1d46aac8d9ee5f9225361c79de7f8c76c449a123  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0230 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

## Verification and recovery

The script checks GitHub main, the annotated tag, the release parent, the
migration list and the running API. For pending migrations it makes a private
PostgreSQL backup under `/var/backups/proboxai-rollouts` and verifies the
archive with `pg_restore`. Keep its location private. The deployer builds and
tests the candidate, including offline media checks, while the API is online.
It checks active work before and after stopping the service.

While the service is stopped, `20261230010000_media_session_dispatch`
adds a retry count with a default of zero and a nullable millisecond
deadline to `ProboxAiSession`. The script verifies the migration checksum
and both column definitions. Upgrade all dispatchers together so they
respect the [media queue](managed-project-library.md#media-session-queue)
and its retry deadlines.

Wait for `APP2 OK: API 0.23.0` after local and public checks of readiness,
OpenAPI thumbnail routes, retry fields, worker lanes, model configuration
and Redis. Publish the matching frontend from the verified GitHub commit.
Check `/build-info.json`, the sign-in page and the browser session gateway.

If preparation fails, inspect the private prepare log. If the handoff
fails, the deployer attempts to restore the previous runtime. The database
keeps any completed migration. Check the selected release and readiness.
Rerunning the command accepts the verified migration and checks an already
active release without restarting it. Investigate unfinished migrations
before retrying. Never reset the database or mark an incomplete migration
applied. Drain all queued and running work, including scheduled retries,
before reverting to a dispatcher that cannot honor the retry deadline.
