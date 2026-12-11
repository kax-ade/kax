# Monitoring the self-host stack

Everything here is optional, and it is what #749's "when it breaks we can tell why" rests on for
the server side. Four pieces, from inside the stack out:

| piece | where | what it answers |
| --- | --- | --- |
| JSON logs with request ids | `docker compose logs kax-api kax-relay` (and `kax-registry` when enabled) | "what happened to *this* request" |
| `/metrics` on each service's internal listener (`:9464`) | scraped by the overlay below | "how much, how often, how slow" |
| `/ready` (per service, public as `/ready/api` and `/ready/relay`) | an external uptime monitor | "is it serving right now" |
| Paging + a public status page | a hosted service (**OWNER**) | "who gets woken, and what users are told" |

The incident procedure, the secret-rotation table and the recommended paging setup are in
[`docs/runbooks/incident.md`](../../docs/runbooks/incident.md).

## Run it

```sh
echo "GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 16)" >> .env
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up -d
ssh -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 your-host   # from your laptop
```

Enable registry monitoring alongside the registry profile so Prometheus alerts when the
registry goes down.

```sh
docker compose --profile registry -f docker-compose.yml -f docker-compose.monitoring.yml \
  -f docker-compose.monitoring.registry.yml up -d
```

The base monitoring overlay has no registry target. Keep any object-store profiles already
required by your registry configuration enabled as well.

Grafana (`http://127.0.0.1:3000`, user `admin`) comes provisioned with the **KAX relay
overview** dashboard: sockets by principal kind, error rate, p95 latency by route, requests by
status, relay message rate, rate-limit rejections and auth failures, database pool saturation,
dependency probe latency, and the visibility sweep's duration.

`alerts.yml` defines what pages (`severity: page`: a service down, Postgres, Redis or object storage
unreachable, more than 5% 5xx) and what only warns. **Alertmanager pages nobody until a
receiver is configured** in `alertmanager.yml`; that is an owner step.

## Why the metrics port is not authenticated

`KAX_METRICS_ADDR` is a second listener rather than a token on the public one. A token can leak
or be left at its example value, and a proxy matcher that is one line too broad publishes
whatever the process serves. A port that caddy does not route and compose does not publish has to
be exposed *on purpose* to be reachable. So: never add `9464` to `ports:`, and never route it.

What the port gives away if it is exposed anyway: request counts by route pattern and status,
latencies, socket counts, pool statistics. No identifiers, no bodies, no addresses.

## The metrics

Common metric names are shared across services. Prometheus's `job` label tells them apart.

| metric | type | labels |
| --- | --- | --- |
| `kax_http_requests_total` | counter | `route` (ServeMux pattern, `unmatched` for a 404 or a 429), `method`, `code` |
| `kax_http_request_duration_seconds` | histogram | `route`, `method` (WebSocket upgrades excluded) |
| `kax_ratelimit_rejections_total` | counter | `bucket` (`global`, `credential`) |
| `kax_auth_failures_total` | counter | `surface` (`http` = any 401, `ws` = refused relay handshake) |
| `kax_dependency_up`, `kax_dependency_probe_seconds` | gauge | `dependency` (`postgres`, `redis`, or registry `objectstore`), probed at scrape time |
| `kax_db_pool_connections` | gauge | `pool`, `state` (`in_use`, `idle`, `max_open`) |
| `kax_db_pool_wait_total`, `kax_db_pool_wait_seconds_total` | counter | `pool` |
| `kax_relay_sockets` | gauge | `principal_kind` (`pending` before `hello`, `user`, `machine`) |
| `kax_relay_rooms` | gauge | |
| `kax_relay_messages_total`, `kax_relay_message_bytes_total` | counter | `direction` (`in`, `out`) |
| `kax_relay_room_requests_total` | counter | `type`, `outcome` (`granted`, `denied`) |
| `kax_relay_socket_closes_total` | counter | `code` (the relay's close code, `peer_<code>`, or `abort`) |
| `kax_relay_socket_refusals_total` | counter | `bound` (the connection cap that refused the upgrade) |
| `kax_relay_turn_credentials_issued_total` | counter | |
| `kax_relay_targeted_undelivered_total` | counter | |
| `kax_relay_visibility_sweep_seconds` | histogram | |
| `kax_build_info` | gauge | `service`, `version` |
| `process_start_time_seconds`, `go_goroutines`, `go_memstats_heap_alloc_bytes` | gauge | |
