# Kiln runner image (spec 7.4). Used for the runner container and the per-slot egress proxy.
# Base: node:24-bookworm-slim, pinned by the multi-arch index digest (works on amd64 and arm64).
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# The Claude CLI, Codex and pnpm are installed with `npm ci` from npm/package-lock.json: every package of the tree, native
# CLI binaries included, is pinned by version and sha512 integrity, and a changed tarball fails the build. Versions are those
# installed on the owner's machine on 2026-12-03 (spike, spec section 10). CLAUDE_VERSION must equal the one in npm/package.json
# and the eval image (engine/src/evaluate/config.test.ts and engine/test/images/lockfiles.test.ts check it).
ARG CLAUDE_VERSION=2.1.335

# `npm ci --ignore-scripts` runs no install script; then only the one that is needed runs, by package name: @anthropic-ai/claude-code's
# postinstall links the native binary from the locked optional package (see PINNING.md; a test pins the list of packages that have a script).
# Not pinned (known limit): the Debian packages below except make. See PINNING.md.
# No curl, ping or iproute2: nothing in the image needs a raw socket (spike: keep --cap-drop ALL).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps make=4.3-4.1 \
 && rm -rf /var/lib/apt/lists/*

COPY npm/package.json npm/package-lock.json /opt/kiln-npm/
RUN set -eu; \
    cd /opt/kiln-npm; \
    npm ci --ignore-scripts --no-fund --no-audit; \
    npm rebuild @anthropic-ai/claude-code --no-fund --no-audit; \
    ln -s /opt/kiln-npm/node_modules/.bin/claude /usr/local/bin/claude; \
    ln -s /opt/kiln-npm/node_modules/.bin/codex /usr/local/bin/codex; \
    ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm; \
    ln -s /opt/kiln-npm/node_modules/.bin/pnpx /usr/local/bin/pnpx; \
    test "$(claude --version)" = "${CLAUDE_VERSION} (Claude Code)"; \
    codex --version >/dev/null; \
    pnpm --version >/dev/null; \
    rm -rf /tmp/* "$HOME/.npm"; \
    chmod -R a+rX /opt/kiln-npm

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
