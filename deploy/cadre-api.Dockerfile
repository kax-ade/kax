# cadre-api: identity, accounts, tokens, devices, recovery, and the org plane.
#
# Two things this file does deliberately differently from the Node relay image it replaces,
# both of which were defects there rather than style:
#
#  1. **The binary is PID 1.** The old image ended in
#     `CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]`, which makes `sh`
#     PID 1. `docker stop` then signals the shell, the shell forwards nothing, and node is
#     SIGKILLed when the timeout expires -- so a successful `docker stop` proved the shell had
#     exited and nothing at all about the server having finished a write. `ENTRYPOINT` in exec
#     form puts the Go binary at PID 1, where its `signal.Notify(SIGTERM, SIGINT)` handler and
#     its shutdown grace actually run.
#  2. **Migrations are the binary's own first act**, not a second command chained in front of
#     it. `cmd/cadre-api` applies the embedded goose migrations before it listens
#     (`migrations/embed.go` explains why they are embedded rather than mounted), so there is
#     nothing to sequence in a shell and no way for the image to hold code whose DDL it does
#     not carry.
#
# Static build, alpine runtime. `CGO_ENABLED=0` because nothing here needs libc -- pgx is pure
# Go -- and a static binary is what lets the runtime stage be chosen for something other than
# matching the builder's libc. alpine rather than scratch or distroless for one reason: busybox
# `wget`, which is what the compose healthcheck calls. A scratch image cannot answer a
# healthcheck about itself without shipping a second binary to do it.

# Same major.minor as the `toolchain` line in services/api/go.mod, which is the version of record.
# The upstream `golang:` image sets GOTOOLCHAIN=local, so the build cannot read that line and uses
# whichever 1.26 patch the image currently is (#736).
FROM golang:1.26.11-alpine AS build
WORKDIR /src

# The manifests first, so a source-only change reuses the module download layer.
COPY services/api/go.mod services/api/go.sum ./
RUN go mod download

COPY services/api .
# -trimpath so the binary carries no build-host paths; -s -w drops the symbol table and DWARF,
# which nothing in this deployment reads (panics still carry file:line -- that comes from the
# pclntab, which -w does not touch).
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/cadre-api ./cmd/cadre-api

FROM alpine:3.22
# Unprivileged, and with no home directory or shell to be useful to anything that gets in. The
# service reads its configuration from the environment and writes nothing to disk.
RUN adduser -D -H -u 10001 cadre
COPY --from=build /out/cadre-api /usr/local/bin/cadre-api
USER cadre
# Documents the port for the proxy; it publishes nothing. The listen address is
# CADRE_API_ADDR, which compose sets to `:8788` -- the in-process default is `127.0.0.1:8788`,
# which is right for a developer and unreachable from outside a container.
EXPOSE 8788
ENTRYPOINT ["/usr/local/bin/cadre-api"]
