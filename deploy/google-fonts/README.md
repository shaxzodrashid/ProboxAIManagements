# Managed Google Fonts

Run one font service per ProboxAI worker daemon. It uses the same pinned image as
Image Editor. The service exposes only a Unix socket. Mounts are a private SQLite
cache and a socket directory shared read-only with authorized editor workers.
The service has no project, profile, Docker socket or credential mounts.

The service needs outbound HTTPS to `fonts.google.com`, `fonts.googleapis.com` and
`fonts.gstatic.com`. These are the only destinations its client accepts. It ignores
proxy environment variables and rejects redirects. Search terms are filtered in the
editor. Only the selected public family and style go to Google. No API key is required.

## Build and verify

Run from the ProboxAI release checkout as the worker daemon owner. Use the same
Docker context as the API, with Compose v2. Set `PROBOXAI_PLUGIN_IMAGE` to the
current worker image ID and `EDITOR_REPO` and `EDITOR_REVISION` to the ImageEditorPlugin
checkout and the reviewed commit containing the broker. This overlay retains the
existing marketplace package and other plugins.

```bash
set -euo pipefail
if [[ -n ${PROBOXAI_PLUGIN_DOCKER_HOST:-} ]]; then
  unset DOCKER_CONTEXT
  export DOCKER_HOST="$PROBOXAI_PLUGIN_DOCKER_HOST"
fi
base=$(docker image inspect "${PROBOXAI_PLUGIN_IMAGE:?}" --format '{{.Id}}')
revision=$(git -C "${EDITOR_REPO:?}" rev-parse --verify "${EDITOR_REVISION:?}^{commit}")
git -C "$EDITOR_REPO" cat-file -e "$revision:src/image_editor_plugin/font_broker.py"
stage=$(mktemp -d)
trap 'rm -f -- "$stage/image-editor.tar" && rmdir -- "$stage"' EXIT
git -C "$EDITOR_REPO" archive --format=tar -o "$stage/image-editor.tar" "$revision"
digest=$(sha256sum "$stage/image-editor.tar" | cut -d' ' -f1)
parent="probox-font-base:${base:7:16}"
candidate="probox-font-worker:${revision:0:16}-${base:7:16}"
docker tag "$base" "$parent"
docker build -f deploy/psd-worker.Dockerfile --build-arg "WORKER_BASE=$parent" \
  --build-arg "EDITOR_ARCHIVE_SHA256=$digest" --build-arg "EDITOR_REVISION=$revision" \
  -t "$candidate" "$stage"
export PROBOXAI_PLUGIN_IMAGE="$candidate"
docker compose -f deploy/google-fonts/compose.yaml up -d --wait
docker run --rm -i --init --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev \
  --tmpfs /workspace:rw,nosuid,nodev,mode=1777 \
  --mount type=volume,source=probox-google-fonts-socket-v1,target=/run/image-editor-fonts,readonly,volume-nocopy \
  --entrypoint /opt/image-editor/.venv/bin/python "$candidate" -I - < deploy/google-fonts/smoke.py
docker image inspect "$candidate" --format 'PROBOXAI_PLUGIN_IMAGE={{.Id}}'
```

The smoke test runs a fresh managed MCP server. It searches both `all` and `google`,
renders Geologica Regular and Bold, checks their identities, validates the project
and reopens the PNG. A cold cache requires Google access from the service.
The socket health check alone does not prove font download or rendering.

## Activate and roll back

1. Save the previous image pins. Deploy the matching ProboxAI backend. Set the
   service environment's `PROBOXAI_PLUGIN_IMAGE` to the printed SHA-256 ID.
   When `PROBOXAI_EMPLOYEE_IMAGE_WORKER` is already in use, update it to the
   same ID. Set `PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS=true` for the API and
   applicable employee processes. Restart through the regular idle cutover.
2. In a new project session with Image Editor installed, check that
   `system_preflight.outputs.google_fonts` is `broker`. A server or font-search
   denial keeps the socket unavailable. Employee jobs also honor their disabled
   tools. The legacy Bubblewrap pilot has no socket and remains local-only.
3. For rollback, disable the flag and restore the previous pins through the
   same cutover. Once previous workers are idle, use
   `docker compose -f deploy/google-fonts/compose.yaml down` with the candidate
   still set in your shell. Keep the named volumes for future restarts.

The broker's cache volume `probox-google-fonts-cache-v1` holds up to 512 MiB of
font data plus the catalog, SQLite pages and journal. It verifies SHA-256 on each
read, refreshes the catalog daily and faces after 30 days, and reuses stale
verified data when a refresh fails. Old faces are evicted by last use. Keep this
volume private to the single broker instance. An unavailable broker cannot serve
its disk cache. Local fonts remain available.
