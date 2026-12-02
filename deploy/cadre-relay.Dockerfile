# cadre-relay: the `/relay/v1` WebSocket ingress, the machine plane, and the archive control
# plane.
#
# Same shape as cadre-api.Dockerfile and for the same reasons -- see its header for why the
# binary is PID 1 rather than the child of a shell, and why the runtime stage is alpine rather
# than scratch. The only differences here are the command built and the port exposed.
#
# One thing this image does **not** do that the Node relay image did: run migrations. The
# schema belongs to `cadre-api`, which owns it and applies it at boot; this service reads those
# tables (and writes three of its own) through a pool whose sessions are read-only where they
# can be. Two containers racing `goose up` on one database is a lock contention problem with no
# upside, so only one of them has the migrations.

# Same major.minor as the `toolchain` line in services/api/go.mod, which is the version of record.
# The upstream `golang:` image sets GOTOOLCHAIN=local, so the build cannot read that line and uses
# whichever 1.26 patch the image currently is (#736).
FROM golang:1.26.11-alpine AS build
WORKDIR /src

COPY services/api/go.mod services/api/go.sum ./
RUN go mod download

COPY services/api .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/cadre-relay ./cmd/cadre-relay

FROM alpine:3.22
RUN adduser -D -H -u 10001 cadre
COPY --from=build /out/cadre-relay /usr/local/bin/cadre-relay
USER cadre
# CADRE_RELAY_ADDR is what compose sets to `:8790`; the in-process default binds loopback.
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/cadre-relay"]
