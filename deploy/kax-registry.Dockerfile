# kax-registry: the `/registry/v1` plugin registry - the catalog, the publish path and the
# presigned archive downloads (plugin-packages design §4.1).
#
# Same shape as kax-api.Dockerfile and kax-relay.Dockerfile, and for the same reasons -- see
# kax-api's header for why the binary is PID 1 rather than the child of a shell, and why the
# runtime stage is alpine rather than scratch. The only differences here are the command built and
# the port exposed. A third service that differed from the second for no stated reason would be a
# maintenance trap.
#
# Migrations: unlike kax-relay, this service **does** run them - but only over the schema it owns
# (`KAX_REGISTRY_DB_SCHEMA`, its own embedded `migrations/registry` set and its own goose version
# table). That is not the contention kax-relay's header rules out: `kax-api` still owns the
# `api` schema and is the only thing that migrates it, and this service only ever reads from there.
# Two containers racing `goose up` over *one* schema is the thing with no upside; two schemas with
# one owner each is the separation that makes a third service deployable at all.

FROM golang:1.26.12-alpine AS build
WORKDIR /src

COPY services/api/go.mod services/api/go.sum ./
RUN go mod download

COPY services/api .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/kax-registry ./cmd/kax-registry

FROM alpine:3.22
RUN adduser -D -H -u 10001 kax
COPY --from=build /out/kax-registry /usr/local/bin/kax-registry
USER kax
# KAX_REGISTRY_ADDR is what compose sets to `:8792`; the in-process default is `:8792` too, since
# this service is only ever reached from another container.
EXPOSE 8792
ENTRYPOINT ["/usr/local/bin/kax-registry"]
