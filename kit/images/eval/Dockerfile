# Kiln eval image (spec 7.4): the container that runs the evaluator CLI and its browser. Nothing from the product
# repo is installed or run in it: the checkout is only read. No pnpm, no make, no Codex, no model key in the image.
# Same pinned base as the runner and verify images (multi-arch index digest).
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# The Claude CLI and @playwright/mcp (0.0.88, which depends on one exact playwright-core and so fixes the Chromium
# revision) are installed with `npm ci` from npm/package-lock.json: every package of the tree, native CLI binaries
# included, is pinned by version and sha512 integrity. A changed tarball fails the build.
# `npm ci --ignore-scripts` runs no install script; only @anthropic-ai/claude-code's postinstall (it links the native binary from the
# locked platform package) runs, by name, and the build fails when `claude` does not start with CLAUDE_VERSION. CLAUDE_VERSION must equal
# the one in package.json and the runner image (engine/src/evaluate/config.test.ts checks all three).
ARG CLAUDE_VERSION=2.1.335

# Debian packages are pinned to the versions of bookworm on 2026-12-19. When bookworm moves on, the build fails
# loudly (fail closed) and the pins are bumped in a reviewed change. The Chromium shared libraries below come from
# `playwright install --with-deps` and are not pinned: that is a known limit.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 procps=2:4.0.2-3 \
 && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
COPY npm/package.json npm/package-lock.json /opt/kiln-npm/
RUN set -eu; \
    cd /opt/kiln-npm; \
    npm ci --ignore-scripts --no-fund --no-audit; \
    npm rebuild @anthropic-ai/claude-code --no-fund --no-audit; \
    ln -s /opt/kiln-npm/node_modules/.bin/claude /usr/local/bin/claude; \
    ln -s /opt/kiln-npm/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp; \
    test "$(claude --version)" = "${CLAUDE_VERSION} (Claude Code)"; \
    node /opt/kiln-npm/node_modules/playwright-core/cli.js install --with-deps chromium; \
    rm -rf /tmp/* /var/lib/apt/lists/* "$HOME/.npm"; \
    chmod -R a+rX /opt/pw-browsers /opt/kiln-npm

# safe.directory in /etc/gitconfig: `git -c safe.directory` has no effect on upload-pack (spike 2).
RUN printf '[safe]\n\tdirectory = /mirror.git\n' > /etc/gitconfig

RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \
 && mkdir -p /work /opt/kiln \
 && chown 10001:10001 /work
COPY kiln-mcp-guard.mjs kiln-tree-walk.mjs kiln-defang-links.mjs kiln-limits.mjs api-key-helper /opt/kiln/
RUN chmod 0755 /opt/kiln/api-key-helper

USER 10001
WORKDIR /work
CMD ["sleep", "infinity"]
