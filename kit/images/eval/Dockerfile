# Kiln eval image (spec 7.4): the container that runs the evaluator CLI and its browser. Nothing from the product
# repo is installed or run in it: the checkout is only read. No pnpm, no make, no Codex, no model key in the image.
# Same pinned base as the runner and verify images (multi-arch index digest).
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# Must equal the runner image's CLAUDE_VERSION (engine/src/evaluate/config.test.ts checks it).
ARG CLAUDE_VERSION=2.1.335
# 0.0.88 depends on one exact playwright-core version, which fixes the Chromium revision that is downloaded below.
ARG PLAYWRIGHT_MCP_VERSION=0.0.88
# Integrity of the registry tarball, checked before it is installed (npm view @playwright/mcp@0.0.88 dist.integrity).
ARG PLAYWRIGHT_MCP_INTEGRITY=sha512-NvUihuqaANa3zfMz3wS5NmbqfgH+ZPEYOkdydz6fIeQaKXgzIZrxEE9tSjUl3JPeuLVwbo0s5LLPWPEDGjz3qQ==

# Debian packages are pinned to the versions of bookworm on 2026-12-19. When bookworm moves on, the build fails
# loudly (fail closed) and the pins are bumped in a reviewed change. The Chromium shared libraries below come from
# `playwright install --with-deps` and are not pinned: that is a known limit.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 procps=2:4.0.2-3 \
 && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN set -eu; \
    cd /tmp; \
    npm pack --silent "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" >/tmp/pack.out; \
    tgz="$(cat /tmp/pack.out)"; \
    got="$(node -e 'const c=require("node:crypto");const f=require("node:fs");process.stdout.write("sha512-"+c.createHash("sha512").update(f.readFileSync(process.argv[1])).digest("base64"))' "$tgz")"; \
    [ "$got" = "$PLAYWRIGHT_MCP_INTEGRITY" ] || { echo "integrity mismatch for @playwright/mcp: $got" >&2; exit 1; }; \
    npm install -g --no-fund --no-audit "/tmp/$tgz" "@anthropic-ai/claude-code@${CLAUDE_VERSION}"; \
    node "$(npm root -g)/@playwright/mcp/node_modules/playwright-core/cli.js" install --with-deps chromium; \
    rm -rf /tmp/* /var/lib/apt/lists/* "$HOME/.npm"; \
    chmod -R a+rX /opt/pw-browsers

# safe.directory in /etc/gitconfig: `git -c safe.directory` has no effect on upload-pack (spike 2).
RUN printf '[safe]\n\tdirectory = /mirror.git\n' > /etc/gitconfig

RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \
 && mkdir -p /work /opt/kiln \
 && chown 10001:10001 /work
COPY kiln-mcp-guard.mjs kiln-tree-walk.mjs kiln-defang-links.mjs api-key-helper /opt/kiln/
RUN chmod 0755 /opt/kiln/api-key-helper

USER 10001
WORKDIR /work
CMD ["sleep", "infinity"]
