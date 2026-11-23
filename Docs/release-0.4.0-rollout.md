# App2 rollout for backend 0.4.0

This release moves managed runs to Codex App Server over private stdio.
It preserves the existing Codex home, thread IDs, session rows, and event
history. It adds no dependency or database migration relative to 0.3.9.
Keep the installed managed-provider Codex fork and its catalog configuration.
The deployment CLI reads migration status before switching the backend.

## App2 preflight and deploy

Run as root on app2 with the existing operator CLI installed. Let active
coding runs finish before switching the service. Check that the effective
service-account runner exposes App Server. Keep native escalation disabled
unless an independent runtime boundary has already been verified.

```bash
set -euo pipefail

repo=/srv/proboxai/api
deploy=/srv/proboxai/operator/proboxai-deploy
runuser -u proboxai -- "$deploy" status

pid=$(systemctl show --property=MainPID --value proboxai.service)
test "$pid" -gt 0
runner=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PROBOXAI_BIN=//p')
codex=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PROBOXAI_CODEX_BIN=//p')
runner_path=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PATH=//p')
runner=${runner:-proboxai}
runner_env=("PATH=${runner_path:-$PATH}")
if [ -n "$codex" ]; then runner_env+=("PROBOXAI_CODEX_BIN=$codex"); fi
runuser -u proboxai -- env "${runner_env[@]}" "$runner" --version
runuser -u proboxai -- env "${runner_env[@]}" "$runner" app-server --help

runuser -u proboxai -- git -C "$repo" fetch origin \
  refs/heads/main:refs/remotes/origin/main \
  refs/tags/v0.4.0:refs/tags/v0.4.0
test "$(runuser -u proboxai -- git -C "$repo" rev-parse refs/remotes/origin/main)" = \
  "$(runuser -u proboxai -- git -C "$repo" rev-parse 'refs/tags/v0.4.0^{commit}')"
runuser -u proboxai -- "$deploy" restart

runuser -u proboxai -- "$deploy" status
curl --fail --silent --show-error http://127.0.0.1:3000/api/v1/health/ready
runuser -u proboxai -- /usr/local/bin/node \
  /srv/proboxai/deploy/current/scripts/verify-browser-catalog-gateway.mjs \
  https://agent.probox.uz 0.4.0
```

The restart command fetches and builds main, checks the schema, switches the
release, and verifies readiness and version. It restores the previous runtime
if activation fails its health checks. The last command checks the public
browser catalog gateway, which is enabled on app2.

## Runner and Telegram acceptance

Use an authorized test project and the intended provider/model. Start a
read-only REST run and confirm the assistant answer. Resume a previously
completed test thread and check that the original thread ID is retained.
In a private Telegram test chat, start a controlled task, steer it during
execution, and run a follow-up. Exercise `/plan`, `/pending`, and `/stop` using
the same test project. Verify that history and status reflect the observed
outcomes. Confirm each managed provider needed by the deployment. HTTP readiness
only covers the backend and its declared dependencies.

See the [App Server contract](session-app-server.md) for the local binary
integration test and runtime requirements.
