# Deploy ProboxAI v0.4.11 on app2

Use these commands directly from v0.4.9. The v0.4.10 preflight stopped after the
worker read the private fixture and Image Editor exported its PNG. Both the
native shell startup check and the file read then reported
`bwrap: Can't mount proc on /proc: Operation not permitted`. No migration,
manual ACL change, Docker reconfiguration or worker image rebuild is needed.

The [pinned Codex preflight](https://github.com/shaxzodrashid/ProboxAI/blob/f3f28ec741c1923825700bfb8d1383c753d4cc4d/codex-rs/linux-sandbox/src/linux_run_main.rs#L1113-L1118)
recognizes a denial at `/newroot/proc`.
[Bubblewrap 0.12.0](https://github.com/containers/bubblewrap/blob/v0.12.0/bubblewrap.c#L1294-L1302)
reports the requested destination, which is `/proc` in this worker.

Allow active turns to finish, then run this block in the app2 root Bash console.

```bash
runuser -u proboxai -- bash -euo pipefail <<'DEPLOY'
cd /srv/proboxai/api
git fetch origin tag v0.4.11
test "$(git cat-file -t refs/tags/v0.4.11)" = tag
release=$(git rev-parse 'refs/tags/v0.4.11^{commit}')
script=$(git show "$release:deploy/app2-release-0.4.11.sh")
bash -c "$script" rollout "$release"
DEPLOY
```

The [rollout script](../deploy/app2-release-0.4.11.sh) runs the worker tests on
disposable projects before switching the API. It checks project-root PNG
export, shell reads and writes, and read-only denials. A second run forces the
reported mount error and verifies that the shell can run Node while its
`/proc` is empty and mounted read-only. A failed preflight leaves the current
API serving. On success, the deployment checks the exact commit, loopback and
public versions, PostgreSQL and MinIO.

The worker keeps its PID, IPC, network and filesystem isolation. When Linux
denies a fresh procfs mount, tools that read process details from `/proc`
cannot use that information. Ordinary file access and editor exports remain
available. In a production Workspace write session, check a fresh PNG export
at the project root and read it with the native shell. Confirm a Read-only
session can read the export and refuses a new write.

The deployment retains the previous runtime and attempts to restore it if
activation fails. A failure during the public checks can leave the new API
running. Use `runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status`
to see the selected runtime. Project files and their ACLs persist across a
runtime rollback.
