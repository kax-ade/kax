//! The structural client surface session logic codes against. Port of
//! `packages/transport/src/session-transport.ts`.
//!
//! In the TypeScript this is an interface with five optional members, and the optionality is
//! load-bearing in two different ways that a Rust trait has to keep apart:
//!
//! - `onClose?`, `sendBinary?`, `onBinary?`, `transportInfo?` are optional *so a hand-written fake
//!   is still a `SessionTransport`*. In Rust a default method body gives the same affordance
//!   without the caller having to check.
//! - `canReceiveBinary?` is optional because **absent means something different from `false`**:
//!   "read the answer off the shape". That one cannot be a defaulted `bool`, and
//!   [`can_receive_binary_frames`] is the single place the rule is written down.
//!
//! The trait is `async` only where the TypeScript returns a promise. `send` is deliberately
//! synchronous in both: a caller reporting a permission decision must not need an await point to
//! do it, and the queue behind it is unbounded for the same reason.

use std::future::Future;
use std::pin::Pin;

use kax_protocol::generated::{BinaryFrameHeader, ClientCommand};

use crate::host::{BinaryFrameMessage, Subscription};

/// Which path a transport's traffic actually takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportMode {
    /// A loopback WebSocket straight to the daemon on this machine.
    Direct,
    /// Forwarded by the relay.
    Relay,
    /// A WebRTC data channel, established through the relay's signaling.
    P2p,
}

/// What a transport says about itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransportInfo {
    /// Which path the traffic takes.
    pub mode: TransportMode,
    /// Set when the transport is pinned to the relay for IP privacy rather than by capability.
    pub relay_only: bool,
}

/// Why a transport stopped carrying traffic. Human-readable; nothing branches on it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TransportCloseInfo {
    /// The close code, where the underlying transport has one (a WebSocket always does).
    pub code: Option<u16>,
    /// What the peer said, or what this transport concluded.
    pub reason: Option<String>,
}

/// A boxed future, so the trait stays object-safe without pulling in `async-trait`.
///
/// `async-trait` would box the same future and add a proc-macro dependency; spelling the box out
/// keeps the signature honest about the allocation and keeps the crate's dependency list at the
/// size its manifest claims.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The surface session logic codes against — satisfied by [`crate::TransportClient`] today and by
/// the relay and pool clients when those crates land.
pub trait SessionTransport: Send + Sync {
    /// Open the connection.
    fn connect(&self) -> BoxFuture<'_, Result<(), crate::ClientError>>;

    /// Queue a command. Synchronous and infallible by signature; see the module docs.
    fn send(&self, command: &ClientCommand);

    /// Hand off a new chat. A relay link may still be waiting for its
    /// machine key after connect. False means the request was never queued.
    fn try_send_spawn(&self, command: &ClientCommand) -> bool {
        if !matches!(command, ClientCommand::SessionSpawn(_)) {
            return false;
        }
        self.send(command);
        true
    }

    /// Subscribe to inbound daemon events.
    fn on_event(&self, handler: crate::host::EventHandler) -> Subscription;

    /// Close the connection. Never reports through [`Self::on_close`] — see there.
    fn close(&self) -> BoxFuture<'_, ()>;

    /// The connection went away **on its own** — the peer closed it, the socket errored, or the
    /// last member of a pool dropped out. Fires at most once per connection, and **never** for a
    /// close this process asked for: `close()` is already an answer, and a transport that reported
    /// both would make "the daemon died" indistinguishable from "we hung up".
    ///
    /// Defaulted so a hand-written fake is still a `SessionTransport`, but a transport that owns a
    /// socket must have it. Without it nothing downstream can tell a live connection from a dead
    /// one: `send` keeps returning silently, the status dot stays green, and a correlator waiting
    /// on a reply sits until its own deadline and then reports a timeout for something that was
    /// never in flight.
    fn on_close(&self, handler: CloseHandler) -> Subscription {
        let _ = handler;
        Subscription::noop()
    }

    /// What this transport is.
    fn transport_info(&self) -> TransportInfo {
        TransportInfo {
            mode: TransportMode::Direct,
            relay_only: false,
        }
    }

    /// Bulk payload path. Returns `false` when the frame could not be sent — including when this
    /// transport has no binary path at all, which is what the TypeScript's absent `sendBinary?`
    /// says.
    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        let _ = (header, payload);
        false
    }

    /// Subscribe to inbound binary frames. See [`can_receive_binary_frames`] for why the presence
    /// of a *handler registry* is not the same question as whether frames can arrive.
    fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
        let _ = handler;
        None
    }

    /// Whether a session's events reach this client **only after it attaches to that session**.
    ///
    /// `false` — the default — is the loopback daemon: it broadcasts every session event to every
    /// connection, so a client that spawned a session is already receiving its stream and an
    /// `session.attach` would only replay what it has rendered already.
    ///
    /// `true` is the relay, where a session's events are broadcast to the room `session:<id>` and
    /// the *only* thing that joins that room is a `session.attach`. A client that spawns there is
    /// deaf to the session it just created until it attaches — issue #181 — and, worse, the relay
    /// silently discards the session-scoped commands it sends in the meantime.
    ///
    /// Asked of the transport rather than inferred from [`Self::transport_info`], because the
    /// question is about *delivery scoping* and `TransportMode` is about which wire the bytes take.
    /// The two agree today and there is no reason to make a correctness decision depend on that.
    fn session_events_require_attach(&self) -> bool {
        false
    }

    /// Whether a session-scoped command for `session_id` can be carried **yet**.
    ///
    /// `true` — the default — is the loopback daemon, where a command is a message on a socket and
    /// there is nothing to be ready for.
    ///
    /// The relay answers it with "do I hold a key for that session", and the difference is not a
    /// nicety: a session-scoped frame sealed under no key is *dropped by the sender*, and for
    /// `session.attach` that drop is terminal. The machine publishes a session's key grant only for a
    /// session it is serving, and the attach is the request that would make it serve one — so a
    /// session that has already ended has no grant, will never get one, and every attach to it is
    /// discarded before it reaches the wire. `refetch` cannot repair it either, because it re-fetches
    /// grants without resending what was discarded.
    ///
    /// So a caller has to be able to wait for this, and to give up. Asking the transport rather than
    /// inferring it from [`Self::session_events_require_attach`] for the reason that method gives
    /// about `transport_info`: these are different questions and they agree only by accident.
    fn session_scope_ready(&self, session_id: &str) -> bool {
        let _ = session_id;
        true
    }

    /// Whether an inbound binary frame can arrive *right now*, for a transport whose shape does
    /// not settle the question. `None` means "read it off the shape".
    ///
    /// A pool implements it because its answer depends on its members rather than on its own type:
    /// it always exposes `on_binary`, but has nothing behind it until machines whose clients can
    /// deliver have joined.
    fn can_receive_binary(&self) -> Option<bool> {
        None
    }
}

/// A close notification handler.
pub type CloseHandler = std::sync::Arc<dyn Fn(&TransportCloseInfo) + Send + Sync>;

/// An inbound-binary-frame handler.
pub type BinaryHandler = std::sync::Arc<dyn Fn(&BinaryFrameMessage) + Send + Sync>;

/// [`SessionTransport::can_receive_binary`], with the "absent means read it off the shape" rule
/// applied — the one place it is written down as code.
///
/// Exported because two callers need the same answer and they must not drift: a pool asks it of
/// every member, and a client about to send `pty.attach { binary }` asks it of its own transport. A
/// client that answers `true` here and cannot in fact deliver does not merely lose an optimisation
/// — it asks the daemon to send its terminal as bytes it will never see, so the terminal stays
/// blank.
///
/// The shape probe differs from the TypeScript's `typeof transport.onBinary === "function"` only
/// in mechanism: a defaulted trait method is always "present", so the default returns `None` from
/// `on_binary` and a transport that really can receive returns `Some`. The question asked is the
/// same one.
pub fn can_receive_binary_frames(transport: &dyn SessionTransport) -> bool {
    if let Some(answer) = transport.can_receive_binary() {
        return answer;
    }
    // Registering a handler that ignores everything is the cheapest way to ask "is there a
    // registry behind this?", and the subscription is dropped immediately, which unsubscribes it.
    transport.on_binary(std::sync::Arc::new(|_| {})).is_some()
}
