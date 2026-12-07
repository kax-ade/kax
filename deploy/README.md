# CADRE self-host stack

Nine services and one one-shot: `caddy` (TLS termination and the path split),
`cadre-api` (identity, accounts, tokens, devices, recovery, and the org model),
`cadre-relay` (the `/relay/v1` ingress, the machine plane, presence, archives),
`cadre-registry` (the `/registry/v1` plugin registry: the catalog, publishing, and plugin
archive downloads), `web` (the browser sign-in pages), `postgres`, `redis`, `coturn`
(active in Phase 4), and `garage` (the object store, Garage: archives, and optionally the
registry's bucket), with its one-shot `garage-init` (layout, key, buckets). **`garage` is
opt-in and off by default**, behind the `s3` profile (#782, #997). See
[Archive storage](#archive-storage).
**`cadre-registry` is opt-in too**, behind the `registry` profile, because it does not
start without an object store: either that Garage or an external S3-compatible store named
by `CADRE_REGISTRY_S3_*` (`.env.example`, "Plugin registry").

`garage-init` is the one one-shot, and it exists because Garage cannot provision itself: its
image has no shell, and a layout, a key and buckets are admin-API calls made after it starts.
The two one-shots this stack used to have, `jwks-init` and a bucket-init, were deployment
glue standing in for something a service should do itself, and are gone (see "The JWKS
hand-off" below).

The three CADRE services are Go binaries in `services/api`. Old TypeScript relay
measurements are labeled where they appear in this guide.

`cadre-registry` is the one service with a hard dependency on the object store: every
catalog row points at an object, so it probes its bucket at boot and refuses to start
without one, where `cadre-relay` treats archive storage as optional. A deployment that
does not want a plugin registry should leave the container out rather than half-configure
it.

**Set `CADRE_REGISTRY_S3_PUBLIC_ENDPOINT` to the public origin** (e.g.
`https://relay.example.com`) whenever the registry runs against the bundled Garage. A download
or icon request is answered with a redirect to a presigned URL, and without this that URL names
`http://garage:3900`, which only the compose network resolves -- the catalog works and every
install fails at the client. With it set, the URL is signed for the public origin, and Caddy's
`@registry_objects` route forwards `GET`/`HEAD` on `/<S3_REGISTRY_BUCKET>/*` to Garage with the
Host and path unchanged, which is what SigV4 needs to verify (Garage serves path-style buckets
for any Host; verified against v2.4.1 with a URL signed for another origin). Only that one bucket is routed;
transcript archives are not reachable through the public origin. Responses on that route carry
a sandboxing `Content-Security-Policy` and `nosniff`.

Registry catalog icons use PNG. Releases with legacy SVG icons show the usual fallback icon.
Their archives remain downloadable. After upgrading, remove or block public access to the
standalone `plugins/<id>/<version>/icon.svg` objects in the registry bucket, and purge
copies in any CDN in front of that bucket. The upgrade stops issuing signed links for
those icons. Previously issued links expire under the URL lifetime configured when they
were signed. Publishers can ship a PNG catalog icon in a new release.

A proxy in front of Caddy must forward the Host **as the client sent it, port included**: on a
non-default port, nginx's `$host` drops the port, the signature (made over `relay.example.com:8443`)
no longer matches what reaches Garage, and every download answers `SignatureDoesNotMatch`. Use
`proxy_set_header Host $http_host;` there. On 443 the two are the same.

A registry can also let a GitHub Actions workflow publish with the run's OIDC token instead
of anyone's account: `CADRE_REGISTRY_TRUSTED_PUBLISHERS` maps a publisher to a repository,
ref and optionally workflow file, and `cadre plugin publish --github-oidc` is the client
half. It is how the official plugins' CI (DASHUIBOJI/gear-cadre-plugins) publishes under
`cadre`. `.env.example`'s "Plugin registry" section has the grammar and the value to set.

`cadre-relay` consumes `CADRE_RELAY_REDIS_URL` for cross-node presence and room fan-out,
and degrades to single-node in-memory presence when unset. `cadre-api` reads the same
variable for the org projection bus -- the channel that tells a live socket its user was
removed from a workspace -- and reports `orgbus: "disabled"` when it has none.

**`caddy` is the only service published to a public interface.** Both Go services speak
plaintext HTTP and have no host binding at all; postgres and garage publish nothing in the
base file (the dev override puts them on `127.0.0.1` for local tooling), and coturn uses host networking because TURN needs the real
interfaces. See [TLS](#tls) for what that needs from you before the stack will come up
usefully.

### Which service serves what

Caddy routes by path prefix (`caddy/Caddyfile`). The table is the migration spec's §3:

```
/auth/*  /users  /org  /workspaces  /workspaces/*  /projects/*  /checkouts/*
/invites  /invites/*  /enroll/*  /.well-known/*                    -> cadre-api
/machines  /machines/*  /ice-servers  /relay/v1  /archives
/archives/*                                                       -> cadre-relay
/registry/v1  /registry/v1/*                                      -> cadre-registry
/cadre-plugins/*  (GET, HEAD; the registry's bucket)              -> garage
/  /login  /register  /verify  /device                            -> web
```

`/health` is in **no** matcher, because all three binaries serve it with different bodies
and no single answer through the proxy would be true about the deployment. Reach each
service's own view from the compose network (`cadre-api:8788/health`,
`cadre-relay:8790/health`, `cadre-registry:8792/health`) or read the container
healthchecks.

## Prerequisites

Beyond Docker, TLS termination needs two things that are not in this repo:

- **A DNS name that resolves to this host**, set as `CADRE_RELAY_DOMAIN`. Caddy asks a
  public CA for a certificate for that exact name, and the CA checks the claim by
  connecting to it.
- **Inbound `:80` and `:443` reachable from the internet.** `:443` is where the relay is
  served and `:80` carries the ACME HTTP-01 challenge and the HTTP→HTTPS redirect. Only
  `:443` is strictly load-bearing for issuance - Caddy falls back to the TLS-ALPN-01
  challenge on `:443` when HTTP-01 cannot complete - but open both unless you have a
  reason not to: you lose the redirect otherwise, and TLS-ALPN-01 becomes a single point
  of failure for renewal.

Neither applies if you are only testing locally; see
[Testing TLS without a domain](#testing-tls-without-a-domain).

## Clerk login

Self-hosted relays default to local email/password login. Clerk is optional:

| Setting | Result |
| --- | --- |
| No Clerk settings | Local passwords only |
| Clerk settings, auth mode unset or `mixed` | Clerk and local passwords |
| Clerk settings, `CADRE_API_AUTH_MODE=clerk` | Clerk only |
| `CADRE_API_DEPLOYMENT=official` | Requires Clerk only; startup refuses local/mixed modes |

Create a **confidential web OAuth application for CADRE** in Clerk. Enable the authorization
code grant, PKCE, and scopes `openid profile email`. Register the exact redirect URI
`<WEB_BASE_URL>/auth/clerk/callback`. Use CADRE's own client credentials, not a desktop/public
OAuth client or another product's credentials. Set these on every API replica:

```dotenv
CADRE_CLERK_ISSUER=https://clerk.alayalab.ai
CADRE_CLERK_CLIENT_ID=<cadre-web-client-id>
CADRE_CLERK_CLIENT_SECRET=<cadre-web-client-secret>
CADRE_API_AUTH_MODE=mixed
```

The API exchanges codes and reads identity from the configured issuer's userinfo over HTTPS.
It keeps its own CADRE tokens, device keys, authorization epochs and suspension rules. Provider
tokens are not persisted. API replicas use the shared signing seed to encrypt short-lived OAuth
cookies; rotating that seed invalidates in-flight browser attempts, which can be retried.

For the official relay, set the three Clerk credentials in `.env`, then apply the official policy:

```sh
docker compose -f docker-compose.yml -f docker-compose.official.yml up -d --build
```

This override enforces `CADRE_API_DEPLOYMENT=official` and `CADRE_API_AUTH_MODE=clerk`.
Login, registration, email verification/reclaim and ALTCHA acquisition routes are refused in
Clerk-only mode. Existing refresh tokens, device-key authentication and machine enrollment remain
valid. New desktop/CLI sign-ins use browser device approval. CADRE mail and ALTCHA are unnecessary
in this mode; remove unused SMTP/verification settings from the example. A mixed public relay
still needs the local registration guards described below.

**Migrate existing accounts before switching to Clerk-only.** The service never links an
existing account by email. On historical non-verifying relays, an email address did not prove
ownership. After independently verifying both the CADRE account owner and their immutable Clerk
subject, run on the migrated API:

```sh
docker compose exec cadre-api /cadre-api admin link-clerk -issuer https://clerk.alayalab.ai -subject <verified-clerk-user-id> <cadre-account-id-or-email>
```

The link preserves the account, workspaces and encryption keys, is idempotent for the same
binding, and refuses reassignment. Use the exact issuer configured on the API. An unlinked
Clerk identity with an existing CADRE email is refused with an operator-linking message.
Users without a verified email can create a passwordless CADRE account too.

Clerk does not hold CADRE recovery keys. Users must retain their first-device recovery code or
exported key, or approve from another device. Passwordless account deletion is available at
`<WEB_BASE_URL>/account` after a separate Clerk confirmation bound to the signed-in CADRE account.
Switching Clerk accounts during confirmation is refused. Deletion removes the CADRE binding,
not the external Clerk account.

## Run

1. `cp .env.example .env` and fill in real values. **Every secret the example ships is
   refused at boot** (see [Secrets are checked, not trusted](#secrets-are-checked-not-trusted)),
   so replace them all. Five matter before anything will
   start: `CADRE_RELAY_DOMAIN` and `WEB_BASE_URL` (the same host), `POSTGRES_PASSWORD`,
   `REDIS_PASSWORD` (compose refuses to start without it), and **`CADRE_API_SIGNING_KEY`** -- the Ed25519 key every token is signed with, 32
   base64 bytes from `openssl rand -base64 32`. There is deliberately no fallback for it:
   replicas signing with different keys would each publish only their own JWKS, so a
   token would verify or not depending on which one answered.

   Generate the admin keypair and print its public key:
   `node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('pub:',Buffer.from(k.publicKey).toString('base64'));console.log('sec:',Buffer.from(k.secretKey).toString('base64'))"`
   Keep the secret key safe - it is your admin identity.
   Leave the three `S3_*` empty, as the example does: archive storage is off by default and
   for the alpha, and turning it on takes more than those three lines
   ([Archive storage](#archive-storage)).
2. `docker compose up -d --build`
3. Everything is on `https://<CADRE_RELAY_DOMAIN>`, and caddy's :80/:443 are the only
   published ports besides coturn's (below). Postgres and Garage publish nothing in this file:
   reach Postgres with `docker compose exec postgres psql -U cadre -d cadre`. The dev
   override (`docker-compose.dev.yml`) is what publishes them on `127.0.0.1:15433` and
   `127.0.0.1:9000/9001` for local tooling. coturn serves STUN/TURN for Phase 4 signaling on
   the host's network (`network_mode: host`): open 3478/udp+tcp and the relay port range
   (`min-port`-`max-port` in `coturn/turnserver.conf`) in the host firewall, and set
   `TURN_EXTERNAL_IP` on a host behind 1:1 NAT.
4. Schedule the off-host backup: [Scheduled off-host backups](#scheduled-off-host-backups).

Migrations run automatically, inside `cadre-api`, before it listens: the goose migrations
are embedded in the binary (`services/api/migrations`), so a container can never hold code
whose DDL it does not carry. `cadre-relay` does **not** migrate -- two containers racing
`goose up` on one database is lock contention with no upside.

**The JWKS hand-off.** `cadre-api` publishes its key set at `/.well-known/jwks.json` and
`cadre-relay` verifies against it, fetching it itself from `CADRE_API_JWKS_URL`. The fetch
is bounded (3s timeout, 64 KiB ceiling), cached for 300s to match the `cache-control`
`cadre-api` serves, and refreshed when a token names a `kid` the relay does not hold --
which is what a rotation looks like from the relay's side -- with a 30s cooldown so forged
`kid`s cannot become one outbound request per token. `internal/auth/remote_keys.go` carries
the reasoning for each bound.

**So rotating `CADRE_API_SIGNING_KEY` needs only `cadre-api` recreated**, and the relay picks
the new key up within the cooldown with nothing of its own restarted. Verified on 2026-08-16
by rotating the dev stack's key: a token signed by the new key went `401` -> `200` at the
relay while its container id and `StartedAt` were unchanged, and a token signed by the retired
key went `200` -> `401`.

That last half is the reason a **planned** rotation keeps the old key published for a while.
`CADRE_API_RETIRING_SIGNING_KEYS` (or `CADRE_API_RETIRING_SIGNING_KEYS_FILE`, a file of the
same values one per line) lists keys that `cadre-api` publishes in its JWKS but never signs
with: the active key alone signs, and every token carries its `kid`. Values are base64 32-byte
seeds like `CADRE_API_SIGNING_KEY`, separated by commas or whitespace; a malformed entry is
refused at boot by position without printing it, and a retiring key equal to the active key
or listed twice stops startup. The startup line prints both, as `kid=` and `retiring-kids=`.

1. Move the current key into the retiring list and put a new one in its place, in `.env`:

   ```sh
   CADRE_API_RETIRING_SIGNING_KEYS=<the current CADRE_API_SIGNING_KEY value>
   CADRE_API_SIGNING_KEY=<output of: openssl rand -base64 32>
   ```

   then `docker compose up -d cadre-api`. New tokens carry the new `kid`; tokens the old key
   signed keep verifying, because the document the relay refetches still contains it. What
   the overlap does not cover is the relay's own 30s cooldown: if it fetched the document in
   the half-minute before the switch, a token under the new `kid` is refused until the
   cooldown lets it refetch, and that client retries.
2. Wait at least one access-token lifetime (`CADRE_API_ACCESS_TOKEN_TTL`, 300s by default,
   which bounds user and machine tokens alike) **plus** the clock skew between the hosts, since
   the verifier allows none of its own (§4.1 of the go-services-migration spec). By then every
   token the old key signed has expired.
3. Remove `CADRE_API_RETIRING_SIGNING_KEYS` and `docker compose up -d cadre-api` again.
   `retiring-kids=[]` on the startup line confirms it is gone.

After a **suspected compromise**, skip the overlap: replace `CADRE_API_SIGNING_KEY` and do not
list the leaked key as retiring. Every outstanding token then stops verifying, which is the
point. Not quite at once at the relay: it keeps the set it holds until it refetches, which
the first token under the new `kid` triggers (within the 30s cooldown) and the 300s cache
expiry forces, and a failed refetch keeps the old set — so check that the relay can reach
`CADRE_API_JWKS_URL`. See [the incident runbook](../docs/runbooks/incident.md#8-rotating-secrets-after-a-suspected-compromise).

This replaced a `jwks-init` one-shot that copied the document into a volume both containers
mounted, which made a key change a `--force-recreate` of two services. The one-shot was
standing in for a capability the binary was missing: a service that verifies tokens against
another service's keys should be able to notice that those keys changed, and deployment glue
never could.

`CADRE_API_JWKS_FILE` still exists and still names a document on disk. Set exactly one of
the two -- the relay refuses both at startup, because two sources are two answers to "which
keys does this relay trust", and preferring one silently is how a stale file keeps a retired
key verifying. The file mode is what the Rust integration tests under `crates/` use, since
they have a document and no endpoint.

**`CADRE_API_JWKS_URL` must be `https://`**, with two exceptions: a loopback host, or
anywhere at all when `CADRE_API_JWKS_ALLOW_PLAINTEXT=true`. The compose stack sets that flag,
and the reason it is a flag rather than something the relay works out for itself is worth
knowing before you copy the line. The first version inferred it -- plaintext allowed for any
single-label hostname, on the theory that public DNS cannot resolve `cadre-api` -- and an
independent review took it apart: a DNS search suffix expands a single-label name onto a real
network, and `http://[fe80::1%25eth0]/` parses as a dotless non-IP host, so a link-local
address passed the very check meant to exclude it. Whether a link is private is a fact about
the deployment, not about the string, so the deployment states it. Do not set it where
`cadre-api` is reached over a network anyone else is on: over plaintext, substituting that
document substitutes the signing key for every token the relay accepts. The relay's startup
line prints `PLAINTEXT` when it is on.

Redirects from the JWKS endpoint are **refused** rather than followed, for the same reason:
only the configured URL is validated, so an approved `https://` endpoint answering `302` to
`http://elsewhere/` would otherwise move the trust anchor somewhere the configuration never
approved.

## TLS

`cadre login` posts a password to `/auth/login` and gets a JWT back, and
`cadre login --key` posts a workspace auth key to `/enroll/machine`. Those are
credentials on the wire, so the stack terminates TLS in front of the relay and the relay
itself publishes no host port (issue #5).

**Caddy, not Traefik.** Three reasons, in order of weight:

- Automatic HTTPS is the default rather than a configuration: a hostname and an upstream
  is the whole file. Traefik needs a static config, a dynamic config, a certresolver and
  a label on every routed service to reach the same place.
- **Caddy needs no access to the Docker socket.** Traefik's label-based discovery is
  driven by a bind mount of `/var/run/docker.sock`, which is root-equivalent control of
  the host daemon, handed to the one container that is exposed to the internet. On a
  change whose entire purpose is to reduce exposure, that is the wrong direction.
- WebSocket upgrades need no per-route configuration, which matters here because the
  relay is not a plain REST service (below).

Caddy also has a local CA built in, which is what makes the no-domain path below
possible without a second tool.

### What goes through the proxy

Three upstreams, split by path (see [Which service serves what](#which-service-serves-what)):
REST on `cadre-api` and `cadre-relay`, the browser bundle on `web`, and the
**`/relay/v1` WebSocket** on `cadre-relay`.

The WebSocket is the part worth being careful about - registry, presence and frame
forwarding all ride it, and unlike the socket.io ingress it replaced it has **no polling
fallback**: a proxy that cannot carry a `101 Switching Protocols` does not degrade, it
fails. Caddy v2 hijacks the connection on any `101` and streams proxied responses instead
of buffering them, so this works with no `@websockets` matcher and no `header_up
Connection` lines - the Caddy **v1** recipe still circulating for this is a no-op here.
`deploy/caddy/Caddyfile` says the same thing at the line that omits it.

Verified, not assumed - see [What was and was not
verified](#what-was-and-was-not-verified).

### Testing TLS without a domain

Set `CADRE_RELAY_DOMAIN=localhost` and Caddy signs with its own CA - localhost,
`*.localhost` and bare IPs are routed to the internal issuer automatically, with no
ACME round trip and no public DNS. The dev override wires this up:

```
cd deploy
CADRE_RELAY_DOMAIN=localhost \
  docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile proxy up -d
curl -k https://localhost/health
```

`-k`, or `--cacert` pointed at Caddy's root, because the certificate is signed by a CA
nothing trusts yet:

```
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
curl --cacert ./caddy-root.crt https://localhost/health
```

For a name that is *not* localhost - a LAN hostname such as `cadre.lan` - Caddy would
try public ACME and fail, so name the issuer explicitly in `.env`:

```
CADRE_RELAY_DOMAIN=cadre.lan
CADDY_TLS_DIRECTIVE=tls internal
```

`CADDY_TLS_DIRECTIVE` holds the whole directive rather than just its argument because
`tls` with an empty argument is a Caddyfile parse error, so an unset variable has to
erase the line rather than blank it. Empty - the default - is the production setting.

### Certificates are state

`caddydata` holds the issued certificates *and* the ACME account key. Losing it is not a
slow-burn problem: Caddy re-issues from scratch on the next boot, and Let's Encrypt
allows 5 certificates per name per week. A few `docker compose down -v` cycles is enough
to be rate-limited out of your own relay for a week. Back the volume up, or at minimum
do not pass `-v` to `down` out of habit.

### The services behind a proxy

Two things follow from the services no longer seeing clients directly, and
`docker-compose.yml` sets `TRUST_PROXY=1` -- one hop -- for both:

- **The rate limiter keys on `request.ip`.** Untrusted, that is Caddy's container
  address for every request in the deployment - so the 100/minute limit becomes a single
  bucket shared by all users rather than one per client.
- **So does the request log.** `remoteAddress` in every record would read as the same
  container address, which is no help to anyone investigating anything.

`TRUST_PROXY` defaults to trusting nothing in the services themselves, and that asymmetry
is deliberate:
believing `X-Forwarded-For` is only safe when the caller cannot have written it. Two
things make it safe here, and it is worth being precise about which does the work.

**Caddy replaces the header rather than appending to it.** An incoming
`X-Forwarded-For` from an untrusted peer is discarded and rewritten with that peer's
address, so a public client that sends `X-Forwarded-For: 1.2.3.4` does not get to choose
its own rate-limit key. Measured: that request is attributed to the real client address,
not to `1.2.3.4`. That is what makes trusting the header correct here, and `1` -- exactly
one hop -- is the narrowest statement of it.

**`expose` is documentation, not an ACL.** It is worth saying plainly, because the
tempting version of this paragraph is "nothing but Caddy can reach the relay" and that is
not true: neither service has a *host* binding, but every container on the compose network
can open `cadre-api:8788` or `cadre-relay:8790` directly, and one that did could set any
`X-Forwarded-For` it liked.
That is a much weaker threat than the open internet - it needs a container on this
network already - but the trust boundary is the network, not the proxy.

**Putting something else in front of Caddy takes more than changing this setting.** A CDN
or an outer load balancer is an untrusted peer as far as Caddy is concerned, so Caddy
discards the client address it forwarded and writes the CDN's - and once that has
happened no relay-side setting can recover it, which would make the CDN the rate-limit
key for all of its users. Configure Caddy's own `trusted_proxies` first, then narrow
`TRUST_PROXY` to a hop count to match.

**An address/CIDR list was a Fastify feature and the Go services refuse it at startup**,
by name rather than silently. `proxy-addr`'s grammar - which the deleted relay's
`trustProxy` accepted - includes the symbolic sets `loopback`, `linklocal` and
`uniquelocal`, and a subtly wrong reimplementation of it trusts a header it should not,
which is the whole failure this setting exists to prevent. So the Go limiter accepts
`true`, `false`, and a hop count of 1-10 with the same
`[socket] ++ reverse(X-Forwarded-For)` walk, and rejects the list form loudly instead of
approximating it. A `.env` carried over from the TypeScript relay with a list in it will
fail startup with a message naming the variable; convert it to a hop count.

Leave it `false` for a service that is directly reachable, where trusting the header would
let any caller choose its own rate-limit key.

### What was and was not verified

**Read the date.** Everything in this subsection was measured on 2026-08-08 against the
**TypeScript relay**, which no longer exists. The TLS machinery, the proxy behaviour and
the `X-Forwarded-For` findings are properties of Caddy and carry over unchanged; the
socket.io transport bullet describes a protocol that is gone, and the `TRUST_PROXY`
bullet names a test file that went with it. What has been measured against the Go stack is
listed after it.

Measured against a live stack (`CADRE_RELAY_DOMAIN=localhost`, Caddy's internal CA, the
production `relay.Dockerfile` image):

- `docker compose config` parses, and `caddy validate` adapts the Caddyfile in both the
  ACME and `tls internal` modes.
- **The plaintext port is gone.** `docker compose ps` shows the relay as `8787/tcp` with
  no host binding, and `curl http://localhost:8787/health` from the host fails to
  connect while the relay answers on `127.0.0.1:8787` *inside* its own container.
- `GET /health` returns `200 {"status":"ok",...}` over HTTPS through Caddy, from the
  host and container-to-container.
- `POST /auth/register` and `POST /auth/login` return `200` over HTTPS - the credential
  path this issue is about.
- **socket.io works on both transports** *(superseded: that ingress no longer exists)*. An authenticated client connects with
  `transports: ["polling"]` and with `transports: ["websocket"]` (a real `101` Caddy
  passed through), and with the default pair it connects on polling and reports
  `engine.transport.name === "websocket"` afterwards, i.e. the upgrade completed through
  the proxy. In all three a `room` event round-trips a server-generated `{"ok":false}`
  ack, so this is data flowing over the open socket rather than a handshake that merely
  started.
- **`TRUST_PROXY` does what it claims**, measured both ways against the same request:
  with it on the relay logs `remoteAddress` `192.168.16.1` (the client), with it off it
  logs `192.168.16.5` (Caddy's container address). The unit test that pinned the same
  behaviour went with the relay; `services/api/internal/ratelimit` has its own.
- **A client-supplied `X-Forwarded-For` does not survive Caddy.** A request carrying
  `X-Forwarded-For: 1.2.3.4` through the proxy is still logged as `192.168.16.1`, so the
  header the relay trusts is the one Caddy wrote.

One thing found while measuring, worth knowing before it costs you an afternoon: **if the
Docker host sets `HTTP_PROXY`/`HTTPS_PROXY`, Caddy will dial the relay through it.** Go's
transport reads those from the environment, and Docker Desktop injects them into every
container when a system proxy is configured, so `relay:8787` - a name that only exists on
the compose network - gets sent to an external proxy and the site answers `502` (or a
redirect, if the proxy has opinions). `NO_PROXY` covering `localhost,127.0.0.1` does not
help, because the upstream is neither. Add `relay` to `NO_PROXY` on the caddy service, or
clear the proxy variables there.

**Measured on 2026-08-16, against the Go images** (`cadre-api.Dockerfile`,
`cadre-relay.Dockerfile`, `web.Dockerfile`), and against both binaries run directly on the
host over a fresh database built from the goose baseline:

- **All three images build and boot.** `caddy validate` adapts both Caddyfiles;
  `docker compose config` parses the base and dev overlays together.
- **The whole enrolment path works end to end on an empty database:** register, login,
  create a workspace, mint an auth key, enrol a machine, sign a challenge for a machine
  token, then `/relay/v1` -- handshake, `machine.join`, `uplink.hello`, and the viewer
  receiving `registry.machine.online` over the room it joined.
- **`docker stop` is a graceful shutdown.** Both containers exit `0` in under a second on
  SIGTERM, because the binary is PID 1. The image this replaces ended in
  `CMD ["sh", "-c", ...]`, so `sh` was PID 1, the shell forwarded nothing, and node was
  SIGKILLed when the timeout expired -- a successful `docker stop` proved the shell had
  exited and nothing about the server having finished a write.
- **Defects in this wiring were found by measuring rather than reasoning**, and each is
  recorded where it was fixed. All are the same root cause, which is worth stating once:
  **Docker Desktop injects `HTTP_PROXY` into every container**, and three different things
  have now been caught honouring it. busybox `wget` ignores its `NO_PROXY`, so every
  healthcheck came back `502` against a healthy service until they passed `--proxy=off`;
  Caddy's Go transport dialled its own compose-network upstreams through the host's proxy
  until it was given `NO_PROXY`; and `cadre-relay`'s JWKS fetch did the same, restart-looping
  on `the key set endpoint answered 502` until it got the same two lines. A fresh named
  volume being root-owned also broke the `jwks-init` one-shot, which no longer exists.

**Not verified, and not claimable from here:**

- **`docker compose up` for the whole stack.** The images build and each service was
  booted and driven individually; the composed stack has not been brought up on this
  machine, because its Docker daemon cannot reach the registry the postgres/redis and
  object-store images came from.
- **ACME issuance end to end.** There is no public domain and no reachable `:80`/`:443`
  on this machine, so no certificate has been obtained from a real CA by this
  configuration. The internal-CA path exercises the same Caddy TLS machinery and the
  same proxying, but the challenge itself is untested.
- **HTTP/3.** `443/udp` is published and Caddy serves h3 by default; nothing has
  connected over it.
- **TURN over TLS** from a real UDP-blocked network - see
  [TURN over TLS on 443](#turn-over-tls-on-443) for what is verified.

## Behind an nginx the host already runs

On a host where nginx already serves other sites on :80 and :443, caddy cannot bind those
ports. `docker-compose.host-edge.yml` keeps caddy as the TLS terminator anyway, with its own
certificate and the Caddyfile unchanged. The host nginx becomes a TCP multiplexer on :443 and
never decrypts the relay's traffic:

```
:443/tcp -> host nginx stream (ssl_preread: routes on the TLS server name)
              SNI = CADRE_RELAY_DOMAIN -> caddy:443 on the hostedge network, PROXY protocol
              anything else           -> the host's own https vhosts, 127.0.0.1:10443
:80/tcp  -> host nginx http: CADRE_RELAY_DOMAIN -> caddy:80 (ACME HTTP-01, redirect)
:443/udp -> caddy directly (HTTP/3)
```

This replaces `nginx/relay.example.com.conf`, the vhost that terminated TLS in nginx and
proxied plain HTTP to caddy. That shape needed a second certificate for the same name, and it
put CORS into nginx. CORS now lives in the Caddyfile, so every shape gets it, and the vhost no
longer adds any of its own: two proxies both adding `Access-Control-Allow-Origin` gave every real
response the header twice, which browsers refuse. The allow-list covers the desktop app's and the
phone app's webview origins.

Steps:

1. `nginx -V 2>&1 | tr ' ' '\n' | grep -E 'stream|realip'` should list `--with-stream`,
   `--with-stream_ssl_preread_module` and `--with-http_realip_module`.
2. Back up `/etc/nginx` first (`tar czf /root/nginx-before-cadre.tgz /etc/nginx`). The next
   step changes every https site on the host at once.
3. Move each of the host's own :443 vhosts to `listen 127.0.0.1:10443 ssl proxy_protocol;`,
   as `nginx/host-edge.http.conf` describes, keeping `default_server` on the one vhost that
   had it. Delete any vhost for the relay's own name.
4. Install `nginx/host-edge.stream.conf` inside `stream { }`, and `nginx/host-edge.http.conf`
   inside `http { }`, with `relay.example.com` replaced by `CADRE_RELAY_DOMAIN` in both.
5. `docker compose -f docker-compose.yml -f docker-compose.host-edge.yml up -d`. Use the same
   `-f` pair (`CADRE_COMPOSE_FILES`) for `backup.sh` and `restore.sh`.
6. `nginx -t && systemctl reload nginx`, then `docker compose restart caddy` so it retries
   ACME right away rather than after its backoff.

`hostedge` is `198.18.254.0/29` unless `CADRE_HOST_EDGE_SUBNET`, `CADRE_HOST_EDGE_GATEWAY`,
`CADRE_HOST_EDGE_IP_RANGE` and `CADRE_HOST_EDGE_CADDY_IP` say otherwise. If you change them,
change the addresses in both nginx files too.

Two things to know:

- **The PROXY header is believed from the host.** caddy accepts one only from the hostedge
  gateway, and that gateway is the host. So any process on the host can connect to caddy
  and claim any client address. On a host you run yourself, that is fine. If other people run
  processes there, use `docker-compose.turn-tls.yml`, whose edge is a container with an
  address of its own.
- **It does not combine with `docker-compose.turn-tls.yml`.** Both install caddy's :443
  PROXY protocol wrapper, and caddy refuses two `servers :443` blocks. TURN over TLS on
  such a host is not covered yet. Adding the TURN name to the host nginx's `map` is not
  enough on its own, because the stream server sends a PROXY header to every upstream and
  coturn does not read one.

## TURN over TLS on 443

Clients on networks that block UDP - corporate networks, some hotel and conference Wi-Fi -
cannot use plain TURN, and what those networks pass is TCP to :443. `docker-compose.turn-tls.yml`
serves TURN over TLS there, **beside the relay on the same address**, which a single-host
deployment cannot otherwise do: caddy holds :443.

```
:443/tcp -> edge (nginx stream: reads the TLS server name, decrypts nothing)
              SNI = CADRE_TURN_DOMAIN -> coturn's TLS listener (5349, on the host)
              anything else           -> caddy:443, with a PROXY protocol header
:443/udp -> caddy (HTTP/3)          :80 -> caddy (ACME, redirects)
```

To turn it on:

1. A second DNS name for this host, e.g. `turn.example.com`, with the same address as
   `CADRE_RELAY_DOMAIN`.
2. In `.env`: `CADRE_TURN_DOMAIN=turn.example.com` and
   `TURN_TLS_URL=turns:turn.example.com:443?transport=tcp` (the relay then hands it to
   clients beside `TURN_URL`).
3. In the host firewall, allow TCP to port 5349 **from the edge network** (`CADRE_EDGE_SUBNET`,
   default `198.18.253.0/28`) **to the Docker host gateway** (`docker0`, usually
   `172.17.0.1`): the edge reaches coturn through `host.docker.internal`, since coturn runs on
   the host's network. With ufw that is
   `ufw allow from 198.18.253.0/28 to any port 5349 proto tcp`. Opening 5349/tcp publicly is
   fine too - it is the registered TURNS port. coturn starts no DTLS listener unless asked
   (`--dtls`), so nothing is opened on 5349/udp, and it accepts TLS 1.2 and up only.
4. `docker compose -f docker-compose.yml -f docker-compose.turn-tls.yml up -d`, and use the
   same `-f` pair (`CADRE_COMPOSE_FILES`) for `backup.sh` and `restore.sh`.

The two reasons this used to stay off, and how the override answers them:

- **Who gets :443.** The edge splits it by SNI, so both have it. Browsers' libwebrtc sends
  SNI for a `turns:` URL, from its host. caddy still sees each client's real address - the
  edge prefixes a PROXY protocol header, and `caddy/turn-tls/global.caddy` believes one only
  from the edge's own fixed address (`CADRE_EDGE_IP`), not from the rest of its network, which
  includes the host's bridge gateway - so `TRUST_PROXY=1` and the rate limiters are
  unaffected. ACME's TLS-ALPN-01 challenge (ALPN `acme-tls/1`) is sent to caddy whatever its
  server name, so caddy can validate the TURN name on :443 as well as on :80. coturn does not speak PROXY protocol and sees the edge as its TLS clients'
  address; its per-user quotas key on the credential and still hold.
- **Renewal.** caddy obtains and renews the TURN name's certificate (a site block that
  exists only for that, `caddy/turn-tls/site.caddy`). `coturn/turn-tls-entrypoint.sh` copies
  it out of caddy's store, starts coturn with it, drops coturn to `nobody`, and every hour
  compares the store with what it installed: on a change it installs the new pair and sends
  SIGUSR2, which makes coturn re-read it without dropping allocations. If coturn dies, the
  entrypoint exits within seconds so the container restarts, as it would without the override;
  the container keeps only the four capabilities that sequence needs, and its healthcheck
  probes the TLS listener as well as STUN.

The cost is one more local hop for every HTTPS connection, through nginx, which terminates
nothing.

What is verified, and what is not:

- [x] `deploy/turn-tls.test.sh` (run locally via `pnpm test:deploy`, no Docker): coturn
      starts with caddy's certificate, a renewed certificate is installed and signalled with SIGUSR2
      without a restart, a missing one fails with the name it waited for, and a stop reaches
      coturn.
- [x] The retired `deploy-drill.yml` checked both routes through the edge's :443. SNI
      `drill.localhost` reached caddy through the PROXY protocol wrapper and got an
      answer. SNI `turn.drill.localhost` completed a TLS handshake with coturn that
      verified against caddy's root for that name. Green in run
      [36069302844](https://github.com/DASHUIBOJI/gear-cadre/actions/runs/36069302844),
      2026-09-24.
- [ ] A TURN allocation over TLS from a network that really blocks UDP. Nothing here has
      one; the drill proves the path, not a corporate firewall.
- [ ] The desktop daemon's own WebRTC stack (`webrtc-rs`) using a `turns:` URL. Browsers do;
      whether `webrtc-rs` 0.17 can is unverified.

## Configuration

`.env.example` documents every variable the two services read — purpose, default, and
which mode makes it required — and `docker-compose.yml` passes all of them through.
Compose expands an unset `${VAR}` to an empty string, and both services treat empty as
unset, so leaving an optional line out of `.env` is safe.

**Misconfiguration stops the service.** `services/api/internal/config` (for `cadre-api`)
and `services/api/internal/relay/config.go` (for `cadre-relay`) validate the environment
before anything listens, collect *every* problem, and exit with all of them at once — one
restart per typo is not a debugging loop anyone should have to run.

```
cadre-api configuration is invalid (2 problems):
  - CADRE_API_SIGNING_KEY is required: it holds the Ed25519 private key cadre-api signs
    every token with, and there is deliberately no ephemeral fallback
  - SMTP_URL is required when EMAIL_TRANSPORT="smtp" (smtp://user:password@host:587)
```

Always required by `cadre-api`: `CADRE_API_SIGNING_KEY`, `DATABASE_URL`,
`CADRE_API_DB_SCHEMA`, `CADRE_API_ISSUER`. Always required by `cadre-relay`:
`DATABASE_URL`, `CADRE_API_ISSUER`, `CADRE_API_JWKS_FILE`. Compose additionally needs
`CADRE_RELAY_DOMAIN`, which is caddy's rather than either service's, so a missing one is a
caddy startup error and not one of the messages above.

Several names are shared on purpose — `CADRE_API_ISSUER`, the two audiences,
`CADRE_API_DB_SCHEMA`, `TRUST_PROXY`, the S3 trio. "Which issuer does this deployment use"
has one answer, and two variables holding it is two values to disagree.

`WEB_BASE_URL` has no default on purpose. It used to fall back to
`http://localhost:8787`, so a deployed relay mailed every user a verification link to
*their own* machine and handed the device flow — now the only human sign-in path — the
same dead URL. Both looked like a healthy relay.

The rest are required only in the mode that uses them:

| Variable | Required when |
| --- | --- |
| `ALTCHA_HMAC_KEY`, an `https://` `WEB_BASE_URL` | `CADRE_API_DEPLOYMENT=public` — see "A public deployment" below |
| `CADRE_API_REQUIRE_EMAIL_VERIFICATION=true` | `CADRE_API_DEPLOYMENT=public` with `EMAIL_TRANSPORT=smtp` (with no mail configured, verification is off instead) |
| `EMAIL_TRANSPORT` | `CADRE_API_REQUIRE_EMAIL_VERIFICATION=true` — you have to say where verification mail goes |
| `SMTP_URL`, `EMAIL_FROM` | `EMAIL_TRANSPORT=smtp` (the default `cadre-relay@localhost` is undeliverable) |
| `TURN_SECRET` | `TURN_URL` is set — and vice versa; half a pair issues no TURN credentials at all |
| `TURN_URL` | `TURN_TLS_URL` is set |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` | any one of the three is set — a partial set used to disable archiving silently |
| `CADRE_S3=true`, `COMPOSE_PROFILES=s3`, `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN` | any `S3_*` is set — compose refuses to start otherwise ([Archive storage](#archive-storage)) |

Values are checked as well as presence: URLs must carry the scheme they need
(`postgresql://`, `redis://`, `smtp://`, `turn:`) *and* name a host, `WEB_BASE_URL` must
be absolute `http(s)` with no query or fragment (a trailing slash is dropped), booleans
must be `true`/`false`, `CADRE_BOOTSTRAP_ADMIN_PUBKEY` and `CADRE_API_SIGNING_KEY` must
each be 32 base64 bytes (as must every entry of `CADRE_API_RETIRING_SIGNING_KEYS`), and every duration must be a positive integer — the TypeScript
relay's `ACCESS_TOKEN_TTL=1h` used to reach the token signer as `NaN`, and the Go loader
refuses it by name. A value that is set is checked even when the feature it belongs to is
off, and secrets are used exactly as given: nothing is trimmed, because the `TURN_SECRET`
the relay signs with has to be byte-identical to the one compose hands coturn.

### A public deployment

Registration is open: anyone who can reach `POST /auth/register` can create an account.
That is fine on a team's own relay and not on one strangers can reach, so
`CADRE_API_DEPLOYMENT` says which this is. `.env.example` ships **`public`**, and in that
mode `cadre-api` refuses to start unless open registration is guarded:

- **ALTCHA** (`ALTCHA_HMAC_KEY`): every registration carries a proof of work.
- An **`https://`** `WEB_BASE_URL` naming the real host: it is the origin of every link the
  deployment sends (verification, reclaim, the device flow's approval page).
  `example.com`-style placeholders and `localhost` are refused in public mode.

**Email verification depends on whether a mail server is configured** (owner decision,
2026-09-26):

| Mail settings | Result in public mode |
| --- | --- |
| `EMAIL_TRANSPORT=smtp`, `SMTP_URL`, `EMAIL_FROM`, `CADRE_API_REQUIRE_EMAIL_VERIFICATION=true` | verification **on**: a new account cannot log in until it follows the mailed link |
| none of `EMAIL_TRANSPORT`, `SMTP_URL`, `EMAIL_FROM` set, and `CADRE_API_REQUIRE_EMAIL_VERIFICATION` unset or `false` | verification **off**: boots, logs `WARN public mode without email verification: no SMTP configured` on every start, and `register="served, no email verification"` on the startup line |
| `EMAIL_TRANSPORT=smtp` missing `SMTP_URL` or `EMAIL_FROM`; `SMTP_URL`/`EMAIL_FROM` without `EMAIL_TRANSPORT=smtp`; `EMAIL_TRANSPORT=smtp` with verification unset or `false`; verification `true` with no transport | **refused** — a half-configured mail server is a typo, not a request to drop the guard |
| `EMAIL_TRANSPORT=console` | **refused**: it prints live links to the service log, where nobody signing up can read them and anybody reading the log can |

With verification off, anyone can register any address without proving they own it, and the
things that need mail are off with it: address reclaim (`/auth/reclaim` answers as usual and
sends nothing; the web pages stop offering it) and the expiry sweep for unconfirmed sign-ups
(there are none). `GET /auth/config` answers `{"emailVerificationRequired": false}`, which
is what the web pages read; the desktop app and the web register page follow the register
response and sign straight in. Turning verification on later is the first row: add the mail
settings and restart. Accounts created while it was off stay usable (they were recorded as
confirmed at creation).

So a fresh copy of `.env.example`, which ships the first row, will not boot until you have
generated the key and named a mail server; the refusal lists what is missing. To run public
with no mail server, comment out its `CADRE_API_REQUIRE_EMAIL_VERIFICATION` and
`EMAIL_TRANSPORT` lines instead. The switch changes no behaviour on its own. Unset, it is
`private`, and `docker-compose.yml` does not default it, so an existing `.env` keeps the
behaviour it had. The startup line prints the mode (`deployment=public`).

For a private deployment with no mail server, set `CADRE_API_DEPLOYMENT=private` *and* put
the two mail lines back to `CADRE_API_REQUIRE_EMAIL_VERIFICATION=false` and
`EMAIL_TRANSPORT=console`: the template turns verification on for the public case.

Independent of the switch and always on: the request limiter
(`rate-limit-store=redis` when Redis is configured, so the limit holds across replicas)
and the relay's per-address socket cap (`sockets=`). See `.env.example` for both.

### Relay-held keys (`CADRE_RELAY_GRANT_KEY`)

Off by default. With an ed25519 key set (`CADRE_RELAY_GRANT_KEY`, or a file named by
`CADRE_RELAY_GRANT_KEY_FILE`), `cadre-relay` becomes one more holder of every machine and session
key in a **trusted** workspace (#980): daemons seal their keys to it, and `GET /machines/{id}/keys`
re-seals them to any reader the relay's authorization admits. A reader then never sits connected
with nothing to decrypt because a daemon missed one of their devices.

Session **archives** in those workspaces are covered too: the daemon also wraps each archive key to
the relay, and `GET /archives/{id}/contents` re-seals it to any reader the archive routes admit
(the producing machine's permissions, then the workspace role), so an archive stays readable to its
members — and to an owner who has lost their recovery key — without a per-device grant. Archives in
an untrusted workspace, and every archive on a relay without this key, are untouched.

What it costs: the relay can read the session traffic **and the archived transcripts** of trusted
workspaces. That is what `trustMode: "trusted"` already trusts it with, but it is no longer only a
policy, so update the privacy notice you publish before you turn it on — including what it says
about archives. Every node must share one key. Changing it makes every daemon rotate its keys
(live keys, and each active archive moves to a new epoch), and removing it does the same. After a
change the relay can no longer serve archive epochs sealed to the old key; readers keep whatever
other key material they had for them.

The hosted relay at `cadre.tc-imba.com` does **not** set this key (owner decision, 2026-10-26): it
stays off there until the hosted privacy notice is updated and signed off. Self-hosters can opt in.

Generate the server key with `openssl rand -base64 32`. A malformed value, or both variables set,
stops the service, and the message never quotes the key. The design is
[`2026-10-26-relay-held-keys-design.md`](../docs/superpowers/specs/2026-10-26-relay-held-keys-design.md).

Rust CLI readers opt in through `trusted_relays.json` in `~/.cadre` or `CADRE_CONFIG_DIR`.
Key each entry by the relay URL used by the CLI, omitting the final slash. Obtain the workspace
ID and the Base64 Ed25519 **public** key independently from the relay administrator. Use that
public key in the following file shape.

```json
{
  "https://relay.example": {
    "workspaceId": "workspace-id",
    "publicKey": "BASE64_ED25519_PUBLIC_KEY"
  }
}
```

The CLI requires both the workspace and the public key to match. Each relay URL supports one
workspace pin. When the relay key rotates, verify the replacement public key independently and
update the entry. Remove the entry to disable relay-held grants for that URL.

### Device-key proof (`CADRE_API_REQUIRE_KEY_PROOF`)

When a client binds a device key to an account (`POST /auth/devices`, `/auth/device/start`), it
can send a signed challenge proving it holds that key (#871). `cadre-api` always checks a proof
that is sent. `CADRE_API_REQUIRE_KEY_PROOF=true` also refuses a binding that carries none, and
the default is `false`, because desktop and CLI builds released before the proof existed
(0.2.17 and older) send none.

Turn it on **together with** a `minClientVersion` of 0.2.18 or later, the first release that sends
the proof. The floor stops older desktop builds at sign-in with an "update" message. Without it
they would get a failed sign-in instead. The CLI does not read the floor, so an older `cadre`
fails at `cadre login <relay-url>` with `key proof required`, and the fix is to update it. See
[Relay compatibility](../docs/releasing.md#relay-compatibility-minclientversion) in
`docs/releasing.md` for the order.

**What the proof signs (#995 §2).** From 0.3.0 a client signs
`cadre-key-binding:v1:<route>:<publicKey>:<nonce>` rather than the bare nonce, so a binding proof
can never be replayed as a sign-in signature, or the reverse. The relay still accepts the
bare-nonce form older clients send, and logs `legacy key proof accepted route=…` each time it does.
It stops accepting that form once `minClientVersion` reaches `KeyBindingProofSince` (0.3.0), so the
floor raise in `docs/releasing.md` ends the window and needs no setting of its own. A 0.3.0 client
talking to a relay older than this retries once with the bare form when the relay answers
`key proof invalid`.

### Machine enrolment proof (`CADRE_API_REQUIRE_ENROLL_PROOF`)

`POST /enroll/machine` accepts an optional `proof` that the caller holds the machine key being
enrolled, signed over the `enroll-machine` transcript above. `cadre-api` always checks a proof
that is sent, before it spends the auth key. `CADRE_API_REQUIRE_ENROLL_PROOF=true` also refuses an
enrolment that carries none. The default is `false`, because CLI and desktop builds before 0.3.0
send no proof. This is a separate switch from `CADRE_API_REQUIRE_KEY_PROOF` on purpose: that one is
safe for every client at 0.2.18 or later, and those clients do not send an enrolment proof. Turn it
on only once `minClientVersion` is 0.3.0 or later.

### Secrets are checked, not trusted

Every secret `.env.example` ships a value for is **refused at boot** by the binary that reads
it, so a stack brought up from an unedited copy stops with a list of what to replace instead
of running on `change-me` (#748). The rule is in `services/api/internal/secrets`, and a
variable both binaries read is checked identically by both:

| Secret | Read by | Minimum |
| --- | --- | --- |
| the password inside `DATABASE_URL` (compose builds it from `POSTGRES_PASSWORD`) | both | 16 characters |
| the password inside `CADRE_RELAY_EPOCH_URL`, when it differs from `DATABASE_URL` | `cadre-relay` | 16 characters |
| the password inside `CADRE_RELAY_REDIS_URL` | both | 16 characters |
| `S3_SECRET_ACCESS_KEY` | both | 16 characters |
| `TURN_SECRET` | `cadre-relay` | 32 characters |
| `ALTCHA_HMAC_KEY` | `cadre-api` | 32 characters |
| the password inside `SMTP_URL` | `cadre-api` | placeholders only: the provider chooses its length |
| `CADRE_API_SIGNING_KEY` | `cadre-api` | exactly 32 base64 bytes, as before |

Refused on top of the length: every placeholder the example file has shipped, anything
containing a marker such as `change-me`, `changeme`, `replace-me`, `placeholder`, `example`
or `openssl`, and values with fewer than six distinct characters. Generate each one with the
command beside it in `.env.example` (`openssl rand -hex 32` for all but the signing key). A
refusal names the variable and its length, and never prints the value or any part of it:

```
cadre-relay configuration is invalid (1 problems):
  - TURN_SECRET is a placeholder (it contains a word that marks a stand-in value); generate
    a real one (see deploy/.env.example for the command) (value not shown)
```

**A loopback database or Redis URL is exempt.** A password on `127.0.0.1`, `::1`,
`localhost` or a unix socket never crosses a network, and that is the shape of the CI jobs and
test harnesses that boot these binaries directly (`postgresql://cadre:cadre@127.0.0.1/...`).
For Postgres the exemption needs *every* host the DSN can reach to be local: the string is
read by pgx's own parser, so a keyword/value DSN, a `?host=` override or a failover host list
cannot slip a remote server past it. Compose's `postgres:5432` and `redis:6379`, and any
managed database's hostname, are checked. Unset optional secrets are still unset rather than
weak: the check applies to a value that is present, and whether one is required stays each
variable's own rule.

**Upgrading an existing `.env`.** Add `REDIS_PASSWORD` (`openssl rand -hex 32`): compose
now refuses to start without it, and Redis holds nothing that outlives a restart, so setting
it is only `docker compose up -d`. Postgres and the object store no longer publish host ports
in the base file; add `-f docker-compose.dev.yml` or your own override if something on the host
used `127.0.0.1:15433` (or the object store's port, now Garage's `:3900`).

**Upgrading a stack that already runs on a placeholder.** Editing `POSTGRES_PASSWORD` in
`.env` is not enough on an existing volume: the postgres image applies that variable only when
it initialises an empty data directory, so the role keeps its old password and both services
then fail to authenticate. Change the role first, then `.env`, then recreate:

```sh
new="$(openssl rand -hex 32)"
docker compose exec -T postgres psql -U cadre -d cadre -c "ALTER ROLE cadre PASSWORD '$new'"
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$new/" .env
docker compose up -d
```

`S3_SECRET_ACCESS_KEY` **does** have a trap with the bundled Garage: it is a key imported into
Garage once, and garage-init refuses to start the stack when `.env`'s secret no longer matches
the stored one (Garage cannot re-import an id). Rotate the **pair**: set a new
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` in `.env` and `docker compose up -d` - garage-init
imports the new key and grants it both buckets - then delete the old key with Garage's own CLI,
`docker compose exec garage /garage key delete --yes <old key id>`. `TURN_SECRET` needs nothing, because
coturn and the relay both read it from `.env`, and credentials already issued simply stop
verifying.

### Archive storage

**Off by default, and off for the alpha** (#752). With the three `S3_*` unset, both Go
services run a supported "no object store" deployment. The relay answers 409
`archive storage not configured` to the two routes that mint upload and download URLs, and
`cadre-api` answers 409 to a request that *enables* archiving on a workspace. Nothing else
changes, and both `/ready` endpoints pass.

The object store is the bundled **Garage** (`garage`, `dxflrs/garage:v2.4.1`), and it sits
behind the `s3` profile so the default stack neither pulls nor starts it (#782, #997).
Garage's image is multi-arch.

**Turning it on** takes all of these in `.env`:

```
S3_ACCESS_KEY_ID=cadre-archive-key          # 8+ of A-Z a-z 0-9 . _ -
S3_SECRET_ACCESS_KEY=<openssl rand -hex 32> # 16+ printable ASCII, no spaces
S3_BUCKET=cadre-archives
GARAGE_RPC_SECRET=<openssl rand -hex 32>    # exactly 64 hex characters
GARAGE_ADMIN_TOKEN=<openssl rand -base64 32>
COMPOSE_PROFILES=s3
CADRE_S3=true
CADRE_RELAY_ARCHIVE_GC=true
```

Nothing else is set up by hand. `garage-init`, a one-shot that runs on every `up` after
`garage` is healthy, applies the single-node layout, imports the `S3_*` key pair into Garage,
creates `S3_BUCKET` and `S3_REGISTRY_BUCKET` and grants the key read, write and owner on both
(`deploy/garage/garage-init.sh`). It is idempotent: on the second and later runs it finds all
of that in place and changes nothing. `cadre-relay` and `cadre-registry` wait for it to exit 0.
Garage's config is `deploy/garage/garage.toml` and holds no secret; the two `GARAGE_*` come from
`.env`. Neither Garage port is published (the dev override publishes S3 on loopback); the admin
API, which the admin token fully controls, is reachable only on the compose network.

Two things garage-init refuses by name rather than let them fail later:

- **A changed `S3_SECRET_ACCESS_KEY`.** Garage cannot re-import a key id, so once the key exists
  its secret is compared with `.env`, and a mismatch stops the stack. Keep the secret, or delete
  the key in Garage first (admin API `DeleteKey`) and let garage-init import the new pair.
- **A key id or secret Garage would not accept.** Its import rules are checked up front.

Keep `S3_REGION` at `us-east-1` (or unset) with the bundled store: it is `garage.toml`'s
`s3_region`, and Garage rejects a request signed for any other region.

Additional relay archive storage knobs (#169):

- **`S3_PUBLIC_ENDPOINT`** — optional public S3 origin used when presigning upload/download URLs
  for clients when the relay talks to Garage/S3 over an internal Docker URL (`S3_ENDPOINT`).
- **`S3_SSE` / `S3_SSE_KMS_KEY_ID`** — optional server-side encryption at rest (`AES256` or
  `aws:kms` plus KMS key ID). Signed into presigned `PUT` URLs and returned in `putHeaders` so
  daemons must send matching `x-amz-server-side-encryption*` headers.
- **`CADRE_RELAY_ARCHIVE_RAW_URL_TTL_SECONDS`** — presigned `GET` TTL ceiling for plaintext
  (`raw`) archives (default `60` seconds, capped at `300` seconds). `GET /archives/{id}/contents`
  always sets `Cache-Control: no-store`, requests `response-cache-control=private, no-store` on
  raw object URLs, and records a per-mint `ArchiveAuditEvent` row (failing closed if audit
  recording fails on a raw archive).
- **Per-workspace storage modes, quotas, deletion & decommission** — `GET`/`PUT /workspaces/{id}/archive-settings`
  manages `archiveEnabled`, `archiveMode` (`raw` or `encrypted`), `archiveRetentionDays`, and
  `archiveQuotaBytes` (`0` = unlimited; uploads exceeding quota return `413 archive_quota_exceeded`).
  Switching `encrypted -> raw` is permanently refused (`409`). Archive owners can permanently delete
  an archive (including frozen archives when `archiveEnabled=false`) via `DELETE /archives/{sessionId}`
  (objects-first deletion plus an `archive.delete` audit row). Workspace managers or machine owners can
  retire a machine via `POST /machines/{id}/decommission`, which fences the machine, disconnects live
  uplinks, and seals any `active` archives from that machine as `partial`.

`COMPOSE_PROFILES` belongs in `.env`, not on the command line as `--profile s3`, because
`backup.sh`, `restore.sh` and every `docker compose` you type read the project from `.env`.
A profile given on the command line to `up` only is missing from the next `ps` or backup.
**Join profiles with a comma** (`COMPOSE_PROFILES=proxy,s3,registry`). A second
`COMPOSE_PROFILES=` line replaces the first. So does any `--profile` on the command line,
which *replaces* `COMPOSE_PROFILES`. With `CADRE_S3=true`, that replacement fails as the
missing-dependency error below; it does not silently drop the store.

**A half-enabled object store refuses to start.** A stack that looks healthy but fails
every archive upload is the failure this is built to prevent:

| `.env` | result |
| --- | --- |
| any `S3_*` set, `CADRE_S3` unset | **every** `docker compose` command fails: `... S3_BUCKET is set, so archive storage is on, but CADRE_S3 is not. ...` |
| `CADRE_S3=true`, a `GARAGE_*` secret missing | every command fails, naming the secret and how to generate it |
| `CADRE_S3=true`, `COMPOSE_PROFILES` without `s3` | `service "cadre-relay" depends on undefined service "garage-init"` |
| `CADRE_S3=false` with `S3_*` set | not caught by compose, since that is also what an external store looks like; `backup.sh` refuses it (below) |

Run `bash deploy/archive-guard.test.sh` from the repository root to check the Compose
configuration. It needs the Compose CLI and can run without a Docker daemon.
Before it was retired, `services-image.yml` started Garage from the pinned image, checked
that a second run of `garage-init.sh` was idempotent and booted the registry against it.

#### Archive retention (`archiveRetentionDays`)

Each workspace has an **`archiveRetentionDays`** setting, set by a workspace owner or admin with
`PUT /workspaces/{id}/archive-settings`. It is kept and enforced (#169 §D, decided 2026-10-26):

- **Units: whole days**, counted from the archive's **last write** (`updatedAt`), not from when it
  was created. A session still being written to is never expired. An archive last written exactly
  N days ago is deleted on the next sweep; one written more recently is kept.
- **`0` means keep forever.** It is the default, and a workspace that never set it loses nothing.
  Negative values are refused with 400; any positive value is accepted. A value above 106,751
  days (about 292 years) is stored but also keeps forever.
- **It takes effect only when `CADRE_RELAY_ARCHIVE_GC=true`.** The relay's sweep enforces it, on
  start and then every `ARCHIVE_GC_INTERVAL_MS` (default one hour). With the flag off, the value is
  still accepted and stored, but nothing deletes anything: the startup line says so, and `/health`
  reports `"archivegc": "disabled"` (see [Health](#health)).
- A workspace's setting only ever deletes **that workspace's** archives: the archive row, its
  chunk and projection objects in the bucket, and nothing belonging to another workspace.

### The browser UI

`/`, `/login`, `/register`, `/verify` and the `cadre login` device page at `/device` are
the `web` container: `web.Dockerfile` builds `@cadre/web` with vite and serves the result
from a `caddy:2-alpine` with a `try_files` fallthrough, because the bundle is a
client-side router and none of those paths is a file.

**It is its own container because nothing else can serve it.** The Node relay served these
pages from its own process through `@fastify/static`; neither Go binary serves static
files, deliberately, and the alternative to a container is teaching one of them to -- which
is a route surface and a path-traversal question added to a service whose job is neither.

**Do not drop it from the stack.** `packages/web/src/api.ts` is the only caller of
`POST /auth/device/approve` anywhere in the repository, so without it `cadre login` can
start a device flow that nobody can approve. It is also the only sign-in and
email-verification UI. An API-only deployment is still legitimate -- omit the service and
those five paths 404, everything else works -- but it is a deployment where humans cannot
sign in from a browser.

## Health

`GET /health` is unauthenticated — a container healthcheck has no token to present — and
answers with status only. **Both services serve it, with different bodies**, which is why
caddy routes it to neither:

```json
// cadre-api
{"status":"ok","checks":{"postgres":"up","orgbus":"up"}}

// cadre-relay
{"status":"ok","checks":{"postgres":"up","redis":"up","outbox":"ok","visibility":"ok",
                         "orgbus":"up","archivegc":"enabled","archivestorage":"up","shares":"ok"}}
```

`status` is `ok` when every configured dependency answered and `degraded` when one did
not. A check is `up`, `down`, or `disabled` — the last meaning this deployment does not
run that dependency at all (`redis` with no `REDIS_URL`, `archivestorage` with no `S3_*`), which is not the same as down.
When object storage is configured, `archivestorage` probes bucket reachability (`HeadBucket`).
The relay also emits an optional `archiveWarnings` array when a workspace has `archiveEnabled=true`
without configured storage, or `archiveRetentionDays > 0` while `archivegc` is disabled.
Nothing else is in the body: no versions, no hostnames, no error text. A driver error
quotes the connection string it failed to dial, so including it would publish
`DATABASE_URL`'s password to anyone who can reach the port.

Two checks are worth knowing before they alarm someone. `archivegc: "disabled"` makes the
relay `degraded` **on purpose**: with the sweep off, `Workspace.archiveRetentionDays` is
not enforced anywhere and unconfirmed chunk slots accumulate forever, and nothing else in
the deployment would say so. `orgbus: "disabled"` is the same shape on either service -- the
routes serve and the mutations commit, but a removed workspace member keeps their role on
a daemon until it reconnects.

**The HTTP status is liveness, not readiness.** It stays `200` while the process can
reply at all, even with Postgres down. pgx and go-redis reconnect on their own, so a
database failover is a blip the services ride out; a supervisor that killed one instead
would drop every live uplink, attached viewer and signalling exchange for a fault a
restart cannot fix. Alert on `status: "degraded"` in the body, and let the status code
answer only "does this process need replacing?". Each probe is bounded at one second, so
a hung dependency cannot stall the reply past the healthcheck's own timeout.

**`GET /ready` is the readiness twin, and the one to page on.** Same body, but the status is
`503` while Postgres or Redis is down (a stale sweep or a disabled archive GC degrades
`/health` without making the process unready). Caddy routes it publicly as
**`/ready/api`** and **`/ready/relay`**, one per service, so an external uptime monitor can
check both; each service also serves it on its internal metrics listener. Point uptime checks
and load balancers here, never at `/health`. The monitoring setup and paging recommendation
are in [`monitoring/README.md`](monitoring/README.md) and
[`docs/runbooks/incident.md`](../docs/runbooks/incident.md).

Both routes are exempt from the 100/minute rate limit — a `429` would tell a supervisor that
a healthy process was dead — so the probes behind them are cached and share a single
in-flight round trip. An anonymous flood therefore costs one `SELECT 1` and one `PING` per
cache window, not one per request.

Compose gives **every** service a healthcheck (caddy and coturn since #748) and makes each
dependency wait on `condition: service_healthy`, so nothing races Postgres on boot and
nothing depends on `restart: unless-stopped` to converge. Six details in those checks are
load-bearing:

- `pg_isready` is pointed at `-h 127.0.0.1` because the Postgres image's first-boot
  initdb server listens on the unix socket only, and would otherwise report ready while
  TCP is still refused.
- The Redis check greps for `PONG` because `redis-cli ping` exits `0` even when the server
  answers with an error such as `NOAUTH`.
- The two Go checks pass `wget --proxy=off`. Docker Desktop injects `HTTP_PROXY` into
  every container when the host has a system proxy, busybox `wget` honours it and ignores
  its own `NO_PROXY`, and the check then goes out to the host's proxy and comes back
  `502` against a perfectly healthy service. Measured here, not guessed.
- caddy's check asks its **admin API** (`127.0.0.1:2019/config/`), not the site. A check
  through the site would go red whenever an upstream is down or a certificate is not yet
  issued - and restarting caddy for either stops the `:80` ACME responder, the one thing
  that could fix the certificate. So it answers "is the process alive", and upstream health
  stays the upstreams' own checks.
- coturn's check is a STUN binding request to itself (`turnutils_stunclient`, shipped in
  the image). STUN needs no credential, so it proves the listener answers without minting
  one. It runs on the host's loopback, since the service shares the host's network.
- Neither Go check asserts the *body*. `/health` answers `200` with `degraded` in several
  supported configurations, so a check demanding `"status":"ok"` would report a correctly
  configured deployment as permanently unhealthy and teach an operator to ignore the
  column.

## Logs

Both services log to **stderr** and keep no log files of their own. The container runtime
already captures the stream, so a second copy on the container filesystem would only be a
disk-fill risk:

```
docker compose logs -f cadre-api cadre-relay
```

**Rotation.** The base stack and monitoring overlay use Docker's `json-file` driver,
rotated at `CADRE_LOG_MAX_SIZE`
(default `10m`) and keeping `CADRE_LOG_MAX_FILE` (default `5`) files, so each container is
capped at 50 MiB of logs and eight of them at 400 MiB. Without it the driver's default is
unbounded, and a full disk takes Postgres down with it. `docker compose logs` reads the
rotated files; anything older is gone, so ship logs off-host (a `fluentd`/`loki` driver,
or a collector reading `/var/lib/docker/containers`) if you need more than a few days. coturn
logs to stdout like everything else - its old `command:` had replaced the image's
`--log-file=stdout`, so it had been writing an unrotated file inside its container.

### Resource limits

Every service has a CPU and memory limit, and the ones that fork or hold many sockets a
process and file-descriptor limit, so one runaway - a leak, a socket flood, a pathological
query - is OOM-killed and restarted on its own instead of taking the host with it. Each is
overridable from `.env`:

| Service | Memory | CPUs | Also | Sized for |
| --- | --- | --- | --- | --- |
| `cadre-relay` | `CADRE_RELAY_MEMORY=1g` | `CADRE_RELAY_CPUS=1` | 65536 fds, 512 pids | `CADRE_RELAY_MAX_SOCKETS` (20000) open sockets; raise both together |
| `cadre-api` | `CADRE_API_MEMORY=512m` | `CADRE_API_CPUS=1` | 512 pids | argon2: ~19 MiB x 8 concurrent hashes is ~150 MiB of it |
| `postgres` | `CADRE_POSTGRES_MEMORY=1g` | `CADRE_POSTGRES_CPUS=1` | `shm_size: 256m` | the default 64 MiB `/dev/shm` fails parallel queries first |
| `redis` | `CADRE_REDIS_MEMORY=256m` | `CADRE_REDIS_CPUS=1` | `CADRE_REDIS_MAXMEMORY=192mb` | maxmemory below the limit, so Redis refuses writes instead of being killed |
| `caddy` | `CADRE_CADDY_MEMORY=256m` | `CADRE_CADDY_CPUS=1` | 65536 fds | two descriptors per proxied WebSocket |
| `coturn` | `CADRE_COTURN_MEMORY=512m` | `CADRE_COTURN_CPUS=1` | 65536 fds | the relay port range; see `total-quota` |
| `garage` | `CADRE_GARAGE_MEMORY=512m` | `CADRE_GARAGE_CPUS=1` | | the `s3` profile only |
| `web` | `CADRE_WEB_MEMORY=64m` | `CADRE_WEB_CPUS=0.5` | | static files |
| `prometheus` | `CADRE_PROMETHEUS_MEMORY=512m` | `CADRE_PROMETHEUS_CPUS=1` | 256 pids | monitoring overlay |
| `alertmanager` | `CADRE_ALERTMANAGER_MEMORY=128m` | `CADRE_ALERTMANAGER_CPUS=0.5` | 128 pids | monitoring overlay |
| `grafana` | `CADRE_GRAFANA_MEMORY=512m` | `CADRE_GRAFANA_CPUS=1` | 256 pids | monitoring overlay |

The memory defaults add up to about 4 GiB, and a 2-4 GiB host is fine because limits are
ceilings rather than reservations and the services idle far below them. **No CPU default is
above 1**: Docker refuses to start a container whose CPU limit exceeds the host's CPU count,
so a default of 2 would make the stack unstartable on a 1-vCPU VM. On a bigger host, raise
`CADRE_API_CPUS` (argon2 is CPU-bound) and `CADRE_RELAY_CPUS` first. `docker stats`
shows what each actually uses; tighten from there. A limit that is hit shows up as
`OOMKilled: true` in `docker inspect` and a restart in `docker compose ps`.

The first line each writes is the whole of its resolved configuration -- every switch,
every default it took, and every degraded mode it is in, with no secret on it. It is the
most useful line in the file and is worth reading on every deploy (it is the `msg` of a JSON
record, shown here unwrapped):

```
cadre-api listening on :8788 (iss="cadre-api" aud="cadre-relay"/"cadre-relay-uplink"
  kid="XXg1..." retiring-kids=[] ttl=5m0s refresh-ttl=720h0m0s schema="api" migration=4 register=served
  bootstrap-admin=seeded (user cmsv...) rate-limit=100/1m0s auth-rate-limit=10/1m0s
  trust-proxy=1-hop org-bus=redis prefix="cadre" archive=configured)
```

**Every line is JSON** (#749), one object per line, with `time`, `level`, `msg` and `service`
on each. `CADRE_LOG_LEVEL` sets the threshold (default `info`). Every request produces one
access line, and every line logged while serving that request carries its `request_id`:

```json
{"time":"2026-09-25T14:02:11.4Z","level":"WARN","msg":"request","service":"cadre-api",
 "request_id":"3f2a9c...","method":"POST","route":"/auth/login","status":401,
 "duration_ms":212.4,"bytes":44,"user_agent":"cadre-desktop/0.1.0"}
```

**The request id is the thread from a user's screenshot to the server.** Both services echo
`X-Request-Id` on every response (honouring a well-formed inbound one, minting one otherwise)
and add `"requestId"` to every JSON error body; the desktop client shows it at the end of its
relay error messages and keeps the last one for the diagnostics bundle. So:

```sh
docker compose logs --since 24h cadre-api cadre-relay | grep '"request_id":"3f2a9c..."'
```

The relay adds a lifecycle line per WebSocket -- `relay: connection opened`, `authenticated`,
each `room request` with its `granted`/`denied` outcome, and `connection closed` with the close
code or reason and the messages and bytes it carried -- all joined by the upgrade's request id.
`/health` and `/ready` are logged at `debug`, so a healthcheck does not bury everything else.

**What a log line never contains**, which is what the TypeScript relay's 75 redact paths
protected and is now kept by construction: no request or response body, no query string, no
raw path (the access line carries the ServeMux *pattern*, `/workspaces/{id}`), no email, no
token, and no IP address or plain principal id on any per-request or per-socket line (some older
operational warnings still carry raw, opaque cuids) (the relay's sampled
connection-cap refusal warning is the one line that names a client address, on purpose). A principal is its kind plus a truncated SHA-256 of its id
(`printf 'cadre-principal:%s' "$ID" | sha256sum | cut -c1-12` recomputes it). The remaining
hazard is free text an error has already built -- an error message must never interpolate a
credential, a DSN or a ciphertext; `internal/db.redactError` is the pattern. One known
exception: `EMAIL_TRANSPORT=console` logs verification links, token included, and is for
development only.

## Responding to abuse

`cadre-api admin` is the operator's tool for an abusive account. It runs inside the `cadre-api`
container and needs only the database access the service already has -- no admin account, no
route, nothing reachable from outside:

```sh
docker compose exec cadre-api /cadre-api admin signups                  # newest first, last 7 days
docker compose exec cadre-api /cadre-api admin signups -since 24h -json
docker compose exec cadre-api /cadre-api admin suspend -reason "spam" someone@example.com
docker compose exec cadre-api /cadre-api admin unsuspend someone@example.com
docker compose exec cadre-api /cadre-api admin delete -yes someone@example.com
docker compose exec cadre-api /cadre-api admin machines someone@example.com
docker compose exec cadre-api /cadre-api admin remove-machine -yes <machine id>
```

An account is named by its id or its **exact** email address (login matches addresses exactly, so
the tool does too -- an abuser with `Spam@` and `spam@` is two accounts, suspended one at a time).
Flags go before the account. Exit status is 0 when done, 1 when refused or failed, and **2 when the
database work is done but the relay could not be told** (the message lists the machines and
workspaces that were not notified).

- **`suspend`** is the first answer and it is reversible. The account is issued no new token --
  login, device sign-in and its machines' sign-in all answer 403 `account suspended` -- and what it
  already holds is revoked: every access token (the authorization epoch of the account, its devices
  and its machines is bumped, so the relay drops their sockets within its revocation poll), every
  refresh token, every pending device sign-in, and every auth key it minted. The daemons of other
  people's machines it could reach are told its share is revoked, which is what ends a live
  peer-to-peer channel. Nothing is deleted, so the evidence and everybody else's data stay.
  Suspending again without `-reason` keeps the reason already recorded.
- **`unsuspend`** lifts it; the account signs in again. Nothing issued before the suspension comes
  back -- the account signs in fresh, and its auth keys stay revoked -- and its shares on other
  people's machines return when those machines' daemons next reconnect.

What a suspension cannot cut: a **TURN credential** already issued is an HMAC that coturn honours
until it expires, so relayed bandwidth can continue for up to `TURN_TTL_SECONDS` (default an hour;
shorten it on a public deployment). And a daemon that reconnects during a suspension re-derives the
account's share -- harmless while the account has no token to use it with.
- **`delete -yes`** is irreversible. It removes everything the account owns -- the same deletion
  the account can ask for itself (`DELETE /auth/account`) -- and sends the relay the same notices,
  so the daemons of machines it could reach drop it from their share lists. Without
  `CADRE_RELAY_REDIS_URL` it says it could not send them (exit 2). It refuses, naming the workspaces, when
  the account is the only owner of a workspace other people use, or the last member of one that
  still holds another person's machine or archive. Objects in the archive bucket are not removed;
  `cadre-relay archive-audit` reports them.

**`machines` and `remove-machine`** are the remedy for an account at its machine quota
(`CADRE_API_MAX_MACHINES_PER_ACCOUNT`, default 25), which every enrolment counts -- including a
machine that was reinstalled -- and which nothing in the app lets a person reduce yet. `machines`
lists what an account owns, oldest first, with each machine's session count; `remove-machine -yes`
deletes one with its sessions, shares and key grants and revokes its token (its archives stay
with their owner). The owner re-enrols it if it is still in use.

`signups` shows each account's creation time, whether its address is verified, how many devices
and machines it has, and whether it is suspended (with the operator's reason, which the account
holder never sees).


Two volumes hold everything a relay cannot regenerate:

| Volume | Holds | Losing it means |
| --- | --- | --- |
| `pgdata` | users, devices, workspaces, machines, shares, archive metadata **and every key wrap** | total loss, including of any archive ciphertext that survives |
| `garage-meta` | Garage's metadata: buckets, the key, the object index | every object is unreachable even though its bytes survive; treat as losing `garage-data` too |
| `garage-data` | archive chunk ciphertext and plugin packages, as Garage's content-addressed blocks | archived transcripts and published plugins are gone; the rest of the deployment is fine |
| `caddydata` | ACME account key + issued certificates | re-issuance, against a limit of 5 certificates per name per week |

Redis has no volume on purpose: presence, room fan-out, the org projection bus and
rate-limit counters are all derived, and the relay degrades to single-node in-memory
presence without it. It runs with `--save ""` and `--appendonly no` so that is explicit
rather than an image default, and with a password (`REDIS_PASSWORD`, `requirepass`) even
on the private network: every container there can reach it, and the org bus it carries
tells live sockets that a member was removed.

### Taking a backup

`deploy/backup.sh` runs against a **running** stack. Postgres needs no downtime; Garage is
stopped for the few seconds its two volumes take to tar, then started again (below):

```
deploy/backup.sh
CADRE_BACKUP_DIR=/srv/cadre-backups CADRE_BACKUP_KEEP=30 deploy/backup.sh
```

It writes `<CADRE_BACKUP_DIR>/<UTC timestamp>/` containing `postgres.dump` (a `pg_dump
-Fc` custom-format dump), `garage-meta.tar.gz` and `garage-data.tar.gz` when the project has a
garage service,
`caddy-data.tar.gz` when that volume exists, and `manifest.json` with a sha256 of each. Everything lands in a `.partial`
directory that is renamed only after the manifest is written, so a backup interrupted
halfway can never be mistaken for one that finished - which is what lets `restore.sh`
trust what it reads.

Postgres is dumped **before** the object store, and that order is load-bearing rather than
incidental; the argument is in the header comment of `backup.sh`. In short: a chunk row is
written before its object is uploaded and confirmed after, so dumping the database first
means every *confirmed* chunk in the dump has its ciphertext in the tarball. The reverse
order would produce confirmed rows pointing at ciphertext no snapshot contains.

Two limits of that argument, both stated in the script and worth knowing here:

- Ordering fixes the create race, not the delete race. An object deleted between the two
  snapshots leaves a row in the dump with no ciphertext behind it. The two GC sweeps in
  `services/api/internal/relay/archive_gc.go` (unconfirmed chunks and archives past their
  retention window) and owner-initiated `DELETE /archives/{sessionId}` delete objects
  objects-first before removing the row. **An age-based bucket
  lifecycle rule would take that guarantee away**: chunk objects are immutable and live as
  long as their archive does, so an expiry measured in days deletes live ciphertext whose
  row is still in the dump. That is the reason for the rule, and it is narrower than the
  flat prohibition that used to stand here - see [Orphaned archive
  objects](#orphaned-archive-objects) for what the deployment pays instead.
- Garage is **stopped** for its tar, not copied live. Its metadata (a SQLite database in
  `garage-meta`) and its blocks (`garage-data`) are two volumes, and Garage's documentation warns
  that a filesystem copy taken with writes in flight can be corrupt; stopping it makes both one
  consistent point in time. The cost is a few seconds in which uploads and downloads fail and
  retry. A trap starts Garage again even when a tar fails, and a Garage you had stopped yourself
  is left stopped. (garage.toml also has Garage take its own metadata snapshots every 6h; they
  ride along in `garage-meta` as a second recovery path.)

**No object store is a decision, not an accident.** With no garage service and every `S3_*`
unset (the default, [Archive storage](#archive-storage)), `backup.sh` logs
`no garage service in this project and no S3_* set - skipping object store (archives are off)`.
It refuses in two cases, because both would produce a backup with every key wrap and no
ciphertext: garage is a service but its volumes cannot be resolved, or any `S3_*` is set while
the project has no garage service. An external S3 store (`CADRE_S3=false` with `S3_*` set) is
refused too: its backups are that provider's, and this script cannot take them. `S3_*` is read the way compose reads it, from the shell
environment first and then `.env`. `deploy/backup.test.sh` pins both refusals.

**Retention.** `CADRE_BACKUP_KEEP` (default 14) complete backups are kept; older ones are
pruned after a new one lands, so a failed run never evicts a good copy. Environment
variables: `CADRE_BACKUP_DIR` (default `deploy/backups/`, gitignored), `CADRE_ENV_FILE`,
`CADRE_COMPOSE_FILES`, `CADRE_BACKUP_HELPER_IMAGE`.

**Where backups live.** `backup.sh` alone writes to `deploy/backups/` on the same host,
which protects against `docker compose down -v`, a bad migration and a fat-fingered
`DELETE`, and against nothing else: a copy on the machine that is on fire is not a backup.
The scheduled job below is what ships it off-host.

**`.env` is not in the backup.** It holds `POSTGRES_PASSWORD`, `CADRE_API_SIGNING_KEY` and
the S3 credentials, and copying it into every backup would replicate all of them into whatever
off-host store you sync to. Its sha256 goes into the manifest instead and `restore.sh`
warns on a mismatch. Keep `.env` in a password manager or a secrets store.

### Scheduled off-host backups

`deploy/backup-offsite.sh` runs `backup.sh`, then ships the new backup off this host as a
single file, `<stamp>.tar` - or `<stamp>.tar.enc`, encrypted before it leaves, when a
passphrase is configured. `deploy/backup-fetch.sh` brings one back and prints a directory
`restore.sh` accepts. Configure both in `.env` (they read only the `CADRE_OFFSITE_*` lines,
parsed rather than sourced; `.env.example` lists them):

```sh
# .env - the target is s3://bucket/prefix or rsync:user@host:/path; the endpoint line is
# only for S3 that is not AWS; the key pair is the backup store's, not the stack's S3_* pair;
# and the passphrase file is made with `openssl rand -hex 32 > /root/cadre-backup.pass`.
CADRE_OFFSITE_TARGET=s3://cadre-backups/relay
CADRE_OFFSITE_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
CADRE_OFFSITE_S3_ACCESS_KEY_ID=...
CADRE_OFFSITE_S3_SECRET_ACCESS_KEY=...
CADRE_OFFSITE_PASSPHRASE_FILE=/root/cadre-backup.pass
```

- **S3** is any S3-compatible store, driven through a pinned `amazon/aws-cli` container
  (nothing to install on the host). An interrupted upload never becomes an object; a
  completed one has its size checked against what was sent, and is deleted if it is short.
  `CADRE_OFFSITE_KEEP` (default 30) remote backups are kept. Add a lifecycle rule that aborts
  incomplete multipart uploads after a day, or an interrupted run's parts are billed forever.
- **rsync** is `rsync:user@host:/path` over ssh, or `rsync:/path` for a mounted disk. It
  needs `rsync` on the host, and retention on the remote side is that host's job.
- **Encrypt.** The dump holds every account's email and password hash, and the object
  store's ciphertext is only as private as the bucket. With `CADRE_OFFSITE_PASSPHRASE_FILE`
  set (its first line, 16+ characters, is the passphrase), the file is AES-256-CBC with a
  PBKDF2-derived key (`openssl enc -pbkdf2 -iter 200000`) before it leaves the host. That is
  confidentiality; integrity comes from the manifest, whose per-artifact sha256 `restore.sh`
  checks before it stops or drops anything. **Keep a copy of the passphrase somewhere other
  than this host**, beside `.env`: without it every off-host backup is unreadable, which is
  the point, and also the risk.
- **Keys.** Use a key for the backup store that is **not** the stack's `S3_*` pair. It needs
  `s3:ListBucket`, `s3:PutObject` and, for pruning, `s3:DeleteObject` on the prefix, plus
  `s3:GetObject` wherever you fetch. A key that can prune can delete, so a compromised host
  can delete its own backups: **deletion resistance is the bucket's job**, not the key's -
  object lock, or versioning with a lifecycle rule that expires non-current versions after
  your retention window. With versioning on, `CADRE_OFFSITE_KEEP`'s pruning only adds delete
  markers, and the lifecycle rule is what frees the space.

Schedule it with the systemd units in `deploy/systemd/` (nightly at 03:15 with jitter,
catching up a missed night on boot):

```sh
sudo cp deploy/systemd/cadre-backup.service deploy/systemd/cadre-backup.timer /etc/systemd/system/
sudo systemctl edit cadre-backup.service   # WorkingDirectory/ExecStart if not /opt/cadre
sudo systemctl daemon-reload && sudo systemctl enable --now cadre-backup.timer
sudo systemctl start cadre-backup.service && journalctl -u cadre-backup.service -n 50
```

or, without systemd, from root's crontab:

```cron
15 3 * * * cd /opt/cadre/deploy && ./backup-offsite.sh >> /var/log/cadre-backup.log 2>&1
```

Either way, **alert on failure**: a backup job that stopped three weeks ago looks exactly
like one that is working until the day it is needed. `systemctl --failed`, a
`OnFailure=` unit, or a dead-man's-switch ping (healthchecks.io and the like) after the
`./backup-offsite.sh` all work.

**Restoring from off-host**, on this host or a fresh one with the same `.env`:

```sh
cd deploy
./backup-fetch.sh --list                        # what the store holds
dir="$(./backup-fetch.sh)"                      # newest, into backups/fetched/; or name a stamp
./restore.sh "$dir"                             # verifies every checksum before it stops anything
```

`--list` exits successfully with no rows when the destination contains no completed backup.
A listing failure exits nonzero and reports the error on standard error.

`backup-fetch.sh` unpacks into `$CADRE_BACKUP_DIR/fetched/` (or `-o DIR`) rather than beside
the local backups, where the newest stamp usually already exists as the local copy.

The retired `deploy-drill.yml` verified the S3 round trip by uploading with
`backup-offsite.sh`, fetching with `backup-fetch.sh` and restoring the fetched copy.
Once the timer is on, verify your own backup store by restoring from it onto a scratch host
with the three commands above. Repeat the check whenever the backup configuration changes.

**Recovery objectives for the hosted alpha**, as this stack delivers them - state them to
testers rather than let them assume better:

- **RPO: 24 hours.** Backups are nightly; anything written since the last one is lost with
  the host. Postgres point-in-time recovery (WAL archiving) is not set up; it is the change
  that would bring this to minutes, and it is deferred until the alpha has data worth it.
  Running the timer more often (`OnCalendar=hourly`) is the cheap interim lever -
  `pg_dump` is an online snapshot, so it costs I/O, not downtime.
- **RTO: about an hour** on a fresh host: provision it, check out the repository, restore
  `.env` and the passphrase from where you keep them, `docker compose up -d --build`, then
  the three restore commands. The restore itself is minutes at alpha data sizes; building
  the images dominates. Clients reconnect on their own; issued tokens stay valid because
  the signing key is in `.env`.

### Orphaned archive objects

**Nothing in this stack collects an archive object once no row names it, and there is no
reaper to switch on.** Both sweeps in `archive_gc.go` delete by the `objectKey` stored on
the `ArchiveChunk` row, so an object whose key was overwritten on its row, or whose row was
never written, is unreachable by every *deleting* path in the repository. You keep paying
for it until you remove it yourself.

What did change is that you can now **find** them: `cadre-relay archive-audit` (below)
diffs the bucket against the rows and prints what is unreferenced. It is a report and
nothing more - the audit cannot delete an object, and the seam it holds
(`relay.ArchiveObjectLister`) has one method, which enumerates. Deleting stays a manual
step on purpose; see move 2.

Three ways one is produced, all ordinary rather than exceptional:

- **A superseded writer's late upload.** A presigned PUT stays valid for its whole TTL
  whatever the writer lease does afterwards, which is exactly why the key carries a fence
  epoch (`chunkObjectKey`, `services/api/internal/relay/archive_s3.go`): the loser writes
  `…-e1-0.bin` while the holder's row names `…-e2-0.bin`. Three chunk key shapes exist in the
  bucket (#156): legacy `archives/<ws>/<sid>/<keyId>-<idx>.bin` (written before fence epochs),
  `archives/<ws>/<sid>/<keyId>-e0-<idx>.bin` (sentinel epoch `0` when no fence epoch is bound),
  and `archives/<ws>/<sid>/<keyId>-e<N>-<idx>.bin` (fenced epoch `N >= 1`). Avoiding that
  collision is the point of the segment; the loser's object is what it costs.
- **A re-claimed chunk slot.** `claimChunkSlot` overwrites `keyId` and `objectKey` on a row
  that is still unconfirmed, so anything the previous claim had already uploaded loses its
  only reference. A key rotation orphans an object the same way.
- **A restore.** Backups dump Postgres first and tar the object store second, so an object whose chunk
  row was *claimed* after the dump and whose upload landed before the tar comes back with no
  row pointing at it. A slot claimed before the dump is fine either way: its row is in the
  dump, unconfirmed, pointing at the key - which is a row the GC can act on, not an orphan.

The rate is bounded and small - one object per superseded write, per re-claim and per
rotation, none of them on a hot path - but nothing subtracts, so the total only ever grows
and a long-lived deployment accumulates. In the absence of a reaper, an operator has three
moves and none of them is a fix:

1. **Measure it, with the tool that does the diff properly.**

   ```
   docker compose exec cadre-relay /cadre-relay archive-audit
   docker compose exec cadre-relay /cadre-relay archive-audit -keys
   ```

   `archive-audit` lists the bucket, then reads every `objectKey` that an `ArchiveChunk`
   row names, and prints what is in the first and not the second. **It deletes nothing,
   and there is no flag that makes it.** It runs inside the relay container because that
   is where the bucket credentials and the database URL already are; it needs no extra
   configuration and no second image.

   Three things it will not name, all erring the same way. An object younger than
   `-min-age` (default 24h, the unconfirmed-chunk TTL) is counted and skipped. A key this
   build could not have written - anything that is not
   `ws/<workspace>/sess/<session>/<keyId>[-e<epoch>]-<index>.bin` - is counted as
   unrecognised and skipped, so a bucket CADRE shares with something else is safe to point
   it at. And the rows are read **after** the listing finishes and in a single statement, so
   a chunk slot claimed while the bucket was being enumerated is still seen: a chunk row is
   always committed before the presigned PUT that fills it exists, which is what makes the
   diff sound in that order and unsound in the other.

   What that does **not** cover is a row written after the scan. The report is a statement
   about one instant, which is the reason it is a report and not a timer with a `DELETE` on
   the end - see move 2.

   On a deployment where the number is a rounding error, the honest answer is to accept it
   and stop. `size` summed over confirmed `ArchiveChunk` rows against the bucket total is a
   cruder estimate of the same thing and an **upper bound** rather than the leak - it also
   counts the objects behind unconfirmed rows, which are live uploads or the unconfirmed
   sweep's business.
2. **Reclaim by hand when it stops being a rounding error.** `archive-audit -keys` prints
   the list; deleting from it is yours to do, with `mc rm`, `aws s3 rm` or whatever the
   store offers. Read the list before you pipe it anywhere. The report is one instant: a
   slot claimed since it ran could name a key on it, which is why the age floor exists and
   why raising `-min-age` is the conservative direction. CADRE will not do this step for
   you - a `ListObjects` sweep that deletes what it cannot find a row for is one bug away
   from destroying ciphertext no read path can reconstruct, to reclaim one object per
   rotation.
3. **A lifecycle rule is a last resort, and it is not a reaper.** Rules select on prefix,
   age and tags; an orphan carries no marker that separates it from live ciphertext at the
   same prefix and any age, so an age-based expiry deletes archives people still expect to
   open, and deletes them outside the retention promise `archiveRetentionDays` makes. If you
   add one anyway, the backup-ordering argument above stops holding and **no change to the
   backup procedure brings it back**: the rule deletes on its own schedule, so an object it
   removed a week before the run is already missing from the tar while its confirmed row is
   still in the dump. Quiescing the object store does not help - that closes the snapshot window, and
   this deletion happened outside it.

**What is still not built is the automatic half.** `archive-audit` is the diff; a *reaper*
would be the same diff on a timer with a `DELETE` on the end, and that is deliberately
absent. The hard part was never the diff: it is that the deleter has to be right about an
object it is looking at for the first time, with no row to confirm anything against, and a
mistake destroys ciphertext no read path can reconstruct - to reclaim one object per
rotation. So the diff is automated and the deletion is not. Tracked in issue #157.

### Restoring

```
deploy/restore.sh deploy/backups/20260814T024715Z          # prompts
deploy/restore.sh --yes /srv/cadre-backups/20260814T024715Z
```

This **destroys** the project's current database and object store. Before anything is
stopped or dropped, the script checksums every artifact against the manifest, reads the
dump's table of contents with `pg_restore --list`, walks both Garage tarballs with `tar -tz`,
and resolves the Garage container and the two volumes it is going to replace. A backup that
holds objects restored into a project with the `s3` profile off is refused at that stage,
before the prompt, and so is a backup carrying only one of the two Garage tarballs. **A
backup carrying a data file this script does not restore** - another object store's volume, a
different version's layout - **is refused first**, before anything is stopped, naming the file:
restoring the rest would replace the database under objects that are not there. A restore that
discovers a truncated dump after it has already dropped the database has turned a
recoverable outage into an unrecoverable one.

Then it stops **`cadre-relay`, `cadre-api`, `caddy` and `cadre-registry` when configured**.
Stopping every PostgreSQL writer prevents it from mixing post-backup rows into a point-in-time
recovery. The service names are read back from `docker compose config
--services`, so a rename in `docker-compose.yml` aborts the restore loudly rather than
silently restoring under a service that is still connected. Before #744 it stopped a service
named `relay`, which had not existed since the Go port, swallowed the failure, and asked
`compose ps -q relay` - an empty string - whether anything was still running.

Two things it cannot check for you:

- **Version skew.** The `cadre-api` image must be no older than the dump - it applies its
  embedded goose migrations on boot, so an older database under a newer image migrates
  itself forward, while the reverse leaves rows the code has never heard of. Postgres has
  the same asymmetry, and `restore.sh` warns when the manifest's server version differs
  from the one it is restoring into. Garage's on-disk format is likewise only guaranteed
  forward; restore under the pinned image or a later one.
- **There is no rollback.** Postgres is replaced before Garage, so a failure during the
  object-store step leaves a restored database beside a half-replaced store. Both halves
  come from the same backup, so re-running `restore.sh` against the same directory is the
  recovery - it is idempotent, and the drill below exercised exactly that.

### The drill: what was actually exercised

> **Historical runs against the Go stack on 2026-09-24, with archive storage off.**
> The retired `deploy-drill.yml` passed on two machines. Run [36047613222] on
> `hnd-runner-01` took 86 seconds with Docker 29.1.3 and Compose v5.5.1. Run [36053610948]
> on `fuji-runner-01` took 2m27s and added the plugin-version and second-restore assertions.
> The runs covered writer shutdown, the dump, the restore, the point-in-time assertion
> and checksum refusal. Archive storage was off because the
> object-store image the compose file then pinned could no longer be pulled - see
> [issue #782](https://github.com/DASHUIBOJI/gear-cadre/issues/782). Before the December drill
> below, the last object-store drill was on **2026-08-14**. It ran the TypeScript relay image this stack no longer
> builds and the store #997 replaced. `backup.test.sh` and `restore.test.sh` cover
> Garage's backup and restore paths with stubbed Docker. The retired
> `services-image.yml` booted and provisioned Garage. The volume restore was later
> exercised in the disposable run below.

[36047613222]: https://github.com/DASHUIBOJI/gear-cadre/actions/runs/36047613222
[36053610948]: https://github.com/DASHUIBOJI/gear-cadre/actions/runs/36053610948

**Garage backup and restore with the Go stack, 2026-12-04.** A [disposable GitHub-hosted
run][47348294232] started the current Go API and relay with PostgreSQL, Redis and Garage.
It put the frozen two-epoch transcript ciphertext in Garage and stored a synthetic
archive manifest in PostgreSQL. After `backup.sh` wrote both Garage volume tarballs,
the drill deleted a transcript chunk and its manifest and added an object and a row.
Two successive `restore.sh` runs recovered the manifest and the deleted chunk, removed
both post-backup additions, and let the production client archive reader decrypt the
exact original JSONL. The drill used signed S3 requests directly against Garage.

[47348294232]: https://github.com/DASHUIBOJI/gear-cadre/actions/runs/47348294232/job/145093689088

**The whole stack and the off-host round trip, 2026-09-24 (#748).** Runs [36057319621] on
`desktopshanda-runner-03` and [36060213302] on `desktopshanda-runner-02` brought up every
service but the object store, each reporting `(healthy)` - caddy, web and coturn for the first time - then
signed up and in through caddy's TLS gateway and had the relay accept the token and mint a TURN
credential. `backup-offsite.sh` shipped an encrypted `<stamp>.tar.enc` (81,952 bytes) to the
drill's S3 endpoint, `backup-fetch.sh` brought it back, and both restores - of the fetched copy -
ended at `1:before-the-backup`.

[36057319621]: https://github.com/DASHUIBOJI/gear-cadre/actions/runs/36057319621
[36060213302]: https://github.com/DASHUIBOJI/gear-cadre/actions/runs/36060213302

What the two 2026-09-24 runs proved, from their logs:

- **The writer guard, against real containers.** With the stack up, a `docker` shim made
  `restore.sh`'s own `compose stop cadre-api` a no-op. The script attempted to stop
  `cadre-relay`, `cadre-api` and `caddy` - only `cadre-relay` actually stopped: `cadre-api` was
  shimmed, and caddy is not a service in the drill project - then asked `compose ps --status
  running --status restarting`, and refused:
  ```
  restore: stopping cadre-relay cadre-api and caddy
  restore: postgres writers are still up after 'compose stop cadre-relay cadre-api':cadre-api.
  ```
  It exits non-zero, names the service that is still up, and never reaches the drop - the
  database still had both rows afterwards. This is the defect from #744 failing closed. That
  the *pre-fix* script restored in the same situation is shown by `deploy/restore.test.sh`
  against its stub, not by this run.
- **The point-in-time assertion.** A table seeded before the backup, a row written after it -
  `1|before-the-backup` and `2|after-the-backup` - and after `restore.sh`:
  ```
  cadre_drill after the restore: 1:before-the-backup
  ```
  The post-backup row is gone, so the restore replaced the database with the dump rather than
  merely appearing to.
- **Checksum refusal.** One byte appended to `postgres.dump` produced
  `restore: postgres.dump checksum mismatch (manifest 90d550a7..., file 35a23d43...)` and a
  non-zero exit. The workflow asserted both. That nothing was stopped first follows from
  `restore.sh` verifying artifacts before step 1, and is not separately asserted.
- **Idempotence.** A second `restore.sh` against the same directory converged on the same
  database: `cadre_drill after the second restore: 1:before-the-backup` (asserted from run
  36053610948 on; the first run checked only the exit status and health).
- **No host ports.** "Build and start the stack" asserted the rendered project publishes none,
  which is what makes the drill safe on the shared fleet.

Two things to know about how this drill differs from a production restore. It ran with **no
object store** (archive storage off, all three `S3_*` unset, which is the default since #782) and therefore did not restore
an object-store volume or read an archive back out; and it used `docker-compose.drill.yml`, which strips
every published host port. Neither changes what the Postgres half proves, and both are
properties of the drill, not of `restore.sh`.

### Re-running the drill

Run `pnpm test:deploy` from the repository root for the backup, restore, off-site transfer
and TURN TLS script tests. These tests run without a Docker daemon. Run
`bash deploy/archive-guard.test.sh` separately with the Compose CLI to check the archive
configuration.

`restore.test.sh` puts a `docker` stub on `PATH`, drives `restore.sh` through a full run, and asserts what
the #744 defect was: that all three services meant to go down are stopped **by names taken
out of `deploy/docker-compose.yml`**, that the guard refuses to continue when a writer
survives `compose stop`, and that a service renamed in the compose file aborts the restore
before anything is stopped. It cannot tell whether a restore actually restores.

GitHub Actions no longer runs the full-stack drill. Use the commands below on a machine with
a Docker daemon and no other stack running to verify Postgres backup and restore in a
throwaway Compose project. The commands use a local backup with archive storage off. For
an off-site round trip, follow [Scheduled off-host backups](#scheduled-off-host-backups).
For deployment, see [Run](#run) and the [release guide for the hosted relay](../docs/releasing.md#relay-compatibility-minclientversion).

In **bash** - the scripts split `CADRE_COMPOSE_FILES` on whitespace, and so does the
`$CADRE_COMPOSE_FILES` below, which zsh (macOS's default shell) will not do unasked:

```bash
cd deploy
export CADRE_ENV_FILE=/path/to/drill.env      # see .env.example, and leave all three S3_* UNSET:
                                              # the object store is off by default, and compose
                                              # refuses S3_* set without CADRE_S3=true
export CADRE_BACKUP_DIR=/srv/cadre-drill/backups
export CADRE_COMPOSE_FILES="-p cadre-drill -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.drill.yml"
docker compose --env-file "$CADRE_ENV_FILE" $CADRE_COMPOSE_FILES up -d --build --wait
./backup.sh
docker compose --env-file "$CADRE_ENV_FILE" $CADRE_COMPOSE_FILES exec -T postgres \
  psql -U cadre -d cadre -c "INSERT INTO public.some_table VALUES (...);"   # a post-backup row
./restore.sh --yes "$(find "$CADRE_BACKUP_DIR" -mindepth 2 -maxdepth 2 -name manifest.json | sort | tail -1 | xargs dirname)"
docker compose --env-file "$CADRE_ENV_FILE" $CADRE_COMPOSE_FILES down -v
```

`docker-compose.drill.yml` is what makes this safe to run anywhere: it removes every published
host port and takes coturn off the host network, so the drill holds none of the machine's
ports while running every service. `-p cadre-drill` is not optional - `docker compose down -v` with
the dev project name would delete a developer's actual dev database.

**How to break it on purpose, which is the criterion that matters.** Leave a writer
*running* while `restore.sh` runs - stopping it beforehand is the correct setup, and any
script restores then. The script stops the writers itself, so the only way to leave one up is
to make its own `compose stop cadre-api` do nothing. The retired drill job put a `docker` shim on
`PATH` that turned exactly that call into a no-op and forwarded everything else, including the
`compose ps` the guard reads, to the real daemon. The fixed script refuses at the writer guard
and leaves the post-backup row in place. The pre-#744 script restored anyway.

- [x] `deploy/restore.test.sh` passes, and fails against the pre-#744 `restore.sh` (26 of its
      33 assertions) - including a writer that survives `compose stop`, running or
      restarting.
- [x] Historical `deploy-drill.yml` runs [36047613222] and [36053610948] passed on 2026-09-24.
      Runs [36057319621] and [36060213302] verified the off-host round trip.
- [x] A backup -> mutate -> restore drill against the Go images, on a real host, with the
      post-backup row confirmed gone. Recorded above.
- [x] The [Garage drill][47348294232] restored PostgreSQL and both Garage volumes twice,
      recovered a deleted encrypted chunk, and decrypted the full transcript with the
      client reader.

### Archive key material: what a backup of these volumes cannot give you

For **encrypted archives** (`archiveMode = "encrypted"`), **the relay never holds a key that opens
anything unless `CADRE_RELAY_GRANT_KEY` is configured for trusted workspaces** (see *Relay-held
keys* above). In **`raw` mode** (`archiveMode = "raw"`), chunks are stored unencrypted (with
optional SSE at rest), so restoring `pgdata` and Garage's volumes restores readable transcripts
directly without external secrets. For encrypted archives without a relay grant key, restoring
`pgdata` and Garage's volumes restores ciphertext plus the wraps around the keys; whether that
ciphertext is *readable* depends entirely on secrets that live outside this deployment. Three
consequences, in descending order of how badly they bite:

1. **Postgres is part of the archive key material, not just its index.** Each chunk is
   sealed with a per-epoch session key `K_s`, and the only *persisted* form of `K_s`
   anywhere is the sealed copy inside the `ArchiveKeyWrap` and `KeyGrant` rows - the
   daemon's `SessionKeyStore` is an in-memory `Map` with no persistence, so nothing
   regenerates it, and a reader only ever holds `K_s` in memory for as long as it is
   reading. A backup that covers the object store and skips the database therefore
   preserves nothing but noise. Measured on the drill stack: with the object intact in
   the object store and the chunk row still confirmed, deleting the one `ArchiveKeyWrap` row left
   `GET /archives/:id/contents` returning `unwrap material : NONE`, and the transcript is
   unreadable for good. **For archives, back up both or neither is worth taking** - a
   Postgres-only backup still restores every non-archive thing (users, devices,
   workspaces, machines, shares), it just restores archives you cannot open.
2. **The secrets that open the wraps are not yours to back up (outside `CADRE_RELAY_GRANT_KEY`).** A wrap is sealed to one of
   four recipients (`services/api/internal/relay/archive_routes.go`, `unwrapSessionKey` in
   `packages/client/src/crypto/archive-reader.ts`):
   - `owner` → the user's USK. The relay keeps it only re-wrapped, to a device
     (`UserRecoveryWrap`) and to the printed recovery code (`User.recoveryCodeWrap`), so it
     is recoverable from a surviving device or that code and from nothing else.
   - `grant` → a device secret key, on the user's own machine (`~/.cadre/relay.json` for
     the CLI, the OS keystore for the desktop app).
   - `org` → the org recovery secret, Shamir-split with each share sealed to an admin
     device; reconstructing it needs `threshold` admins present (`RecoveryCeremonyDialog`).
   - `relay` → (trusted workspaces only, when `CADRE_RELAY_GRANT_KEY` is configured on the
     relay) the relay's grant keypair, used to re-seal keys per request to authorized readers.
     Rotating or removing `CADRE_RELAY_GRANT_KEY` prevents the relay from serving epochs sealed
     to the old relay key.

   So the operator's job is not to hold these but to make sure enough of them exist:
   **enable `org-key` recovery mode with a threshold your admins can actually assemble**,
   and make sure users have recorded their recovery code. Do it before you need it - a
   wrap is written when a chunk is sealed, so turning on org recovery later does not
   retroactively wrap archives already written.
3. **Never delete a superseded org recovery key generation.** Archives stay wrapped to
   whichever `orgRecoveryPublicKey` was current when they were written, which is why
   `OrgRecoveryShare` rows carry the generation. Pruning old generations out of the
   database - or restoring a backup taken before a rotation over one taken after - makes
   the archives of the other era unopenable. The same reasoning applies to key epochs
   within an archive: rotation *adds* a `keyId`, and the wraps for earlier epochs must
   survive or everything written before the rotation is lost.

The blunt version: `deploy/backup.sh` guarantees the ciphertext and the wraps survive. It
guarantees nothing about anyone still being able to open them, and no change to these
scripts could.

### What a restore does not recover

- **Anything written since the backup.** RPO is the backup interval, full stop.
- **Redis live state** is outside the backup. Redis has no persistent volume, so a Redis
  restart resets shared presence and rate-limit counters. Relay WebSocket rooms are rebuilt as
  clients reconnect.
- **Live state.** Sessions, WebRTC data channels and device-flow codes in progress are
  gone; clients re-establish.
- **Chunks uploaded but not confirmed** when the dump was taken. Their rows come back
  unconfirmed, which is the one case here that *is* collected: the unconfirmed sweep deletes
  by the key on the row, and the row is in the dump.
- **Objects whose chunk row was claimed after the dump** but whose upload landed before the
  object-store tar. Those are restored with no row referring to them, and **nothing collects them** -
  every sweep deletes by the key on a row, so an object without one can never be deleted by
  the relay. `cadre-relay archive-audit` will *name* them, which is the point of running it
  after a restore; removing them is still by hand. See
  [Orphaned archive objects](#orphaned-archive-objects). This bullet used to say a lifecycle
  rule would clean them up, two hundred lines after the backup section told the operator not
  to add one.
- **`.env`.** See above. Without it the stack cannot be started at all.
- **Machine-side state.** `~/.cadre/` on each paired machine holds that machine's identity
  keypair. Restoring the relay brings the `Machine` row back, but a machine that lost its
  own state dir has to re-enroll, and its `KeyGrant`-based access to archives goes with the
  device key it lost.
- **Plaintext transcripts.** The relay never had them; they live on the machine that ran
  the session. Restoring the archive restores ciphertext, and see above for what opening
  it takes.

## Development

### Dev stack

```
cd deploy
docker compose --env-file .env -f docker-compose.yml -f docker-compose.dev.yml up -d
docker compose --env-file .env -f docker-compose.yml -f docker-compose.dev.yml logs -f cadre-api cadre-relay
```

The dev stack has no object store either, since it follows the base file's default
([Archive storage](#archive-storage)). To run one, add `CADRE_S3=true`, the `S3_*`,
`GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN` and `COMPOSE_PROFILES=s3` to `.env`. The override then
publishes Garage's S3 API on `127.0.0.1:3900` (its admin API stays unpublished). For the `proxy`
variant below, use `COMPOSE_PROFILES=proxy,s3` rather than `--profile proxy`, which would replace
it.

**There is no source-mounted watching container any more, and its absence is the point
rather than a gap.** The old override bind-mounted `packages/relay/src` into a nodemon
container so an edit restarted the relay. A Go service is a compiled binary, so the
equivalent is `docker compose up -d --build cadre-api cadre-relay` -- about the same wall
clock as the tsc rebuild was, with none of the `CHOKIDAR_USEPOLLING` machinery a Windows
bind mount needed.

- **Faster still for a tight loop: skip Docker.** Run the binaries on the host against
  this stack's Postgres (`127.0.0.1:15433`, published by this override and not by the base
  file) and Redis. `go run ./cmd/cadre-api` needs
  `DATABASE_URL`, `CADRE_API_DB_SCHEMA`, `CADRE_API_ISSUER` and `CADRE_API_SIGNING_KEY`;
  `go run ./cmd/cadre-relay` needs the same DSN plus
  `CADRE_API_JWKS_URL=http://localhost:8788/.well-known/jwks.json` — no file to produce,
  and nothing to re-run when the signing key changes.
- The project is pinned to `name: cadre-dev`. Without it the project name defaults
  to the directory name (`deploy`) and collides with any other stack living in a
  `deploy/` directory — compose will recreate that stack's containers as its own.
- **The dev override puts the plaintext ports back**, on `127.0.0.1:8788` and
  `127.0.0.1:8790` - the loopback interface specifically, since a bare `8788:8788` would
  publish an in-development service to whatever network the laptop is on. `caddy` is
  behind a `proxy` profile and does not start unless you ask for it, and `TRUST_PROXY` is
  `false` in dev to match: with the ports published, anything that can reach them could
  otherwise set its own `X-Forwarded-For`.
- **Every client needs the `proxy` profile — not just the browser pages.** This bullet used
  to end "use the desktop app against the loopback ports instead", and that does not work.
  Clients hold a **single** `relayUrl` and build both services' paths from it: `/auth/*`,
  `/enroll/machine`, `/users` and `/workspaces` are `cadre-api`'s, while `/machines/*`,
  `/ice-servers` and `/relay/v1` are `cadre-relay`'s (see
  `packages/transport/src/relay-client.ts`, which fetches `${relayUrl}/auth/challenge` and
  `${relayUrl}/ice-servers`). There is no second URL to configure — in the desktop app the
  relay URL *is* the account context id, and in the CLI a machine binding is keyed by
  `sha256(relayUrl|machineId)`.

  So each loopback port serves exactly half of what a client asks for. Measured against a
  running dev stack: `:8788/machines` and `:8788/ice-servers` both `404`, and
  `:8790/auth/challenge` and `:8790/workspaces` both `404`. The one origin that serves both
  halves is caddy's path split, which is why anything client-shaped needs:

  ```sh
  CADRE_RELAY_DOMAIN=localhost docker compose --env-file .env \
    -f docker-compose.yml -f docker-compose.dev.yml --profile proxy up -d
  ```

  The bare loopback ports remain the right tool for curling one service, which is what they
  are used for throughout this document.

### Migrations

Goose, embedded in `cadre-api`. Add a file to `services/api/migrations/`, named
`NNNNN_description.sql` with `-- +goose Up` and `-- +goose Down` sections, and commit it;
`cadre-api` applies everything outstanding before it listens.

Goose is the settled choice, ratified 2026-08-18 (#155). The reasoning - including why no
comparison against `atlas` was run, and why the Go floor it imposes (1.25.7 then, 1.26.0
since goose v3.28) is an accepted cost - is in
`docs/superpowers/specs/2026-08-14-go-services-migration-architecture.md` §10.1.3. Nothing below needs re-deciding when adding a migration.

```sh
# Never author or test against `cadre` -- that is the live dev database, and it holds
# your account, workspace and machine auth keys. Make a throwaway one:
# The dev override is what publishes Postgres on 127.0.0.1:15433; the base file publishes nothing.
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
docker compose -f docker-compose.yml -f docker-compose.dev.yml exec postgres \
  psql -U cadre -d postgres -c 'CREATE DATABASE cadre_scratch'
DATABASE_URL=postgresql://cadre:<pw>@localhost:15433/cadre_scratch \
  CADRE_API_DB_SCHEMA=api CADRE_API_ISSUER=dev \
  CADRE_API_SIGNING_KEY="$(openssl rand -base64 32)" \
  go run ./cmd/cadre-api      # from services/api; applies and then serves
```

Two rules the migration set enforces on itself, both with a test behind them:

- **Do not edit a migration that has been applied.** Add a new one. Rewriting history here
  makes `goose status` report a version whose contents it no longer describes.
- **Qualify identifiers as `public."Name"` when you mean `public`.** The migrating
  connection's `search_path` is the single schema `cadre-api` owns, so an unqualified
  `CREATE` lands there. `internal/db.TestUnqualifiedMigrationsCreateNothingInPublic` fences
  the first two migrations against leaking, and `internal/dbtest/baseline_test.go` diffs
  the whole `public` schema against a committed reference dump.

## TURN/STUN

Set `STUN_URL`, `TURN_URL`, optional `TURN_TLS_URL`, `TURN_SECRET`, and
`TURN_TTL_SECONDS` in `.env`. Generate `TURN_SECRET` with
`openssl rand -hex 32`; the relay uses it to issue ephemeral coturn credentials.

Open UDP/TCP `3478` and the coturn relay range `49160-49200` on the host. For
cloud hosts with 1:1 NAT, set `external-ip=<PUBLIC_IP>/<PRIVATE_IP>` in
`coturn/turnserver.conf`.

`coturn/turnserver.conf` bounds what a signed-in user can take: `user-quota` (allocations
per account or machine -- coturn strips the credential's timestamp before counting, so
fetching fresh credentials does not reset it), `max-bps` (per-session bandwidth), an
optional `bps-capacity` for the whole host, and `total-quota`, which is a capacity cap sized
to the 41-port relay range. **For a public deployment, widen `min-port`/`max-port` (and the
firewall rule above) and raise `total-quota` with it**: 41 ports is a handful of heavy users.

It also refuses to relay to private, link-local, CGNAT, metadata and NAT64 addresses and
turns off TCP relaying, because coturn runs with `network_mode: host` and would otherwise
let any signed-in user reach the host's internal network through it. This means
`external-ip` (`TURN_EXTERNAL_IP` in `.env`) **must** be set on a NAT'd cloud host (TURN does not work for outside clients
without it anyway). A deployment whose peers only reach each other over a LAN or an overlay
may need to comment out the matching `denied-peer-ip` range, or add an `allowed-peer-ip`.

The file is bind-mounted into every deployment, so these limits apply on the next
`docker compose up` regardless of `CADRE_API_DEPLOYMENT`.

`TURN_TLS_URL` is served only with `docker-compose.turn-tls.yml`: the relay will hand it to
clients whenever it is set, so set it together with that override. See
[TURN over TLS on 443](#turn-over-tls-on-443).

## Pairing a machine

Machine invites were replaced by workspace auth keys — `POST /invites` now returns
410. Sign in as a human, make a workspace once, then mint a key per machine:

```
cadre login https://<CADRE_RELAY_DOMAIN>    # device flow; writes ~/.cadre/user.json
cadre workspaces create Dev                 # once per workspace
cadre invite --name dev-machine             # once per machine
```

Name the key (`--name`) if you want to be able to find it again: revocation is by key id, and
`cadre invite list` is where you look one up.

`cadre invite` prints the two lines the machine's owner runs, in this order:

```
cadre login https://<CADRE_RELAY_DOMAIN>                                        # sign in as a human
cadre login https://<CADRE_RELAY_DOMAIN> --key <authKey> --name <machine-name>  # redeem the key
```

The order matters and the CLI enforces it. Redeeming the key is what makes the *person* a
member of the workspace: the relay reads the bearer token on `POST /enroll/machine`, attributes
the machine to whoever redeemed it and adds them to the key's workspace at the key's role. Run
the second line before the first and the machine would join a workspace its owner cannot see —
so `cadre login --key` refuses rather than spending a single-use key on that outcome. A headless
machine that nobody signs in on is the legitimate version of that, and says so: `--machine-only`.

This used to be four hand-run `curl`s (register, login, create workspace, mint key) and a
`jq` most machines do not have. The route those curls used, `POST /workspaces/<id>/auth-keys`,
is unchanged and still there for scripts — `cadre invite --json` prints that route's
`{ authKey, info }` plus an `enrollCommand` string.

### What the credential is

An auth key is a **bearer secret**: whoever holds it enrols a machine into that workspace
at that role. The defaults and the bounds follow from that, and the ones marked
*relay-enforced* hold no matter what client is calling:

- **Single use** by default (`--uses <n>` raises it). `--uses 0` — the relay's spelling of
  *unlimited* — is refused by the CLI. The route still accepts it for a fleet key minted by
  a script; nothing an admin types by hand mints one.
- **One hour** by default (`--ttl 30m|2h|7d|<seconds>`). *Relay-enforced:* no key may be
  given a life longer than **30 days**, and `INVITE_TTL_MS` is clamped to the same bound, so
  a mistake in `.env` cannot mint a standing secret either.
- **Scoped** to one workspace and one role. *Relay-enforced:* minting needs `owner` or
  `admin` in that workspace; anyone else gets a uniform 401 that does not even confirm the
  workspace exists.
- **Revocable** with `cadre invite revoke <keyId>`, which stops any further enrolment at once,
  including with a key already handed out. `cadre invite list` shows each key's state
  (live / spent / expired / revoked), who minted it, when, and when it expires.
- **Stored hashed.** The service keeps only SHA-256 of the key and the minting CLI writes it
  to no file. The redaction fence that covered the `authKey` field in the request log went
  with the TypeScript relay, along with the request log itself; nothing on the Go side logs
  a request body, so there is no line for the key to appear on. A key lost in transit is
  re-minted, not recovered.

Use `--uses`/`--ttl` in *both* directions: a long-lived fleet key is a legitimate thing to
want, and it is also the thing worth revoking first if a laptop is lost.

### What redemption grants

Redeeming a key with a signed-in identity does two things beyond enrolling the machine, and
three bounds keep them from being a way to change anyone's role. All are *relay-enforced*.

- **The machine belongs to the redeemer,** not to the minter. That is what makes a teammate's
  `cadre ps` show the laptop they just enrolled; the minting admin keeps their view of it
  through workspace membership rather than through owning someone else's machine.
- **The redeemer joins the workspace at the key's role** — which is `member` by default,
  and can never be `owner`: `POST /workspaces/<id>/auth-keys` refuses that role, and a key
  that carries it anyway (a row predating that bound, say) grants no membership at all rather
  than an owner one.
- **An existing role is never rewritten,** in either direction. A `member` key cannot promote
  anyone, a stale `admin` key cannot undo a demotion, and a `viewer` key handed to the owner
  cannot demote them. Changing a role is `PATCH /workspaces/<id>/members/<userId>` and only
  that.
- **A bad token is refused, not ignored.** A request carrying an `authorization` header that
  is not a live user token gets a 401 and the key stays unspent, rather than silently
  degrading to an anonymous enrolment nobody can undo.

### What the credential is *not*

Four limits worth knowing before you paste one into a chat window.

- **Revocation does not un-enrol.** If the key was already redeemed, revoking it stops the next
  enrolment and nothing else: the machine stays in the workspace, and the relay has no
  `DELETE /machines/:id` to remove it with. Treat a redeemed leak as a compromised machine, not
  as a compromised key.
- **A redeemed machine is attributed to whoever *redeems* it** — and to the minter only when the
  redemption was anonymous (`--machine-only`, or a raw `POST /enroll/machine` with no bearer
  token). So a leaked key does not merely add a machine you own: it adds a workspace member.
- **The key is exposed by the command that redeems it.** `cadre login --key <key>` puts it in the
  recipient's argv and shell history, and it is in the minting terminal's scrollback. Nothing in
  this flow can retract those; a short `--ttl` and a `revoke` are what bound the damage.
- **It travels in a request body, so it needs TLS.** `POST /enroll/machine` is unauthenticated by
  design — the key *is* the credential — so on an `http://` relay anyone on the path can read it
  and redeem it first. The compose stack terminates TLS in front of the relay and publishes no
  plaintext port (see [TLS](#tls)); the dev override deliberately does publish one, so do not
  hand out keys against a relay you started with it.
