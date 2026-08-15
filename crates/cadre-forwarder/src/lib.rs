//! `cadre-forwarder` — the daemon's relay uplink and the multi-machine client pool.
//!
//! Two files are ported here, and they are the two ends of the same wire:
//!
//! | TypeScript | here |
//! |---|---|
//! | `packages/daemon/src/forwarder.ts` (`RelayForwarder`) | [`forwarder`] |
//! | `packages/transport/src/multi-machine.ts` (`MultiMachineTransport`) | [`multi_machine`] |
//!
//! # This crate sits *above* `cadre-relay-client`, and that is the whole design
//!
//! The obvious reading of "port `forwarder.ts`" is "write a relay client". It is the wrong one:
//! `cadre-relay-client` already owns connect, the `hello`/`ready` handshake, acked room join/leave,
//! frame and signal send/receive, reconnect **with room-membership replay**, and the terminal
//! `fenced`/`revoked` events — and it is fenced against the running Go relay rather than a mock.
//! What is left is everything that layer cannot see, because the relay cannot see it either:
//!
//! - **The seal.** Every command and event crosses the relay as `secretbox` ciphertext under a
//!   machine key or a per-session key. The relay stores and routes; it never reads.
//! - **Who may open it.** [`grants`] seals each key to each grantee (owner + relay sharees) with
//!   `box`, and republishes on every connect. This is the crate's most dangerous surface — see
//!   below.
//! - **Whose frame this is.** The relay overwrites `senderUserId` on every client → machine frame
//!   and strips `targetUserId`, so identity is spoof-proof *by construction*; the forwarder demuxes
//!   per user into `relay:<machineId>:<userId>` reply contexts and addresses replies back with
//!   `targetUserId`. That is Phase 3R's multi-human model, and it is one map lookup wide.
//! - **Which session it belongs to**, which decides the key, the room and whether this daemon owns
//!   it at all.
//!
//! Nothing in the list above is expressible on the relay seam, which is exactly why the seam was
//! drawn where it is.
//!
//! # The one guard that must never be lost
//!
//! `forwarder.ts:445` reads
//!
//! ```text
//! const granteeCurve = convertPublicKey(granteePublicKey);
//! if (!granteeCurve) return;
//! ```
//!
//! and that two-line bail is the **low-order-key guard for the entire system**. `box_seal` takes a
//! curve25519 public key and cannot detect a hostile one — every 32-byte string is a valid
//! Montgomery u-coordinate — so the only place a small-order key is refused is on the *conversion*,
//! and the only production caller of that conversion for a remote party's key is this one. A review
//! of `cadre-crypto` in isolation reads `box_seal` as the defect; it is not, and the reason is that
//! this caller exists. [`grants::seal_key_to`] preserves it, and
//! `tests/grants.rs::a_low_order_grantee_key_is_refused_rather_than_sealed_to` is the test that
//! fails the moment it stops preserving it — verified by deleting the bail and watching it go red,
//! along with the twenty-odd other mutations recorded in the test files' headers.
//!
//! # The epoch invariant, from the other side
//!
//! `cadre-archive`'s crate docs state it: *the key that sealed a chunk must be the key wrapped at
//! `(archiveId, chunk.keyId, recipient)`*. `cadre-archive` owns the wrap; this crate owns the
//! **grant**, which is how a grantee learns the key in the first place, and it stamps the same
//! epoch:
//!
//! - A session grant carries `keyId = SessionKeyStore::key_id_of(sessionId)`, so a rotation *adds*
//!   a grant for the new epoch and leaves the grantee's existing one — which still opens the older
//!   chunks — in place. The relay's key-grant table is keyed on `keyId` for the same reason
//!   (`fixture_registry_store.go`: "a rotation accumulates here").
//! - When archiving is configured, session grants are **held back** until the epoch is known
//!   ([`forwarder::RelayForwarderOptions::defer_session_grants`]). A resumed archive claims a fresh
//!   epoch, so publishing at the default `0` would tell every grantee that the new key belongs to
//!   the epoch the *old* key sealed — a wrap that opens nothing, written over one that opened
//!   everything.
//!
//! # Re-entrancy: this crate calls back into the manager from inside its own event handler
//!
//! [`forwarder::RelayForwarder::on_daemon_event`] runs on the manager's broadcast path and calls
//! `list_session_summaries` from inside it (through [`host::ForwarderHost::list_sessions`], to
//! decide ownership and to build the registry snapshot). `cadre-daemon` is built for that — its
//! `lib.rs` names this caller — because its lock is never held across an `.await` and nothing is
//! emitted while it is held. **Nothing here may make that untrue from this side**, so
//! `on_daemon_event` is synchronous, allocates no task, and never awaits: the sealing is pure CPU
//! and [`cadre_relay_client::RelayClient::send_frame`] is a queue push. A version that spawned
//! would be no safer and would reorder a session's event stream.
//!
//! `tests/manager.rs` drives this against a real `SessionManager`, and the invariant was checked by
//! breaking the *other* side: with `cadre-daemon`'s `with_state` changed to deliver while holding
//! the lock, that test hangs and has to be killed.
//!
//! # Scope: what is deliberately absent
//!
//! - **socket.io.** Architecture §8.1 rejected carrying it into Go and the Go relay speaks raw
//!   WebSocket, so `relay-client.ts`'s socket.io specifics are not ported. Their *responsibilities*
//!   are, and they live in `cadre-relay-client`.
//! - **The WebRTC data path.** `signal` is carried in both directions
//!   ([`forwarder::RelayForwarder::send_signal`], and [`host::ForwarderHost::handle_signal`]
//!   receives one), because a signal is a relay message; the peer connection is not, because it is
//!   not — the same line `cadre-relay-client` draws. Concretely, `sendEvent`'s "if this user has an
//!   open channel the reply rides it" is absent, and its consequence is that every reply takes the
//!   relay hop. That is the **reliability floor**, not a broken path: §7.13's whole point is that
//!   the floor must carry anything the channel would have, which is why chunking below is ported
//!   and is exercised on the floor. Wiring `cadre_webrtc::WebRtcDataPath` in needs a per-path
//!   outbound queue and a synchronous openness mirror (its `send`/`is_open` are `async`, and
//!   `sendEvent` must stay synchronous — see re-entrancy above), which is a design decision rather
//!   than a transcription and is not made here.
//! - **`cadre-daemon`'s unported subsystems.** A forwarded `pty.*`, `fs.*` or `project.*` command is
//!   decrypted, attributed and dispatched exactly like any other; what happens next is the host's,
//!   and `cadre-daemon` does not answer them yet. That is a hole in the *daemon*, not in this seam,
//!   and it is visible from here only as a command with no reply.
//!
//! # Deliberate divergences from the TypeScript
//!
//! Two, both defects fixed rather than transcribed. Each is stated where it lives, and each has a
//! test that is **red against the TypeScript's own code path**:
//!
//! 1. **A reconnect re-reads the share list rather than only growing it**
//!    ([`forwarder::RelayForwarder`]'s `refresh_grantees`). `forwarder.ts`'s connect handler calls
//!    `syncShares()`, which walks the list through `admitSharee` — and that only ever *adds*.
//!    `refreshGranteesFromRelay`, the one function that prunes, is reachable only from
//!    `republishSessionKey`. So a share revoked at the relay stays a grantee, and the key for a
//!    session created *after* the revocation is sealed to the revoked user, posted to the relay,
//!    stored, and delivered to their room. Silently.
//!    *Residual gap, not closable from here*: the relay pushes `share` on grant and has no event for
//!    revocation, so a daemon that never reconnects cannot learn about one at all.
//! 2. **The pool announces one outage per outage, not one per retry**
//!    ([`multi_machine::MultiMachineTransport::add_machine`]). `multi-machine.ts` sets
//!    `everHadMember = true` before the dial it might fail, while its own comment on the flag says
//!    "re-armed by the next *successful* addMachine". The reconciler retries an unreachable machine
//!    on every store update, so the pool raises `onClose` on each one.
//!
//! # What is ported
//!
//! The uplink: challenge/verify authentication re-run per connection, the owner and share lookups,
//! `uplink.hello` (registry snapshot + capability advertisement + writer lease), `uplink.presence`
//! with its loop guard, `uplink.session.upsert`, `uplink.key.grant`; inbound frame decryption,
//! per-sender demux, the `client.hello` identity/version gate with its per-sender refusal, binary
//! frames with §7.11 reassembly; outbound sealing with the correct scope key, §7.13's oversize
//! split and the refusal that replaces an uplink-closing send; F1's writer lease, the terminal
//! fence, and `relay.viewer.left`.
//!
//! The pool: capability-filtered routing by command, session→machine attribution, the dial-failure
//! backoff, and the "last member out closes the pool" rule.

// `forbid` rather than `deny`, following the sibling crates: nothing on this seam needs to reach
// past the type system.
#![forbid(unsafe_code)]
// An undocumented public item on a wire seam is a decision nobody wrote down; a type without
// `Debug` is one an operator cannot log when an uplink misbehaves.
#![warn(missing_docs, missing_debug_implementations)]

pub mod forwarder;
pub mod grants;
pub mod host;
pub mod multi_machine;
pub mod rest;

pub use forwarder::{
    BinaryReplier, Caller, ClaimLease, LogSink, MachineIdentity,
    ForwarderError, RelayForwarder, RelayForwarderOptions, MACHINE_SCOPE_CONNECTION_PREFIX,
};
pub use grants::{seal_key_to, GrantScope, Grantees};
pub use host::{ForwarderHost, ManagerHost};
pub use multi_machine::{
    ClientFactory,
    MachineDialChange, MachineDialFailure, MultiMachineTransport, MultiMachineTransportOptions,
    DIAL_BASE_MS, DIAL_MAX_MS,
};
pub use rest::{RelayRest, RelayRestError};
