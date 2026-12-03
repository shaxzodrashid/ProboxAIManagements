ARG WORKER_BASE
FROM ghcr.io/astral-sh/uv:0.10.7 AS uv
FROM ${WORKER_BASE} AS editor
USER root
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /tmp/image-editor-source
COPY image-editor.tar /tmp/image-editor.tar
ARG EDITOR_ARCHIVE_SHA256
RUN echo "$EDITOR_ARCHIVE_SHA256  /tmp/image-editor.tar" | sha256sum -c - \
    && tar -xf /tmp/image-editor.tar \
    && UV_PROJECT_ENVIRONMENT=/opt/image-editor/.venv uv sync --locked --no-dev --no-editable --no-cache

FROM ${WORKER_BASE}
COPY --from=editor /opt/image-editor/.venv /opt/image-editor/.venv
ARG EDITOR_REVISION
LABEL uz.probox.image-editor-revision=${EDITOR_REVISION}
