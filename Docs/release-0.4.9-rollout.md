# Deploy ProboxAI v0.4.9 on app2

This release checks Image Editor readiness on turns that request its tools.
It uses the current app2 plugin worker image and the v0.4.8 schema.

## Activate and verify

Allow active turns to finish. Run this block from the app2 root console.

```bash
(
set -euo pipefail
repo_git() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
repo_git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.9:refs/tags/v0.4.9
test "$(repo_git cat-file -t refs/tags/v0.4.9)" = tag
release=$(repo_git rev-parse 'refs/tags/v0.4.9^{commit}')
test "$(repo_git rev-parse refs/remotes/origin/main)" = "$release"
active=$(cat /srv/proboxai/deploy/current/.deployment-commit)
if [[ "$active" != "$release" ]]; then
  test "$active" = 5224dc1e1c3f1673f4b08109cf9086f82dd22cd3
  runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy restart
fi
test "$(cat /srv/proboxai/deploy/current/.deployment-commit)" = "$release"
curl -fsS --max-time 10 http://127.0.0.1:3000/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/docs-json | python3 -c \
  'import json,sys; v=json.load(sys.stdin)["info"]["version"]; assert v=="0.4.9", v; print("Public API version " + v)'
)
```

## Procare acceptance

1. Resume Procare test session S-649. Send “Use Image Editor to call the native
   `system_preflight` tool and report its workspace mode.” If the project asks
   for approval, approve the read-only preflight call once. In the run details,
   verify `image-editor.system_preflight` completed successfully and returned
   workspace mode `managed`.
2. Send “Reply with exactly `PROCARE_TEXT_OK`.” Verify the turn completes and
   returns the requested text.
3. The real App Server integration tests force the editor to fail and verify
   both the targeted turn error and the unrelated turn's completion. Keep the
   live project tool policy in effect during browser acceptance.

## Rollback

Drain active turns and select the retained v0.4.8 runtime through the existing
operator wrapper.

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy rollback
```
