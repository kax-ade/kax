FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
RUN pnpm install --frozen-lockfile --filter cadre-relay...
COPY packages/protocol packages/protocol
COPY packages/relay packages/relay
RUN pnpm --filter @cadre/protocol build \
 && pnpm --filter cadre-relay exec prisma generate \
 && pnpm --filter cadre-relay build

FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY --from=build /repo .
WORKDIR /repo/packages/relay
EXPOSE 8787
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
