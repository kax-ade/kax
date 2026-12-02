# cadre-registry: the `/registry/v1` plugin registry - the catalog, the publish path and the
# presigned archive downloads (plugin-packages design §4.1).
#
# Same shape as cadre-api.Dockerfile and cadre-relay.Dockerfile, and for the same reasons -- see
# cadre-api's header for why the binary is PID 1 rather than the child of a shell, and why the
# runtime stage is alpine rather than scratch. The only differences here are the command built and
# the port exposed. A third service that differed from the second for no stated reason would be a
# maintenance trap.
#
# Migrations: unlike cadre-relay, this service **does** run them - but only over the schema it owns
# (`CADRE_REGISTRY_DB_SCHEMA`, its own embedded `migrations/registry` set and its own goose version
# table). That is not the contention cadre-relay's header rules out: `cadre-api` still owns the
# `api` schema and is the only thing that migrates it, and this service only ever reads from there.
# Two containers racing `goose up` over *one* schema is the thing with no upside; two schemas with
# one owner each is the separation that makes a third service deployable at all.

FROM golang:1.26.11-alpine AS build
WORKDIR /src

COPY services/api/go.mod services/api/go.sum ./
RUN go mod download

COPY services/api .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/cadre-registry ./cmd/cadre-registry

FROM alpine:3.22
RUN adduser -D -H -u 10001 cadre
COPY --from=build /out/cadre-registry /usr/local/bin/cadre-registry
USER cadre
# CADRE_REGISTRY_ADDR is what compose sets to `:8792`; the in-process default is `:8792` too, since
# this service is only ever reached from another container.
EXPOSE 8792
ENTRYPOINT ["/usr/local/bin/cadre-registry"]
