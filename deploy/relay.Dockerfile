FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/crypto/package.json packages/crypto/
COPY packages/relay/package.json packages/relay/
# packages/relay/web is a separate workspace package, not a dependency of cadre-relay:
# its bundle is an artifact the relay serves, not something it imports. It therefore has
# to be named in the filters explicitly, or the browser UI (/login, /register, /verify and
# the `cadre login` device page at /device) is missing from the image. It is also a
# lockfile importer, so --frozen-lockfile needs its manifest.
COPY packages/relay/web/package.json packages/relay/web/
# cadre-relay's postinstall is `prisma generate`, so the schema has to be in place before
# install runs or the build stage dies with "prisma/schema.prisma: file not found" (the
# postinstall arrived in #26, after this stage was written). Copying the directory rather
# than the whole package keeps the install layer keyed to the lockfile plus the schema.
COPY packages/relay/prisma packages/relay/prisma
RUN pnpm install --frozen-lockfile --filter cadre-relay... --filter @cadre/relay-web
COPY packages/protocol packages/protocol
COPY packages/crypto packages/crypto
COPY packages/relay packages/relay
# prisma generate before the relay tsc build (relay imports @prisma/client types);
# `-r ... build` builds the whole relay closure (crypto, protocol, relay) in topo order.
# @cadre/relay-web's vite build writes packages/relay/dist/web, which is where WEB_ROOT
# defaults to; it only empties that subdirectory, so it cannot race the relay's tsc output.
RUN pnpm --filter cadre-relay exec prisma generate \
 && pnpm -r --filter cadre-relay... --filter @cadre/relay-web build

FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY --from=build /repo .
WORKDIR /repo/packages/relay
EXPOSE 8787
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
