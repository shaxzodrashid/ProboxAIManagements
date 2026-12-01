FROM node:22-bookworm-slim
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates git bubblewrap ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /profile /profile/.codex
# Build context contains the same verified static Linux Codex binary used by ProboxAI.
COPY codex /usr/local/bin/codex
RUN test "$(stat -c %a /usr/local/bin/codex)" = 755 || chmod 0755 /usr/local/bin/codex
ENV HOME=/profile CODEX_HOME=/profile/.codex
USER node
ENTRYPOINT ["/usr/local/bin/codex"]
