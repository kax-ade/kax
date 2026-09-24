# Publishing the local stack at `https://relay.example.com`

**Date:** 2026-08-30
**Status:** design approved, not yet deployed

Reach the dev stack running on this Windows machine from the public internet at
`https://relay.example.com`, so the desktop app and the browser sign-in pages both work
against one real origin with a real certificate.

## What was measured first

The request was "reverse proxy the local relay + api, with caddy on the remote and frp
here." Two of those three pieces turned out to be unnecessary, so the measurements that
retired them are recorded here rather than the plan that assumed them.

| | finding |
|---|---|
| DNS | `relay.example.com` already has an A record for **203.0.113.10**, the target server. Nothing to create. A local lookup answers `198.18.0.8`, which is a Clash fake-IP and not the truth; resolve from the server. |
| Remote `:80`/`:443` | Held by **nginx 1.24 + certbot**, fronting four live vhosts (unrelated services, not named here). Caddy cannot have those sockets without evicting them. |
| ZeroTier | Both machines are already members of net `<network-id>` — server `192.0.2.1`, this box `192.0.2.10`. Server→here: 4/4 packets, ~39 ms avg. |
| Precedent | An existing vhost on that server **already** proxies over that same overlay, to the NAS at `192.0.2.20`. This is a pattern the server runs in production, not a new idea. |
| Local stack | `cadre-api`, `cadre-relay`, `postgres`, `redis`, `minio` running. Both Go services bind `127.0.0.1` only, so nothing is on the ZeroTier interface yet. `web` and `caddy` sit behind the `proxy` profile and are down. |
| Current TLS | There is **no vhost for `relay.example.com`**, so nginx falls through to the first `:443 ssl` block and serves the **`other.example.com`** certificate. That name mismatch is the reported "https is not correctly configured". |

So: **frp is redundant** — ZeroTier is already the tunnel, already encrypted peer-to-peer,
and already trusted for this exact job on this exact server. **Caddy on the remote is the
wrong tool** — nginx owns the sockets and the certbot renewal timer. The Caddy that *is*
wanted is the one already in this repo, running here as the path-splitting origin.

## Architecture

```
   browser / desktop app
        │  https://relay.example.com
        ▼
   203.0.113.10 ── nginx 1.24 vhost + certbot cert          [remote]
        │  http://192.0.2.10:8799
        │  ZeroTier net <network-id>
        ▼
   caddy container, deploy/caddy/Caddyfile UNMODIFIED       [this box]
        ├─ /version /auth/* /users /org /workspaces* /projects/*
        │  /checkouts/* /invites* /enroll/* /.well-known/*  → cadre-api:8788
        ├─ /machines* /ice-servers /relay/v1 /archives*     → cadre-relay:8790
        └─ everything else (/, /login, /register, /verify)  → web:8080
```

The Caddyfile is reused **unedited**, and that is a constraint rather than a convenience.
`deploy/caddy/Caddyfile.lan` already warns that its copy of the routing table means "a bug
found over the LAN is a bug in this file and not in the code under test." A third copy
would give the deployment a third way to disagree with itself.

## Components

### 1. `deploy/docker-compose.tunnel.yml` (new)

A third override, layered after `docker-compose.dev.yml`:

- `caddy.ports: ["${CADRE_TUNNEL_BIND}:8799:80"]`, replacing the base file's `80/443/443udp`.
  `CADRE_TUNNEL_BIND` is required and names this machine's ZeroTier address (e.g. `192.0.2.10`).
  Bound to that address specifically, not `0.0.0.0` — the same reasoning
  `docker-compose.dev.yml` gives for its `127.0.0.1:` prefixes, which is that a laptop
  publishing on every interface is a laptop publishing on the coffee-shop wifi.
- `TRUST_PROXY: "2"` on `cadre-api` and `cadre-relay`.

`TRUST_PROXY` is a **hop count**, not a boolean (`ratelimit.go:119`, `ClientIP` at
`:501`). nginx and caddy are two hops. The dev override sets `"false"`, which would make
the rate limiter bucket every remote user under caddy's single container IP — one user
tripping a limit would lock out all of them.

Brought up with `--profile proxy`, which is what activates `web` and `caddy`. The profile
is not overridden in the file because compose list-merge semantics make that fragile;
the flag is what `docker-compose.dev.yml` already documents.

### 2. `deploy/.env` (two lines, untracked file)

| variable | from | to |
|---|---|---|
| `CADRE_RELAY_DOMAIN` | unset | `:80` |
| `WEB_BASE_URL` | `http://localhost:8788` | `https://relay.example.com` |

`TRUST_PROXY` is deliberately **not** here. The base compose reads it as
`${TRUST_PROXY:-1}`, but `docker-compose.dev.yml` hardcodes `TRUST_PROXY: "false"` in each
service's `environment:`, and a literal in a later override beats the variable in an
earlier one. Setting it in `.env` would look correct and do nothing; the tunnel override
is the only place that can win.

`CADRE_RELAY_DOMAIN=:80` is a bare-port Caddy site address: it matches **any** Host and
**disables automatic HTTPS**, so Caddy will not try to provision a certificate for a name
it cannot validate from behind nginx. Host-agnostic also buys a diagnostic —
`curl http://192.0.2.10:8799/version` from the server exercises the whole local half
without involving nginx or DNS, which is what isolates a fault to one side of the overlay.
`CADDY_TLS_DIRECTIVE` stays unset so that line erases itself; an empty `tls` argument is a
Caddy parse error, which is why the placeholder is the whole directive.

`WEB_BASE_URL` is not cosmetic: it is the base that email verification links are appended
to (`config.go:722`, `validateWebBaseURL`). Left at `localhost:8788`, every verification
link mailed to a remote user points at their own machine.

### 3. Remote `/etc/nginx/sites-available/relay.example.com`

Modelled line-for-line on an existing vhost on the same server, because that file already solved
the same problems on the same nginx:

- `map $http_upgrade $cadre_connection_upgrade` — **scoped name**. That vhost warns
  about collisions between vhost-level maps; two unscoped `$connection_upgrade` maps in
  one nginx is a config-test failure at best.
- `upstream cadre { server 192.0.2.10:8799; keepalive 32; }`
- `proxy_read_timeout 86400s` / `proxy_send_timeout 86400s` / `proxy_buffering off`.
  `/relay/v1` is a **raw WebSocket with no polling fallback** — the Caddyfile says so
  explicitly — so nginx's 60 s default would silently drop every session at the minute
  mark and read as a product bug.
- `proxy_set_header X-Forwarded-Proto $scheme` — without it the services build `http://`
  URLs behind a TLS terminator.
- `client_max_body_size 100m`, matching that vhost.

TLS via `certbot --nginx -d relay.example.com`, which is how the other names on this
box are issued and renewed. This is what replaces the wrong-name certificate currently
being served.

### 3b. CORS at the vhost — a deliberate deviation

Added after the first deploy, when the desktop app could not reach the origin and reported
"Couldn't reach relay.example.com."

The services emit no `Access-Control-*` headers **by design**: the architecture's premise
is that a client sees a single origin. That holds for the browser sign-in pages, which are
served from this same name. It does not hold for the desktop app, which fetches from its
webview — origin `http://localhost:3000` under `tauri dev`, `tauri.localhost` once
packaged — so every relay request is cross-origin and the webview refuses it before it
reaches Go. `probeRelay` surfaces that as `unreachable`, naming neither CORS nor the proxy.

Measured, not assumed: a request carrying `Origin:` came back with no `Access-Control-*`
header of any kind, and none of the three real `SignInDialog` callers passes a `fetchImpl`,
so this is the plain webview `fetch` in packaged builds too.

The vhost now carries an **allow-list** — not `*`, which is incompatible with
`Allow-Credentials`, and not echo-any-origin, which would let any page the user visits make
credentialed requests to this relay. A companion map keeps `Allow-Credentials` from being
emitted beside a refused origin; inert, but it reads like acceptance in a header dump.

This is a deployment-level patch for what may be a product-level gap. If the packaged app
genuinely cannot reach any cross-origin relay, the fix belongs in the client (a
daemon-proxied fetch) or in the services, not in one deployment's proxy. Worth confirming
against a real packaged build before treating the allow-list as the answer.

The vhost is version-controlled at `deploy/nginx/relay.example.com.conf` for the same
reason: a config that exists only on the server is a config nobody reviews.

### 4. Windows Firewall

Inbound allow, TCP 8799, scoped to the ZeroTier interface.

### 5. `CADRE_OFFICIAL_RELAY_URL` — the shipped default

`.github/workflows/installer.yml:139` currently sets `https://cadre.alayalab.ai`. **That
name has no A record** — `getent hosts` returns NXDOMAIN and curl gives `000`. Every
installer built from `main` today therefore ships a "Join the public server" button
pointing at nothing, which is the precise failure the option was added to prevent.

Change it to `https://relay.example.com`. `officialRelay.test.ts:92` asserts only that the
value matches `^https://\S+$`, so the existing tests stay green and still guard the thing
they were written to guard (that the step sets *something*, over https).

**The dev-server fallback at `vite.config.ts:313` does not change.** `http://localhost:3000`
is not a placeholder — it is the vite dev gateway, whose `server.proxy` path-splits to
`cadre-api` and `cadre-relay` exactly as the Caddyfile does, with `devGateway.test.ts`
holding the two tables in step. Pointing dev at the tunnel would route every dev sign-in
from this box to the remote server and back over the overlay, turning a zero-cost local request
into an ~80–160 ms round trip, and would break `pnpm dev` entirely without a network.

The override is documented instead, since it already works in every mode
(`officialRelay.test.ts:97`, "is whatever the build environment names"):

```sh
CADRE_OFFICIAL_RELAY_URL=https://relay.example.com pnpm --filter @cadre/client dev
```

## What will not work, stated up front

1. **Archives will not load remotely.** The relay mints presigned S3 URLs that the
   *client* fetches, against `S3_ENDPOINT=http://minio:9000` — a name that resolves only
   inside the compose network. It cannot be fixed at the proxy: `archive_s3.go:118` forces
   path-style addressing and SigV4 signs host plus full path, so stripping a `/s3` prefix
   invalidates the signature. The real fix is a second name (`s3.relay.example.com`) with
   its own certificate and its own upstream, and `S3_ENDPOINT` set to it. Deferred.
2. **WebRTC P2P will not establish.** coturn is behind the `turn` profile and
   `STUN_URL`/`TURN_URL` are `127.0.0.1:3478`, so `/ice-servers` hands out candidates no
   remote peer can reach. Phase 4 falls back to socket forwarding through the relay —
   DESIGN calls that "the reliability floor" — so sessions still work, just never
   peer-to-peer.
3. **Availability is this laptop's uptime.** nginx answers 502 whenever it sleeps, and
   Docker Desktop has to be running. The ZeroTier address is also assigned from a managed
   pool; pin `192.0.2.10` in ZeroTier Central or a reassignment silently becomes a
   502.

Out of scope here: replacing the committed example secrets and restricting the vhost.
Until the first is done, anyone who has read `deploy/.env.example` can mint tokens that a
stack running on those values will accept, so both must be done before this is treated as
anything but a personal deployment. Refusing the example values at boot is #748.

## Verification

Each step isolates one hop, so a failure names its own cause:

1. `curl -s http://192.0.2.10:8799/version` **from the server** — ZeroTier, Windows
   Firewall, caddy, and cadre-api, without nginx or DNS.
2. `nginx -t` on the remote before any reload.
3. `curl -sI https://relay.example.com/version` from anywhere — adds nginx and the cert.
4. `openssl s_client -servername relay.example.com` shows `CN = relay.example.com`, not
   `other.example.com`.
5. Browser: `https://relay.example.com/login` renders the sign-in page (proves the `web`
   upstream and the unmatched-path fallthrough).
6. WebSocket: `cadre login https://relay.example.com --key <auth-key>` and confirm the
   uplink stays up past 60 s — the timeout that the `proxy_read_timeout` line exists for.

`/health` is deliberately absent from the routing table: both binaries serve it with
different bodies, so the origin has no true answer. Ask the containers.

## Rollback

The remote change is one file plus one symlink. `rm /etc/nginx/sites-enabled/relay.example.com
&& nginx -t && systemctl reload nginx` restores the previous state exactly; the certificate
can stay, unused and harmlessly renewing. Locally, `docker compose ... down` on the tunnel
override leaves the dev stack as it was, since the override adds services rather than
altering the ones already running.
