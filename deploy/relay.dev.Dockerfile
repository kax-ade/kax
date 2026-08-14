# Dev image for the relay: dependencies only, no application source.
#
# Source arrives at runtime via read-only bind mounts (see docker-compose.dev.yml),
# and `tsx watch` reloads on edit. Because no source is copied here, editing code
# never invalidates a layer - only a change to pnpm-lock.yaml or a package.json
# triggers a rebuild of the install layer.
#
# node_modules stay owned by the image and are never shadowed by a mount, so the
# Linux/musl native builds (@node-rs/argon2, prisma engines) survive on a Windows host.
# node:22-slim (not -alpine like the prod image): it is the Node 22 base already
# cached on this machine, and glibc avoids musl rebuild issues for the native deps
# (@node-rs/argon2, prisma engines).
FROM node:22-slim
RUN corepack enable

# tsx (TS loader) and nodemon (restarter) are installed globally rather than as
# workspace deps so this dev-only tooling needs no change to package.json /
# pnpm-lock.yaml. nodemon does the watching in polling mode: inotify events do
# not cross a Windows bind mount, so a native fs.watch watcher would see nothing.
RUN npm i -g tsx@4.22.4 nodemon@3.1.10

WORKDIR /repo

# Manifests + lockfile only: this is the cache key for the install below.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/crypto/package.json packages/crypto/
COPY packages/relay/package.json packages/relay/
# packages/relay/web is a lockfile importer; --frozen-lockfile requires its manifest.
COPY packages/relay/web/package.json packages/relay/web/

# The schema is copied *before* the install: `packages/relay` carries a
# `postinstall: prisma generate`, so the install itself needs the schema on disk.
# Copying it afterwards is what broke the production image between #26 and #42.
COPY packages/relay/prisma packages/relay/prisma

RUN pnpm install --frozen-lockfile --filter cadre-relay...

# The generated Prisma client lands in node_modules, so it belongs to the image.
# A schema change therefore needs a rebuild (it is a dependency of the client).
# Re-run explicitly: the postinstall above is a pnpm implementation detail, not a
# guarantee, and this line is what the comment's contract rests on.
RUN pnpm --filter cadre-relay exec prisma generate

# No empty-directory workaround for WEB_ROOT any more: buildApp skips the static routes
# unless the bundle directory actually exists, so the source-only dev container simply
# runs API-only and says so in its log.

WORKDIR /repo/packages/relay
EXPOSE 8787

# One watcher covers the whole relay closure: tsconfig.dev.json maps @cadre/protocol
# and @cadre/crypto to their src, so no dist build step is needed for either.
CMD ["sh", "-c", "npx prisma migrate deploy && exec nodemon --legacy-watch \
  --watch /repo/packages/relay/src \
  --watch /repo/packages/protocol/src \
  --watch /repo/packages/crypto/src \
  --ext ts,json \
  --exec 'tsx --tsconfig tsconfig.dev.json src/server.ts'"]
