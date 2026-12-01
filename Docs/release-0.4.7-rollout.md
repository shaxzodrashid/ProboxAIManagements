# Deploy ProboxAI v0.4.7 on app2

This backend hotfix makes the catalog and legacy thread imports readable to the
rootless worker. It stages one file at a time in a private service directory.
The importer writes the rollout inside the receiving Codex profile with mode
`0600`. Use the existing v0.4.6 worker image, service configuration,
and database schema.

## Activate the release

Run in the app2 root Bash console after publishing the annotated v0.4.7 tag and
its commit to main. Allow active turns to finish before restarting.

```bash
(
set -euo pipefail
repo_git() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
repo_git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.7:refs/tags/v0.4.7
release=$(repo_git rev-parse 'refs/tags/v0.4.7^{commit}')
[[ "$(repo_git rev-parse refs/remotes/origin/main)" == "$release" ]] ||
  { echo 'Remote main differs from v0.4.7. Stop and check the release.' >&2; exit 1; }

active=$(cat /srv/proboxai/deploy/current/.deployment-commit)
if [[ "$active" != "$release" ]]; then
  [[ "$active" == 5f8c1d6033aa97b08a56fc67989d3affb6f15e87 ]] ||
    { echo 'Expected v0.4.6 as the active base.' >&2; exit 1; }
  runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy restart
fi
test "$(cat /srv/proboxai/deploy/current/.deployment-commit)" = "$release"
curl -fsS --max-time 10 http://127.0.0.1:3000/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/health/ready
curl -fsS --max-time 30 https://agent.probox.uz/api/v1/docs-json | python3 -c \
  'import json,sys; v=json.load(sys.stdin)["info"]["version"]; assert v=="0.4.7", v; print("Public API version " + v)'
)
```

## Verify session execution

- Start a fresh Procare session and send a short text prompt. Expect an assistant
  reply and a completed turn.
- Send a follow-up in S-139. Expect a completed turn on its existing Codex thread.
- If you applied the temporary read ACL to the two source files, remove the
  named entry for the previously reported worker host UID before these checks.

The operator wrapper retains the previous runtime release. If a runtime rollback
is needed, run the following command in the app2 root console.

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy rollback
```
