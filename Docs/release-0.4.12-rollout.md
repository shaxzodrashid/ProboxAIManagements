# Deploy ProboxAI v0.4.12 on app2

Upgrade directly from v0.4.9. The v0.4.11 rollout stopped in a host-side
Python test before it reached the worker integration tests or restarted the
API. That test used the `args` property of a mock call, which
[Python added in 3.8](https://docs.python.org/3/library/unittest.mock.html#unittest.mock.Mock.call_args).
This version uses the recorded call tuple and runs the same checks. The
application, sandbox launcher, worker image and database schema are unchanged
from v0.4.11.

Let active turns finish, then run this block in the app2 root Bash console.

```bash
runuser -u proboxai -- bash -euo pipefail <<'DEPLOY'
cd /srv/proboxai/api
git fetch origin tag v0.4.12
test "$(git cat-file -t refs/tags/v0.4.12)" = tag
release=$(git rev-parse 'refs/tags/v0.4.12^{commit}')
script=$(git show "$release:deploy/app2-release-0.4.12.sh")
bash -c "$script" rollout "$release"
DEPLOY
```

The [rollout script](../deploy/app2-release-0.4.12.sh) runs all five Python
tests, including the six mount-denial cases. It then checks PNG export,
native shell reads and writes, and read-only enforcement with the configured
worker and with a forced procfs denial. If either suite fails, the running API
stays in place. After activation the last two lines confirm v0.4.12, PostgreSQL
and MinIO through loopback and the public hostname.

No Python upgrade, manual ACL change, worker rebuild or database migration is
needed. The [worker behavior and recovery notes](release-0.4.11-rollout.md)
still apply. After rollout, verify a fresh project-root export and shell read
in a signed-in project session.
