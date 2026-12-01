FROM ghcr.io/astral-sh/uv:0.10.7 AS uv
FROM node:22-bookworm-slim AS node
FROM python:3.12-slim-trixie AS editor
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /opt/image-editor
# Git archive of ImageEditorPlugin at 24d401800be0060d913349cfcc85e9cab101106e.
COPY image-editor.tar /tmp/image-editor.tar
RUN echo '30cc9c4986d6f59fa81ead41de3dad68b0b972ac7aefec0355859c30e54ec8a8  /tmp/image-editor.tar' | sha256sum -c - \
    && tar -xf /tmp/image-editor.tar \
    && uv sync --locked --no-dev --no-editable --no-cache

FROM python:3.12-slim-trixie
COPY --from=node /usr/local/ /usr/local/
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates git bubblewrap ripgrep \
        imagemagick-7.q16 libmagickcore-7.q16-10-extra fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home node \
    && install -d -o node -g node -m 0700 /profile /profile/.codex \
    && install -d /workspace /etc/codex
COPY --from=editor /opt/image-editor/.venv /opt/image-editor/.venv
WORKDIR /opt/probox/marketplaces/image-editor
COPY --from=editor /opt/image-editor/.agents/plugins/marketplace.json ./.agents/plugins/marketplace.json
COPY --from=editor /opt/image-editor/.codex-plugin/plugin.json ./.codex-plugin/plugin.json
COPY --from=editor /opt/image-editor/skills ./skills
# The immutable catalog is shared. Codex records each installation in its private profile.
RUN printf '%s\n' '[features]' 'plugins = true' '[marketplaces.image-editor-local]' 'source_type = "local"' \
        'source = "/opt/probox/marketplaces/image-editor"' > /etc/codex/config.toml \
    && printf '%s\n' '{"mcpServers":{"image-editor":{"command":"/opt/image-editor/.venv/bin/image-editor-mcp","args":["--managed-workspace","/workspace"],"tool_timeout_sec":130}}}' > .mcp.json \
    && node -e 'const fs = require("node:fs"); \
        const file = ".codex-plugin/plugin.json"; \
        const plugin = JSON.parse(fs.readFileSync(file)); \
        plugin.version = "0.9.1+probox.1"; \
        plugin.description = "Edit project images and export PNG, JPEG, and layered PSD files."; \
        plugin.interface.shortDescription = plugin.description; \
        plugin.interface.longDescription = plugin.description; \
        plugin.interface.defaultPrompt = ["Create a layered image in this workspace and export a PNG."]; \
        fs.writeFileSync(file, JSON.stringify(plugin, null, 2) + "\n");'
# Build context contains the same verified static Linux Codex binary used by ProboxAI.
COPY codex /usr/local/bin/codex
RUN test "$(stat -c %a /usr/local/bin/codex)" = 755 || chmod 0755 /usr/local/bin/codex
ENV HOME=/profile CODEX_HOME=/profile/.codex PYTHONDONTWRITEBYTECODE=1 IMAGE_EDITOR_PSD_BACKEND=portable
WORKDIR /tmp
USER node
ENTRYPOINT ["/usr/local/bin/codex"]
