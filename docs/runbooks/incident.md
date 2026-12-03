# Incident runbook: the hosted relay

What to do when the hosted relay (`cadre-api` + `cadre-relay` behind Caddy, plus Postgres,
Redis, coturn and object storage; see [`deploy/README.md`](../../deploy/README.md)) is broken, or
when one of its secrets may have leaked. Written for whoever is paged, who may not have built
any of it.

> **Owner-maintained fields.** Items marked **OWNER** need an account or a decision this
> repository cannot make. Fill them in when they exist; until then, this page is still the
> procedure.

## 0. Who is paged, and where the tools are

| what | where |
| --- | --- |
| Primary on-call | **OWNER**: a named person, and their phone number in the paging tool |
| Secondary / escalation | **OWNER**: who is paged if the primary does not acknowledge within 15 minutes |
| Paging + uptime checks | **OWNER**: see [section 6](#6-monitoring-and-paging-setup) for the recommended setup |
| Public status page | **OWNER**: URL. Update it for anything a user can notice ([section 5](#5-communicating)) |
| Dashboards / Prometheus | `ssh` to the host, then `http://127.0.0.1:9090` (the monitoring overlay, [`deploy/monitoring/`](../../deploy/monitoring/)) |
| Logs | `docker compose logs --since 30m cadre-api cadre-relay` on the host |
| Host access | **OWNER**: who holds SSH access and where the `.env` lives |

## 1. First five minutes

1. **Acknowledge the page** so the secondary is not woken as well.
2. **Is it real?** From your laptop:
   ```sh
   curl -si https://$DOMAIN/version            # Caddy + cadre-api answering at all
   curl -s  https://$DOMAIN/ready/api          # 200 = ready, 503 = a dependency is down
   curl -s  https://$DOMAIN/ready/relay
   ```
   The `/ready` body names the failed dependency:
   `{"status":"degraded","checks":{"postgres":"down",...}}`.
3. **Status page**: if users can notice it, post "Investigating" now. Do not wait for a cause.
4. **On the host:**
   ```sh
   cd /path/to/deploy
   docker compose ps                            # anything restarting or unhealthy?
   docker compose logs --since 15m cadre-api cadre-relay | grep -E '"level":"(ERROR|WARN)"'
   ```

## 2. Finding what went wrong

### From a tester's request id

Every response from either service carries `X-Request-Id`, and every JSON error body carries
`"requestId"`. The desktop client appends it to the error messages it shows
(`... Request id: 3f2a…`) and keeps the last one for the diagnostics bundle. Given one:

```sh
docker compose logs --since 24h cadre-api cadre-relay | grep '"request_id":"3f2a…"'
```

That finds the access line (`"msg":"request"`, with the route pattern, status, duration and
hashed principal) and every other line logged while serving that request. For a WebSocket, the
id is the upgrade's: the access line is written at the upgrade (status 101), and the same id
joins the socket's `relay: connection opened`, `authenticated`, `room request` and
`connection closed` lines, the last of which says when and how it ended.

A client may send its own `X-Request-Id`, and a well-formed one is used as given. So an id is a
search key, not proof of who sent the request: if a search turns up lines from unrelated
routes or principals, read the time and the hashed principal as well.

### From a user id

The access lines and the relay's socket lifecycle lines never carry a plain user id: a principal
appears there as `"principal":"<12 hex>"`, which you can recompute:

```sh
printf 'cadre-principal:%s' "$USER_ID" | sha256sum | cut -c1-12
```

Machine ids hash the same way, which is how `"machine"` on a `room request` line is written.
**Some older operational lines still carry the raw id** (opaque cuids, never emails or tokens):
the relay's registry, visibility-sweep and org-bus warnings, and account deletion. So search
for both:

```sh
H=$(printf 'cadre-principal:%s' "$USER_ID" | sha256sum | cut -c1-12)
docker compose logs --since 24h cadre-api cadre-relay | grep -E "$H|$USER_ID"
```

### "My teammate cannot see my session"

Grep the teammate's hashed principal and look at their `relay: room request` lines: `outcome`
is `granted` or `denied`, and a denial there is the answer (they do not hold a role on that
machine or session). No room request at all means their client never asked, which is a client
bug, not a relay one. A `relay: connection closed` with `close: "4401"` is a refused token;
`"abort"` with `reason: "slow consumer: outbound queue full"` is a client that stopped reading.

### Metrics worth looking at first

| question | query |
| --- | --- |
| error rate | `sum(rate(cadre_http_requests_total{code=~"5.."}[5m])) / sum(rate(cadre_http_requests_total[5m]))` |
| p95 latency by route | `histogram_quantile(0.95, sum by (le, route) (rate(cadre_http_request_duration_seconds_bucket[5m])))` |
| sockets | `sum by (principal_kind) (cadre_relay_sockets)` |
| dependency down | `cadre_dependency_up == 0` |
| DB pool exhausted | `cadre_db_pool_connections{state="in_use"} >= cadre_db_pool_connections{state="max_open"}` |
| being rate-limited | `sum by (bucket) (rate(cadre_ratelimit_rejections_total[5m]))` |
| credential failures | `sum by (surface) (rate(cadre_auth_failures_total[5m]))` |

## 3. Common failures

**Postgres down** (`/ready` 503, `postgres: "down"`). The services keep running and reconnect
on their own once it returns; do not restart them for it. `docker compose logs postgres`,
check disk (`df -h`), then `docker compose restart postgres`. If the volume is damaged, restore
from backup (`deploy/README.md`, *Backup and restore*).

**Redis down** (`redis: "down"` on the relay, `orgbus: "down"` on cadre-api). Rate limits fall
back to per-process counting and live org changes stop reaching daemons until it returns; the
relay's sweeps correct them afterwards. `docker compose restart redis`.

**TURN down** (the uptime check on port 3478 fails). P2P sessions fall back to relayed frames,
which is slower but works. `docker compose logs coturn`; `docker compose restart coturn`.

**Everything 502 from Caddy**. The service behind it is down or restarting.
`docker compose ps`; read the *first* line the service logs after a restart, which is its whole
resolved configuration, and any `fatal` line before it.

## 4. Maintenance mode

There is no in-process maintenance switch. Put Caddy in front of the whole site instead, so
clients get a clean 503 (which they treat as "try again") rather than connection errors:

```sh
# on the host, in deploy/. The real Caddyfile is bind-mounted read-only into the container,
# so the maintenance file goes to a writable path and caddy is pointed at it.
cat > /tmp/maintenance.Caddyfile <<'EOF'
{$CADRE_RELAY_DOMAIN} {
	{$CADDY_TLS_DIRECTIVE}
	header Retry-After 300
	respond "CADRE is down for maintenance. See the status page." 503
}
EOF
docker compose cp /tmp/maintenance.Caddyfile caddy:/tmp/maintenance.Caddyfile
docker compose exec caddy caddy reload --config /tmp/maintenance.Caddyfile --adapter caddyfile
# ...work...
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

Live WebSockets are closed by the reload and reconnect once the normal Caddyfile is back.
Post the window on the status page before you start.

## 5. Communicating

- Status page: **Investigating** as soon as users can notice, **Identified** once you know the
  cause, **Monitoring** after the fix, **Resolved** after 30 quiet minutes.
- Say what users see ("sign-in fails", "sessions do not sync") and what they should do. Say
  nothing about *how* something was exploited while it is still exploitable.
- After any secret rotation, tell users exactly what they must do (the table below says).

## 6. Monitoring and paging setup

**OWNER**, once. Recommended setup (all have free tiers that cover an alpha):

1. **External uptime checks** from a hosted monitor (Better Stack Uptime, or UptimeRobot), each
   at a 1-minute interval from at least two regions:
   - `HTTPS GET https://$DOMAIN/ready/api`, expect `200`
   - `HTTPS GET https://$DOMAIN/ready/relay`, expect `200`
   - `TCP $DOMAIN:3478` (TURN), plus `:5349` if `TURN_TLS_URL` is set
2. **Paging**: route those monitors to the on-call person by phone call or push, not only email.
   Better Stack combines uptime checks, on-call scheduling and a status page in one account,
   which is the fewest moving parts. A free alternative is UptimeRobot → ntfy.sh push.
3. **Internal alerts**: run the monitoring overlay (`deploy/monitoring/README.md`), which loads
   `deploy/monitoring/alerts.yml`, and point Alertmanager at the same paging tool (Better Stack
   and PagerDuty both accept Alertmanager webhooks).
4. **Status page**: Better Stack's, or a static page (Upptime on GitHub Pages) updated by hand.
   Link it from the download site and from `docs/troubleshooting.md`.
5. **Test it**: stop Postgres on staging (`docker compose stop postgres`) and confirm a page
   arrives within 3 minutes. That is #749's acceptance test.

## 7. What the logs never contain

Written down here and in `services/api/internal/observe`'s package doc:

- No request or response body, ever. The relay cannot read transcript content (it is end-to-end
  encrypted), and the bodies it *can* read are credentials and sealed key material.
- No query string and no raw path. Access lines carry the route *pattern*.
- No email address, token, IP address or display name on any per-request or per-socket line.
  Principals are hashed there (above); some older operational lines carry raw opaque ids. The one line that names a client address is the relay's
  sampled `connection cap refused a WebSocket upgrade` warning, which needs it to tell one
  abuser from everyone behind a proxy.
- **One exception to know about:** `EMAIL_TRANSPORT=console` writes each verification link,
  token included, to the log. It exists for development only; a hosted deployment must use
  `smtp`.

## 8. Rotating secrets after a suspected compromise

Use the live Compose project's working directory, env file, profiles and override files for all
Compose commands below. Edit secrets through the deployment's protected configuration. Apply
container environment changes with `docker compose up -d` for the named services. A container
restart alone keeps its old environment. Rotate one credential or matching set at a time and
verify the affected service before continuing.

| secret | used by | how to rotate | effect on users |
| --- | --- | --- | --- |
| `CADRE_API_SIGNING_KEY` (Ed25519 seed; or `CADRE_API_SIGNING_KEY_FILE`) | cadre-api signs every access token; the relay verifies through `CADRE_API_JWKS_URL` | `openssl rand -base64 32` → `CADRE_API_SIGNING_KEY` in `.env`; `docker compose up -d cadre-api`. **Leave the leaked key out of `CADRE_API_RETIRING_SIGNING_KEYS`** (unset it if it is set): a retiring key is still published, so tokens it signed — including any its holder minted — would keep verifying for their lifetime. Confirm the startup line reads `retiring-kids=[]` with the new `kid=`. **Do not restart cadre-relay**: its key set (`RemoteKeySet`) refetches on an unknown `kid` within its 30s cooldown, and a restart would drop every live socket for nothing. The relay drops the leaked key when it refetches — on the first new-`kid` token (30s cooldown) and at the latest when its 300s cache expires — and keeps the old set if that fetch fails. A *planned* rotation with no compromise keeps the old key published for one token lifetime instead, so tokens already issued keep working: [deploy/README.md, "The JWKS hand-off"](../../deploy/README.md#run) | Every outstanding access token and machine token stops verifying. Clients refresh and daemons re-prove their machine key automatically; users see at most one reconnect. A leaked signing key lets its holder mint *access* tokens, which this rotation ends; refresh tokens are opaque database rows the key never signed, so they need revoking only if the **database** may have leaked (next row) |
| Refresh tokens (rows in `public."RefreshToken"`) | cadre-api | `docker compose exec postgres psql -U cadre cadre -c 'UPDATE public."RefreshToken" SET "revokedAt" = now() WHERE "revokedAt" IS NULL;'` | Everyone is signed out and signs in again (`cadre login` / the desktop app's sign-in) |
| Workspace auth keys (`public."AuthKey"`) and invites (`public."WorkspaceInvite"`) | cadre-api; each is a bearer credential that enrols a machine or admits a member | One key: a workspace admin revokes it (`DELETE /workspaces/{id}/auth-keys/{keyId}`, or the app's workspace settings). All of them: `UPDATE public."AuthKey" SET "revokedAt" = now() WHERE "revokedAt" IS NULL;` and `UPDATE public."WorkspaceInvite" SET "expiresAt" = now() WHERE "usedByUserId" IS NULL;` | Machines already enrolled keep working. Anyone holding an unused key or invite must be sent a new one |
| `ALTCHA_HMAC_KEY` | cadre-api (registration proof-of-work) | `openssl rand -hex 32` → `.env`; `docker compose up -d cadre-api` | Challenges issued in the last few minutes fail; a registering user retries. Nothing else |
| `TURN_SECRET` | cadre-relay mints TURN credentials; coturn verifies them (`--static-auth-secret`) | `openssl rand -hex 32` → `.env`; `docker compose up -d cadre-relay coturn` (both, together: they must match byte for byte) | Live P2P sessions using TURN drop to relayed frames and re-establish on the next ICE refresh. No user action |
| `POSTGRES_PASSWORD` | Postgres, cadre-api, cadre-relay, optional cadre-registry | Generate a URL-safe password with `openssl rand -hex 32`. Open `docker compose exec postgres psql -U cadre -d cadre` and enter it via `\password cadre` so it stays out of SQL command history. Set the same value in `.env`. Run `docker compose up -d --no-deps cadre-api cadre-relay`. Compose constructs each service's database URL from this variable. The Postgres image uses it for initial setup only, so changing the existing role is essential. Update any separately configured backup consumers. Verify HTTP 200 and Postgres up on `/ready/api` and `/ready/relay`. When deployed, run `docker compose up -d --no-deps cadre-registry` after the API is ready and verify HTTP 200 from `/registry/v1/plugins` | Brief reconnect. No user action |
| `REDIS_PASSWORD` | Redis, cadre-api and cadre-relay | Generate with `openssl rand -hex 32` and update `.env`. Compose uses the value in Redis's `--requirepass`, its health check, and both clients' connection URLs. Run `docker compose up -d redis cadre-api cadre-relay`. Check Redis is healthy, `/ready/api` reports `orgbus` up, and `/ready/relay` reports Redis up | Brief reconnect. No user action |
| `SMTP_URL` (credentials inside it) | cadre-api (verification mail) | Rotate at the mail provider, update `.env`, `docker compose up -d cadre-api` | None. Mail sent in between fails and users can re-request it |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | cadre-api, cadre-relay and optional cadre-registry when it inherits the shared S3 pair | For provider-managed storage, issue a new pair with access to the same buckets. In both cases, set the new key ID and secret in `.env`. For bundled Garage, run `docker compose up -d garage garage-init` and confirm `garage-init` exits successfully after granting the replacement key. Garage requires a new ID because it refuses to re-import an existing ID with a different secret. Run `docker compose up -d cadre-api cadre-relay`, including `cadre-registry` when it inherits the pair. Verify archive operations and any affected registry download before revoking the old provider key or deleting the old Garage key with `docker compose exec garage /garage key delete --yes <old id>` | Archive uploads in flight may retry. Previously issued signed links may need to be fetched again |
| Updater signing key (`TAURI_SIGNING_PRIVATE_KEY`, #743) | release workflow, not the relay | Follow the rotation plan in #743. A new public key can only reach installed clients inside an update signed by the *old* key, so rotation has to happen *before* the old key is revoked | If the old key leaked, users must be told to verify their next update manually, or to reinstall from the download site |
| `GRAFANA_ADMIN_PASSWORD` | the monitoring overlay's Grafana (localhost-only) | `docker compose -f docker-compose.yml -f docker-compose.monitoring.yml exec grafana grafana cli admin reset-admin-password '<new>'`, and update `.env` to match | None; operators only |
| `CADRE_BOOTSTRAP_ADMIN_PUBKEY` | cadre-api, first boot only | This is the public part of the bootstrap admin key | — |

### Clerk OAuth client

Rotate `CADRE_CLERK_CLIENT_SECRET` in the configured Clerk confidential OAuth application.
Keep the CADRE callback URL and issuer unchanged. If Clerk issues a replacement client ID
alongside the secret, update `CADRE_CLERK_CLIENT_ID` too. Update every API replica and recreate
each `cadre-api` with the active Compose overrides. If Clerk immediately invalidates the old
secret, sign-in may fail until the replicas have switched. Verify HTTP 200 from `/ready/api`,
then complete a new Clerk browser sign-in with a test account and check that it returns to the
same CADRE account. Revoke the compromised credential in Clerk if it is still accepted. Users
can retry an interrupted sign-in.

### Garage management credentials

For `GARAGE_RPC_SECRET`, generate a 64-character hex value with `openssl rand -hex 32`.
Set it in `.env` and in any external Garage CLI configuration. On the bundled deployment with
the `s3` profile and `CADRE_S3=true`, run `docker compose up -d garage`. For a multi-node
installation, coordinate the change to the same secret across all nodes so they can reconnect.
Confirm `docker compose exec garage /garage status` reports the expected nodes and layout.
Check an archive or registry object read.

For `GARAGE_ADMIN_TOKEN`, generate a value with `openssl rand -base64 32` and update the shared
`.env` value consumed by `garage` and `garage-init`. Recreate both with
`docker compose up -d garage garage-init` and confirm `garage-init` exits successfully.
Update other authorized admin clients that use the same token. Keep `GARAGE_RPC_SECRET` and
the S3 key pair separate from the admin token.

### Relay grant key

For deployments that enable relay-held grants, generate a new Ed25519 seed with
`openssl rand -base64 32`. Replace the configured `CADRE_RELAY_GRANT_KEY` or the contents of
`CADRE_RELAY_GRANT_KEY_FILE`, then recreate all relay replicas together with the same seed
using `docker compose up -d --no-deps --force-recreate cadre-relay`. This also works when only
the contents of a mounted file changed. Verify HTTP 200 from `/ready/relay`, daemon
reconnection and decryption of a new trusted-workspace turn
with a test reader. Update any independently verified CLI relay public-key pin.

Daemons rotate live session keys and advance active archive epochs. Older archive epochs
sealed to the former relay key need another authorized reader or recovery key. The old
private key can still decrypt material already sealed to it. See [relay-held keys](../../deploy/README.md#relay-held-keys-cadre_relay_grant_key).

### Offsite backup credentials and passphrase

For S3, issue a new backup-store key pair and update `CADRE_OFFSITE_S3_ACCESS_KEY_ID` and
`CADRE_OFFSITE_S3_SECRET_ACCESS_KEY` on the uploader and any separate fetch host that used
the revoked credentials. Keep each key scoped to its backup prefix and required operations.
For rsync over SSH, install the replacement backup identity on the destination and update
the scheduled job's SSH configuration. Verify a new upload. From the `deploy/` directory on
the fetch host, use `./backup-fetch.sh --list` and fetch the new backup with
`./backup-fetch.sh`. Verify its restore in an isolated stack. Revoke the old S3 key or remove
the old authorized SSH key once the replacement is verified.

For `CADRE_OFFSITE_PASSPHRASE_FILE`, generate a new passphrase in a protected file and update
the scheduled job and restore operator configuration. Store the new passphrase in the backup
secret store. Take a new encrypted backup and verify a fetch and isolated restore with the
new file. Retain and label the old passphrase for older backups that still need it. Rotating
the file only encrypts future uploads with the new passphrase. Treat any older ciphertext
copied with a leaked passphrase as exposed. See [scheduled off-host backups](../../deploy/README.md#scheduled-off-host-backups).

### Registry S3 key pair

When the registry uses its own credentials, create a replacement pair at the configured
S3 provider with access to the registry bucket and update both
`CADRE_REGISTRY_S3_ACCESS_KEY_ID` and `CADRE_REGISTRY_S3_SECRET_ACCESS_KEY`. For a separate
Garage key, provision it and grant it registry-bucket access before starting the registry.
The bundled `garage-init` only imports the shared `S3_*` key. If the registry inherits that
pair, follow the shared procedure in the table.

Recreate `cadre-registry` and check its Compose health status. Verify HTTP 200 from
`/registry/v1/plugins` and check that a known public plugin download follows the signed
redirect through the configured public endpoint. Revoke the old key at the provider after
consumers have switched.

After rotation, watch `cadre_auth_failures_total` settle back to its baseline and update
the status page with any user action.
