# Deploy ProboxAI v0.4.10 on app2

This upgrade from v0.4.9 uses the existing database schema, service environment
and rootless plugin worker image. Keep the existing Image Editor installation
and any project-specific approval rules. An installation with no explicit rule
will approve the bundled local editor tools by default after activation.

## Deploy and verify

Let active turns finish. Run this block from the app2 root Bash console.

```bash
runuser -u proboxai -- bash -euo pipefail <<'DEPLOY'
cd /srv/proboxai/api
git fetch origin tag v0.4.10
test "$(git cat-file -t refs/tags/v0.4.10)" = tag
release=$(git rev-parse 'refs/tags/v0.4.10^{commit}')
script=$(git show "$release:deploy/app2-release-0.4.10.sh")
bash -c "$script" rollout "$release"
DEPLOY
```

The [rollout script](../deploy/app2-release-0.4.10.sh) first runs the tagged
worker tests on disposable projects with the configured image. The tests check
access to private input files, a 100×100 PNG export, sandboxed shell commands
and read-only write denials. A preflight failure leaves the running API in
place. The tagged deployment CLI then loads the host operator configuration and
checks the fetched commit under the deployment lock before building the release.
It retains the previous runtime. The last two lines confirm the new version and
the health of PostgreSQL and MinIO through loopback and the public hostname.
Rerunning the block while this commit is active repeats verification without a
restart.

## Verify a project session

In a project with Image Editor installed, start a Workspace write turn. Ask it
to create a new 100×100 editor project and export a PNG at the project root.
Use fresh filenames. Verify the PNG opens from Files and a native shell command
can read it. In a Read-only turn, verify it can read the file and cannot create
a second output. Existing explicit approval prompts and denials still apply.

The API provisions POSIX ACLs on service-owned content in the selected directory
as needed. The deployment does not need a manual folder grant. Keep any existing
ACL backups for projects where the operator applied a prior workaround.

## Recovery

On a failed activation the deployment CLI attempts to restore the previously
selected runtime and verify its health. A public verification failure after
activation can leave v0.4.10 running. Check the selection with
`runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status` before
taking further action. The first line reporting the selected runtime records
the previous release directory. Selecting older code preserves project files
and any workspace ACLs already applied. Consult the
[deployment recovery procedure](deployment-cli.md#preparation-failure-and-rollback)
for service recovery.
