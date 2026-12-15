# The sole build context is a clean VideoPlugin checkout. Keep this recipe
# compatible with the Docker Engine builder used by the rootless app2 daemon.
ARG BASE_IMAGE
ARG VIDEO_RUNTIME_IMAGE=runtime
FROM ghcr.io/astral-sh/uv:0.10.7 AS uv
FROM ${BASE_IMAGE} AS runtime
USER root
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg chromium && rm -rf /var/lib/apt/lists/* && install -d -o node -g node /run/video
COPY pyproject.toml uv.lock /opt/video/
WORKDIR /opt/video
ENV UV_LINK_MODE=copy
RUN uv sync --no-cache --locked --extra hosted --extra alignment --no-dev --no-install-project
RUN /opt/video/.venv/bin/python -c "import whisper; whisper.load_model('small', device='cpu', download_root='/opt/video/models')"
FROM ${VIDEO_RUNTIME_IMAGE} AS distribution
USER root
WORKDIR /opt/video
COPY uv.lock /tmp/video-build.lock
RUN cmp uv.lock /tmp/video-build.lock
# The runtime already has pyproject.toml. A no-op COPY immediately before
# copying src can break the classic builder (moby/moby#37965).
COPY src ./src
RUN uv pip install --no-cache --python /opt/video/.venv/bin/python --reinstall --no-deps .
COPY director/package*.json director/*.mjs /opt/video/director/
RUN cd /opt/video/director && npm ci --omit=dev
ENV VIDEO_CHROMIUM_PATH=/usr/bin/chromium VIDEO_DIRECTOR_ROOT=/opt/video/director VIDEO_ALIGN_WEIGHTS=/opt/video/models PYTHONDONTWRITEBYTECODE=1
WORKDIR /opt/probox/marketplaces/video
COPY .agents ./.agents
COPY .codex-plugin ./.codex-plugin
COPY skills ./skills
RUN printf '%s\n' '{"mcpServers":{"video":{"command":"/opt/video/.venv/bin/video-mcp","args":["--broker-socket","/run/video/broker.sock"],"tool_timeout_sec":180}}}' > .mcp.json && { grep -Fqx '[marketplaces.video-local]' /etc/codex/config.toml || printf '\n[marketplaces.video-local]\nsource_type="local"\nsource="/opt/probox/marketplaces/video"\n' >> /etc/codex/config.toml; }
WORKDIR /tmp
USER node
