# syntax=docker/dockerfile:1.7
ARG BASE_IMAGE
ARG VIDEO_RUNTIME_IMAGE=runtime
FROM ghcr.io/astral-sh/uv:0.10.7 AS uv
FROM ${BASE_IMAGE} AS runtime
USER root
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg chromium && rm -rf /var/lib/apt/lists/* && install -d -o node -g node /run/video
COPY --from=video /pyproject.toml /uv.lock /opt/video/
WORKDIR /opt/video
ENV UV_LINK_MODE=copy
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --extra hosted --extra alignment --no-dev --no-install-project
RUN /opt/video/.venv/bin/python -c "import whisper; whisper.load_model('small', device='cpu', download_root='/opt/video/models')"
FROM ${VIDEO_RUNTIME_IMAGE} AS distribution
USER root
WORKDIR /opt/video
COPY --from=video /uv.lock /tmp/video-build.lock
RUN cmp uv.lock /tmp/video-build.lock
COPY --from=video /pyproject.toml ./
COPY --from=video /src ./src
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --python /opt/video/.venv/bin/python --reinstall --no-deps .
COPY --from=video /director/package*.json /director/*.mjs /opt/video/director/
RUN cd /opt/video/director && npm ci --omit=dev
ENV VIDEO_CHROMIUM_PATH=/usr/bin/chromium VIDEO_DIRECTOR_ROOT=/opt/video/director VIDEO_ALIGN_WEIGHTS=/opt/video/models PYTHONDONTWRITEBYTECODE=1
WORKDIR /opt/probox/marketplaces/video
COPY --from=video /.agents ./.agents
COPY --from=video /.codex-plugin ./.codex-plugin
COPY --from=video /skills ./skills
RUN printf '%s\n' '{"mcpServers":{"video":{"command":"/opt/video/.venv/bin/video-mcp","args":["--broker-socket","/run/video/broker.sock"],"tool_timeout_sec":180}}}' > .mcp.json && { grep -Fqx '[marketplaces.video-local]' /etc/codex/config.toml || printf '\n[marketplaces.video-local]\nsource_type="local"\nsource="/opt/probox/marketplaces/video"\n' >> /etc/codex/config.toml; }
WORKDIR /tmp
USER node
