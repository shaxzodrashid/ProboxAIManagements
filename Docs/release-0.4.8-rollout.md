# Deploy ProboxAI v0.4.8 on app2

This release adds session attachments, composer mentions and independent approval
and sandbox settings. It uses the v0.4.7 worker image and dependency lockfile.
Deploy the matching web client to expose the new controls.

## Before activation

1. Verify the annotated `v0.4.8` tag and `main` resolve to the same release commit.
   Confirm app2 is running v0.4.7 and drain active session turns.
2. Back up PostgreSQL and apply `20261202000000_session_attachments` with
   `prisma migrate deploy` from the verified v0.4.8 source using the app2 service
   environment files. Confirm `prisma migrate status` reports an up-to-date
   schema. The migration adds `ProboxAiTurn.attachmentPaths` with an empty array
   default, including for existing turns. The deployment wrapper checks the
   migration status before switching versions. See the
   [app2 runbook](deployment-app2.md) and [migration policy](deployment-cli.md).
3. Verify that the service and the worker can access the selected project
   directories. Confirm each browser upload proxy permits the intended request
   size and timeout. A full 512 MiB upload also needs room for multipart framing.

## Activate and verify

Run from the app2 root console after the preflight succeeds.

```bash
(
set -euo pipefail
repo_git() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
repo_git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.8:refs/tags/v0.4.8
test "$(repo_git cat-file -t refs/tags/v0.4.8)" = tag
release=$(repo_git rev-parse 'refs/tags/v0.4.8^{commit}')
test "$(repo_git rev-parse refs/remotes/origin/main)" = "$release"
active=$(cat /srv/proboxai/deploy/current/.deployment-commit)
if [[ "$active" != "$release" ]]; then
  test "$active" = 6b2994046a700ca4a7f8c840dbebf7ddfcef7fb1
  runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy restart
fi
test "$(cat /srv/proboxai/deploy/current/.deployment-commit)" = "$release"
curl -fsS --max-time 10 http://127.0.0.1:3000/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/docs-json | python3 -c \
  'import json,sys; v=json.load(sys.stdin)["info"]["version"]; assert v=="0.4.8", v; print("Public API version " + v)'
)
```

- Resume an existing text-only session. In a test project, start a browser turn
  with a small text file and image, follow up with a file and steer a live turn
  with another file. Check the worker can read them and the new turns show names
  in history. Test a keyed retry with the same files.
- Send an album to a linked Telegram session and confirm it produces one turn.
- In the matching web client, check both mention triggers with a restricted
  member. Verify that a read-only turn stays read-only with each approval mode
  and a shared runner rejects an unrestricted sandbox.

## Rollback

Drain queued and active work that uses the new contract before restoring v0.4.7.
Pause access to sessions using approval and sandbox combinations that v0.4.7
cannot resume. Keep the additive column and uploaded project files in place.
Use the retained release and its normal operator rollback command.

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy rollback
```
