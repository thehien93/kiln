# Kiln runner image (spec 7.4). Used for the runner container and the per-slot egress proxy.
# Base: node:24-bookworm-slim, pinned by the multi-arch index digest (works on amd64 and arm64).
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# Versions installed on the owner's machine on 2026-12-03 (spike, spec section 10).
ARG CLAUDE_VERSION=2.1.335
ARG CODEX_VERSION=0.173.0
ARG PNPM_VERSION=10.30.0

# No curl, ping or iproute2: nothing in the image needs a raw socket (spike: keep --cap-drop ALL).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps make=4.3-4.1 \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-fund --no-audit \
      @anthropic-ai/claude-code@${CLAUDE_VERSION} \
      @openai/codex@${CODEX_VERSION} \
      pnpm@${PNPM_VERSION} \
 && npm cache clean --force

# safe.directory in /etc/gitconfig: `git -c safe.directory` has no effect on upload-pack (spike 2).
RUN printf '[safe]\n\tdirectory = /mirror.git\n' > /etc/gitconfig

# Non-root. uid 10001 is deliberately not 1000/1001 (the usual host and CI runner uid), so the
# "mirror owned by another uid" case is exercised on Linux.
RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \
 && mkdir -p /work /opt/kiln \
 && chown 10001:10001 /work
COPY egress-proxy.ts /opt/kiln/egress-proxy.ts

USER 10001
WORKDIR /work
CMD ["sleep", "infinity"]
