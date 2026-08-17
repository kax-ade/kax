// Package relay is the Go relay: the `/relay/v1` raw-WebSocket ingress, the room authorization
// lattice behind it, frame/signal forwarding between clients and machine uplinks, and the registry
// a machine's uplink populates -- sessions, machine and user liveness, presence, and F1's writer
// fence (go-services-migration architecture §9).
//
// # What this is a port of
//
// `docs/relay-ws-protocol.md` is the normative wire; `packages/relay/src/live-core.ts` is the
// transport-free reference for what the wire decides, and `packages/relay/src/effective-role.ts`
// is the authorization lattice. This package was written from the document, with the two
// TypeScript files read for the behaviours the document leaves implicit -- and the places the
// document turned out to be silent or wrong are recorded in
// `docs/superpowers/notes/2026-08-15-go-relay-protocol-findings.md` rather than guessed at
// here.
//
// # Deliberately not built
//
// This is not the whole of the TypeScript relay. A caller that asks for anything below gets the
// stated answer, and every one of these is a *fail-closed* answer rather than a silent success:
//
//   - **Every REST route but the archive control plane and the machine plane.** This binary serves
//     `/relay/v1`, `/health`, the nine `/archives` routes of §6 and the ten `/machines` +
//     `/ice-servers` routes of §9, and nothing else. Both groups are here rather than in
//     `cadre-api` because spec §3 partitions the path space by prefix so a gateway can route
//     without a route table -- and the archive plane has a second reason: every chunk operation is
//     authorised against `public."MachineFence"`, this service's own table, advanced only by a
//     machine-authenticated uplink, and a service that had to ask another one "does this writer
//     still hold the lease?" would be deciding against a value that could move between the answer
//     and the write. Archive *settings* are `cadre-api`'s (§6) and are read here, never written.
//     See archive_routes.go and machines.go for the route lists and for what each deliberately
//     does not port.
//   - **`Machine.lastSeenAt`.** Read, never written: `touchMachine` is not ported. See
//     RegistryStore for why -- that column lives on the identity table, and this service's write
//     path deliberately does not reach it.
//   - **Backpressure beyond a bounded per-connection queue.** See Conn.
//
// `uplink.key.grant` used to head this list and no longer belongs on it. `public."KeyGrant"` is
// relay-owned by every test §10.1 applies -- `cadre-api` neither reads nor writes it, and the
// identity transfer does not name it -- so it joins `Session` and `MachineFence` on the registry
// side of the split. What refusing it cost was a grantee unable to decrypt an archive with nothing
// on any client to say why; what it now takes is the ownership check the reparenting escalation
// (#101) produced, applied to a third payload that names its own subject. The *archive plane* it
// belongs to is still absent: this relay stores and forwards the grant and serves none of the
// routes that read chunks.
//
// # More than one node
//
// **Redis-backed presence and cross-node fan-out** used to head the list above and no longer belong
// on it. cluster.go is the whole design and the whole argument; the two sentences worth having here
// are: room fan-out crosses over Redis pub/sub because a missed registry event is corrected by the
// next one, and **no enforcement crosses at all** -- revocation, visibility re-derivation and F1's
// writer fence are each a node-local loop over authoritative Postgres state, so each is exactly as
// durable with ten nodes as with one. Multi-node is opt-in (`CADRE_RELAY_REDIS_URL`); with it unset
// this is byte for byte the single-node relay it was, which is why nothing that was already tested
// changed.
//
// What is still missing with two nodes is listed at the end of cluster.go rather than here.
//
// **All four REST-side bridges are now emitted from this binary.** `session.fork` and
// `session.rotate-key` came with the archive plane; `share` and `share.revoked` came with the
// machine plane, which serves the routes that raise them. `org` is the one that still arrives from
// elsewhere -- `cadre-api` serves the member routes that decide it -- and orgbus.go is the carrier.
// What used to be listed here as the cost of their absence, "a daemon does not learn from this relay
// that a share changed", is answered twice over: by the route that changed it, and by sharesweep.go
// when that announcement is lost.
//
// Three more things that *were* on this list are no longer. §4.3's revocation went first: revocation.go
// drops the live sockets a bump invalidated, and the token half is auth.LifecycleFloor read
// straight from `authorization_epoch`. The registry followed: `uplink.hello` (including F1's fence
// claim), `uplink.session.upsert`, `uplink.session.removed` and `uplink.presence` are all served,
// and the events they produce -- `registry.*`, `presence`, `viewer.left`, `fenced` -- are addressed
// to the rooms that may see their subject (registry_rooms.go). Third, those rooms stopped being a
// snapshot: visibility.go re-derives every connected user's `ws:` and `share:` rooms on an interval
// and applies the difference, so a user removed from a workspace stops receiving that workspace's
// registry events without reconnecting.
//
// # Read-only where it must be, read-write where it owns the table
//
// §10.1's ownership transfer is "deploy read-only -> verify equivalence -> transfer the writer
// generation", and the transfer sends **identity** to `cadre-api` while the **registry** stays with
// the relay. So this service holds two database handles with different privileges: PostgresStore
// reads identity and the lattice through a handle with no write method at all, and
// PostgresRegistryStore writes `public."Session"`, `public."MachineFence"`, `public."KeyGrant"` and
// `public."Share"` through a separate one. dbhandles.go is the whole argument, including what the split does *not* enforce.
//
// # Why this lives in the `cadre-api` module rather than its own
//
// It is a different *service* -- its own binary, its own port, its own configuration -- but it
// is not its own *module*, and that is forced rather than chosen. Go's internal rule keys on
// the import path: `github.com/.../services/api/internal/auth` is importable only from packages
// rooted at `github.com/.../services/api`. A module at `packages/relay-go` could `replace` its
// way to the source and still not import it. The three ways out were:
//
//  1. duplicate the EdDSA verifier -- two implementations of a token rule, which is the exact
//     failure the migration exists to avoid, and which internal/auth's own package doc argues
//     against at length;
//  2. lift internal/auth into a third shared module -- a refactor of a shipped, reviewed
//     service, for the benefit of a directory name;
//  3. share the module and keep the binaries separate.
//
// (3). `cmd/cadre-api` and `cmd/cadre-relay` link nothing in common but internal/auth and
// internal/db, a module is a unit of dependency versioning rather than of deployment, and the
// two services still ship as two binaries. If the relay later grows dependencies `cadre-api`
// must not carry -- an S3 SDK for the archive plane, a Redis client for cross-node fan-out --
// that is the point to revisit it, and the split then costs a `go.mod` plus whatever
// arrangement `internal/auth` needs at that time.
//
// The Redis client has since arrived (redisbus.go), and the answer was still (3): Go links what is
// imported, and at the time `cmd/cadre-api` imported nothing from this package, so its binary
// contained no Redis code whatever `go.mod` said.
//
// **That is no longer true, and the change strengthens (3) rather than weakening it.** orgbus.go
// gave `cadre-api` a reason to import this package: the org plane's wire format and its publisher
// live here, because the format has to be *one* definition or the two binaries can disagree about
// what a `share` means. So `cadre-api` now links the Redis client, and the honest reading is that
// the two services no longer link "nothing in common but internal/auth and internal/db" -- they
// share this package's org-bus surface as well.
//
// Splitting the module would now be actively harmful rather than merely expensive: it would put the
// wire format on one side of a module boundary and one of its two speakers on the other, which is
// how two implementations of one protocol come to exist. What is still true is that `cadre-api`
// links none of the *connection plane* -- no hub, no conn, no archive, no S3 SDK -- because it
// imports the org types, the publisher, `NewRedis` and nothing else. The condition to watch for is
// unchanged and is not the dependency count: it is `cadre-api` acquiring a *conflicting* version
// constraint.
package relay
