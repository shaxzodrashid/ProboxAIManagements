# Deploy ProboxAI v0.4.15 on app2

Upgrade from v0.4.14 with its existing database schema and Image Editor worker.
The deploy CLI checks migration status before switching releases. The matching
web client is required for the new Files and Trash controls.

## Backend cutover

After publishing the annotated `v0.4.15` tag and its commit to `main`, run this
block from the app2 root Bash console. The deploy CLI builds the pinned release
while the current API serves requests. It checks for pending or active AI turns
before switching and retains the previous release.

```bash
(
  set -euo pipefail
  repo=/srv/proboxai/api
  ref=refs/tags/v0.4.15
  api() { runuser -u proboxai -- "$@"; }
  api git -C "$repo" fetch origin tag v0.4.15
  test "$(api git -C "$repo" cat-file -t "$ref")" = tag
  release=$(api git -C "$repo" rev-parse "$ref^{commit}")
  kit=$(mktemp -d /var/tmp/proboxai-0.4.15.XXXXXXXX)
  trap 'rm -f -- "$kit/deploy.sh"; rmdir -- "$kit"' EXIT
  chmod 0711 "$kit"
  api git -C "$repo" show "$release:deploy.sh" >"$kit/deploy.sh"
  chmod 0444 "$kit/deploy.sh"
  api bash -eu -o pipefail -c '
    source /srv/proboxai/operator/config.sh
    PROBOX_DEPLOY_EXPECTED_COMMIT="$1" PROBOX_DEPLOY_REQUIRE_IDLE=1 bash "$2" restart
  ' _ "$release" "$kit/deploy.sh"
  test "$(cat /srv/proboxai/deploy/current/.deployment-commit)" = "$release"
  for base in http://127.0.0.1:3000 https://agent.probox.uz; do
    curl -fsS --max-time 30 "$base/api/v1/health/ready" | python3 -c '
import json, sys
ready = json.load(sys.stdin)
assert ready["status"] == "ok"
assert all(ready["dependencies"][key] == "ok" for key in ("postgres", "minio"))
'
    curl -fsS --max-time 30 "$base/api/v1/docs-json" | python3 -c '
import json, sys
spec = json.load(sys.stdin)
assert spec["info"]["version"] == "0.4.15"
assert "get" in spec["paths"]["/api/v1/projects/{id}/files/preview"]
assert "put" in spec["paths"]["/api/v1/projects/{projectId}/plugins/{installationId}/version"]
'
  done
  printf 'Verified v0.4.15 at %s on loopback and the public API.\n' "$release"
)
```

## Authenticated acceptance

- With the matching browser client, open a project with a sample image, PDF,
  video and text file. Verify previews, video seeking, original download,
  and permission-appropriate file actions. Check that an inspection PSD still
  opens in the dedicated inspector.
- Move a disposable regular file to Trash. Verify its operation readback and
  restore it to its original location. If the parent is missing, recreate it
  before retrying. Filesystem directory restore requires a supported Windows
  host, so app2 exposes regular-file restore for path-based projects.
- Verify an existing Image Editor installation can still run. When a newer
  compatible Marketplace package is staged, check the update in a test project.
  Confirm the installation ID and approvals survive and a subsequent Session
  uses the new package. See [project plugins](project-plugins.md).
