# Deploy ProboxAI v0.4.6 on app2

This release adds Image Editor to the project Marketplace. The worker includes the editor at revision `24d401800be0060d913349cfcc85e9cab101106e`. The API uses the existing v0.4.5 database schema.

Run the block in an **app2 root Bash shell**. The existing API serves requests while the images are staged. Allow active turns to finish before the final backend restart. The deployment CLI follows `origin/main`, so the commands check it against the release tag again immediately before activation.

```bash
(
set -euo pipefail
repo_git() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
repo_git fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.4.6:refs/tags/v0.4.6
release=$(repo_git rev-parse 'refs/tags/v0.4.6^{commit}')
[[ $(repo_git rev-parse refs/remotes/origin/main) == "$release" ]] || { echo 'GitHub main has moved past v0.4.6. Check the release before deploying.'; exit 1; }

editor=/srv/proboxai/image-editor-src
editor_commit=24d401800be0060d913349cfcc85e9cab101106e
[[ -d "$editor" ]] || (umask 022; git clone --no-checkout https://github.com/shaxzodrashid/ImageEditorPlugin.git "$editor")
git -c safe.directory="$editor" -C "$editor" cat-file -e "$editor_commit^{commit}" 2>/dev/null ||
  git -c safe.directory="$editor" -C "$editor" fetch origin "$editor_commit"

kit=$(mktemp -d /var/tmp/proboxai-v0.4.6.XXXXXXXX)
repo_git archive "$release" deploy | tar -xf - -C "$kit"
stage="$kit/deploy/app2-stage-plugin-worker.sh"
PROBOXAI_PLUGIN_WORKER_REVISION="$release" bash "$stage" --system-docker-smoke | tee "$kit/base.log"
grep -Fxq 'IMAGE_EDITOR_MARKETPLACE=passed' "$kit/base.log"
base=$(sed -n 's/^TESTED_IMAGE=//p' "$kit/base.log")
bash "$stage" --stage-catalog "$base" | tee "$kit/catalog.log"
grep -Fxq 'WORKER_STAGE=passed' "$kit/catalog.log"
worker=$(sed -n 's/^PROBOXAI_PLUGIN_IMAGE=//p' "$kit/catalog.log")

[[ $(repo_git ls-remote origin refs/heads/main | cut -f1) == "$release" ]] || { echo 'GitHub main changed during staging. Check the release before activating.'; exit 1; }
bash "$kit/deploy/curated-catalog/configure-app2.sh" "$worker"
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy restart
test "$(cat /srv/proboxai/deploy/current/.deployment-commit)" = "$release"
curl -fsS https://agent.probox.uz/api/v1/health/ready
)
```

In **Settings → Installation → Plugins**, choose a project and open **Marketplace → Image Editor → Install plugin**. Under **Installed → Image Editor → Check capabilities**, confirm that the editor lists its export tools. A fresh writable session can register `/workspace` and export a PNG in that project. If an older pilot is active, retire its project and user override after verifying the Marketplace installation in that project. [Project plugin contract](project-plugins.md)
