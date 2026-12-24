# Kiln verify image (spec 7.4): the disposable container that installs, prepares and grades one export of a head.
# Same pinned base as the runner image. Adds `make` (the kit Makefile and scripts/verify need it) and the
# helpers below, which are part of this guardrail path and never come from the code being graded.
# No git: the checkout has no .git. No agent CLI: no model key ever enters this image's containers.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# pnpm is installed with `npm ci` from npm/package-lock.json (version and sha512 integrity of every package). Not pinned (known
# limit): the Debian packages below. See PINNING.md.
RUN apt-get update \
 && apt-get install -y --no-install-recommends make ca-certificates procps \
 && rm -rf /var/lib/apt/lists/*

COPY npm/package.json npm/package-lock.json /opt/kiln-npm/
RUN set -eu; \
    cd /opt/kiln-npm; \
    npm ci --ignore-scripts --no-fund --no-audit; \
    ln -s /opt/kiln-npm/node_modules/.bin/pnpm /usr/local/bin/pnpm; \
    ln -s /opt/kiln-npm/node_modules/.bin/pnpx /usr/local/bin/pnpx; \
    rm -rf /tmp/* "$HOME/.npm"; \
    chmod -R a+rX /opt/kiln-npm

RUN useradd --create-home --uid 10001 --shell /bin/bash kiln \
 && mkdir -p /checkout /evidence /opt/kiln \
 && chown 10001:10001 /checkout /evidence \
 && chmod 0700 /evidence
COPY kiln-prepare.mjs kiln-read-evidence.mjs kiln-integrity.mjs kiln-integrity-faults.mjs kiln-walk.mjs kiln-rebuild-guard.mjs /opt/kiln/

USER 10001
WORKDIR /checkout
CMD ["sleep", "infinity"]
