FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/crypto/package.json packages/crypto/
COPY packages/relay/package.json packages/relay/
RUN pnpm install --frozen-lockfile --filter cadre-relay...
COPY packages/protocol packages/protocol
COPY packages/crypto packages/crypto
COPY packages/relay packages/relay
# prisma generate before the relay tsc build (relay imports @prisma/client types);
# `-r ... build` builds the whole relay closure (crypto, protocol, relay) in topo order.
RUN pnpm --filter cadre-relay exec prisma generate \
 && pnpm -r --filter cadre-relay... build

FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY --from=build /repo .
WORKDIR /repo/packages/relay
EXPOSE 8787
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
