# The browser sign-in surface (`@cadre/web`), as a static file server.
#
# It exists as its own image because nothing else can serve it any more. The Node relay served
# these pages from its own process through @fastify/static; neither Go binary serves static
# files, deliberately, and the alternative to a container is teaching one of them to -- which
# is a route surface and a path-traversal question added to a service whose job is neither.
#
# caddy rather than nginx so the deployment carries one HTTP server image instead of two, and
# `try_files` so a deep link (/device?user_code=…) reaches index.html rather than 404ing: the
# bundle is a client-side router with no server-side routes at all.

FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/web/package.json packages/web/
COPY packages/crypto/package.json packages/crypto/
# `@cadre/web...` -- the package *and its workspace dependencies* -- and not the whole workspace:
# installing the rest would pull the Tauri and node-pty toolchains into an image that serves seven
# files. The one dependency is `@cadre/crypto`, for the ALTCHA solver at `@cadre/crypto/altcha`
# (#745), which the register page needs to sign up against a relay that requires a proof of work.
#
# This used to say the package "depends on nothing else in it", and filtered on `@cadre/web` alone.
# That stopped being true in #763 and the image build failed with `Rollup failed to resolve import
# "@cadre/crypto/altcha"` -- so the dependency is now named here, and the filter follows the graph
# rather than restating it. A new workspace dependency of `@cadre/web` still needs its directory
# copied below; the build will say which one if it is missed.
RUN pnpm install --frozen-lockfile --filter "@cadre/web..."
COPY packages/crypto packages/crypto
COPY packages/web packages/web
# The privacy notice and beta terms are rendered from these files at /privacy and /terms (#753),
# the alpha's known issues at /known-issues (#756), and the register page compares its origin with
# the official relay named in distribution.env. All are read by the vite build, so all are inputs
# to this image.
COPY docs/legal docs/legal
COPY docs/alpha/known-issues.md docs/alpha/known-issues.md
COPY packages/client/distribution.env packages/client/distribution.env
# Topological, so `@cadre/crypto` is built (tsup, into its `dist/`) before vite resolves its
# `./altcha` export from the web bundle.
RUN pnpm --filter "@cadre/web..." build

FROM caddy:2-alpine
RUN adduser -D -H -u 10001 cadre && chown -R cadre /config /data
COPY --from=build /repo/packages/web/dist /srv
COPY deploy/caddy/web.Caddyfile /etc/caddy/Caddyfile
USER cadre
EXPOSE 8080
