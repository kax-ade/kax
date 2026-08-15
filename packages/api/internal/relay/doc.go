// Package relay is the Go relay's first vertical slice: the `/relay/v1` raw-WebSocket
// ingress, the room authorization lattice behind it, and frame/signal forwarding between
// clients and machine uplinks (go-services-migration architecture §9).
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
// This is one slice, not a second relay. A caller that asks for anything below gets the stated
// answer, and every one of these is a *fail-closed* answer rather than a silent success:
//
//   - **Registry events and presence.** `registry`, `presence`, `viewer.left`, `key.grant`,
//     `share`, `session.fork`, `session.rotate-key` and `org` are never emitted. They need the
//     store's write side and the projection bus of §5, neither of which exists yet. A client
//     that connects here sees no registry snapshot deltas at all; it must take one over REST.
//   - **`uplink` messages.** A machine may send them and they are dropped, because every one
//     of them is a *write* (`upsertSession`, `claimMachineFence`, `upsertKeyGrant`,
//     `setLocalViewers`) against tables this service reads read-only per §10.1. The uplink is
//     still fully usable as a *forwarding* peer: it joins `uplink:<machineId>` and exchanges
//     frames and signals.
//   - **The writer fence.** `uplink.hello`'s lease claim is part of the dropped set above, so
//     two uplinks for one machine id are both served here. The TypeScript relay remains the
//     only fence arbitrator.
//   - **Cross-node fan-out.** Rooms live in this process's memory, exactly as the TypeScript
//     raw ingress's do (protocol doc §8). One node, or a pinned client and machine. This is also
//     the bound on revocation.go's sweep: it drops the sockets *this* process holds, and another
//     node drops its own by running its own watcher.
//   - **The REST surface.** None of it. This binary serves one path.
//   - **Backpressure beyond a bounded per-connection queue.** See Conn.
//
// §4.3's revocation is **not** on that list any more: revocation.go drops the live sockets a
// bump invalidated, and the token half is auth.LifecycleFloor read straight from
// `authorization_epoch`. See revocation.go for why this relay reads the floor rather than
// accumulating it from the outbox the way `packages/relay/src/lifecycle-outbox.ts` must.
//
// # Read-only, and why the whole slice is
//
// §10.1's ownership transfer is "deploy read-only -> verify equivalence -> transfer the writer
// generation". The relay holds the writer generation for every table this package touches, so a
// write from here would be a second writer on a table group that has one. PostgresStore is
// therefore SELECT-only and is constructed over the read-only pool, following internal/identity
// -- see that package for the two independent layers that enforce it.
//
// # Why this lives in the `cadre-api` module rather than its own
//
// It is a different *service* -- its own binary, its own port, its own configuration -- but it
// is not its own *module*, and that is forced rather than chosen. Go's internal rule keys on
// the import path: `github.com/.../packages/api/internal/auth` is importable only from packages
// rooted at `github.com/.../packages/api`. A module at `packages/relay-go` could `replace` its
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
package relay
