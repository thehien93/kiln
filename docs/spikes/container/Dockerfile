# Spike runner image. Build args pin the CLI versions under test.
FROM node:24-bookworm-slim
ARG CLAUDE_VERSION
ARG CODEX_VERSION
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl procps iproute2 \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-fund --no-audit @anthropic-ai/claude-code@${CLAUDE_VERSION} @openai/codex@${CODEX_VERSION} pnpm@10 \
 && printf '[safe]\n\tdirectory = /mirror.git\n' > /etc/gitconfig \
 && useradd -m -u 1001 -s /bin/bash kiln \
 && mkdir -p /work && chown kiln /work
USER kiln
WORKDIR /work
