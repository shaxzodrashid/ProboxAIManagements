ARG WORKER_BASE
FROM ${WORKER_BASE}
USER root
# Keep the official manifests intact. Codex selects the catalog for the actor's identity.
RUN set -eu; \
    revision=981b02c0c44058b595f3b4180002c3ae3c806d40; \
    catalog=/opt/proboxai/curated-plugins; \
    git init -q "$catalog"; \
    git -C "$catalog" fetch --depth=1 https://github.com/openai/plugins.git "$revision"; \
    test "$(git -C "$catalog" rev-parse FETCH_HEAD)" = "$revision"; \
    git -C "$catalog" checkout -q --detach FETCH_HEAD; \
    test -s "$catalog/.agents/plugins/api_marketplace.json"; \
    test -s "$catalog/.agents/plugins/marketplace.json"; \
    rm -rf "$catalog/.git"; \
    printf '%s\n' "$revision" > /opt/proboxai/curated-plugins.sha; \
    mv /usr/local/bin/codex /usr/local/bin/probox-codex-native
COPY codex /usr/local/bin/codex
RUN chmod 0755 /usr/local/bin/codex
USER node
ENTRYPOINT ["/usr/local/bin/codex"]
