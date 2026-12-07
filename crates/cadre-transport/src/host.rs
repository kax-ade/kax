//! The seam between a transport and whatever is hosting sessions. Port of
//! `packages/transport/src/host.ts`.
//!
//! Two things live here and the daemon leans on both: [`ReplyContext`], the per-request reply
//! channel, and [`SessionHost`], the surface a transport calls into.
//!
//! # `ReplyContext` is shared and mutated, and that is the contract
//!
//! In the TypeScript, `ctx` is **one object per connection**, created before the first frame is
//! read and handed to `host.handle` on every command. `server.ts:189` writes `ctx.identity` when a
//! `client.hello` arrives, and the daemon reads it off a `ctx` it captured from some *earlier*
//! command — that is how a connection that attached anonymously and introduced itself afterwards
//! gets the right name into everybody's roster.
//!
//! A Rust port that passed `ReplyContext` by value would break exactly that: the daemon's copy
//! would keep the identity the connection had when the copy was taken. So it is an
//! `Arc<ReplyContext>` with the identity behind a `Mutex`, handed to the host by reference and
//! cloneable into whatever the host wants to keep. The lock is held for a single field read or
//! write and never across an await; the alternative (an `ArcSwap`) would add a dependency to
//! avoid a contended-for-nanoseconds mutex on a per-connection object.
//!
//! # Everything optional in the TypeScript is optional here, deliberately
//!
//! `replyBinary?`, `rawBinary?`, `bufferedBytes?` and `local?` are all optional properties whose
//! **absence carries meaning**, and each absence means the restrictive thing:
//!
//! - `local` absent means *not local*. Every relay and WebRTC reply channel leaves it undefined,
//!   so a transport added later is refused a locality-gated capability by omission rather than
//!   admitted by it. Modelled as a plain `bool` that defaults to `false`, because there is no
//!   third state: `undefined` and `false` are the same answer to "did **this server** verify the
//!   peer is on this machine".
//! - `rawBinary` absent means "the binary path exists but re-encodes" (both relay paths base64
//!   the payload inside a sealed envelope). Also a plain `bool`, same reasoning.
//! - `replyBinary` absent means *no binary path at all*, which is a different statement from "the
//!   send failed" — hence [`ReplyChannel::supports_binary`] rather than a `reply_binary` that
//!   returns `false` for both.
//! - `bufferedBytes` absent means "this channel cannot say", which is not the same as zero — a
//!   caller reading zero would conclude the subscriber is keeping up. Hence `Option<u64>`.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{BinaryFrameHeader, ClientCommand, DaemonEvent};

/// Identity a connection asserts via `client.hello`. Unauthenticated in Phase 3a.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallerIdentity {
    /// The id the connection claims. Unverified on this transport; the relay stamps its own.
    pub user_id: String,
    /// The display name the connection claims.
    pub name: String,
}

/// A decoded binary frame: schema-checked header, opaque payload.
pub type BinaryFrameMessage = crate::binary_frame::BinaryFrame;

/// The transport-specific half of a [`ReplyContext`]: how bytes actually leave.
///
/// A trait rather than a set of boxed closures because the three answers below are *properties of
/// the transport*, constant for its lifetime, and a closure per property would let a caller build
/// a context that claims `raw_binary` while its `reply_binary` base64s — an inconsistency the
/// TypeScript's object literal permits and this does not.
pub trait ReplyChannel: Send + Sync {
    /// Send an event to this one caller. Infallible by signature, as `reply(event): void` is:
    /// a send that cannot be delivered is a closed connection, which the host learns from
    /// [`SessionHost::on_disconnect`] rather than from a return value it would have to thread
    /// through every call site.
    fn reply(&self, event: &DaemonEvent);

    /// Whether this channel has a binary path at all. `false` mirrors `replyBinary` being
    /// `undefined`, and a host that wants bytes must check rather than assume.
    fn supports_binary(&self) -> bool {
        false
    }

    /// Send a bulk payload back to this caller. Only meaningful when [`Self::supports_binary`].
    fn reply_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
        let _ = (header, payload);
    }

    /// True when [`Self::reply_binary`] puts the payload on the wire **as bytes**.
    ///
    /// `false` means it exists but re-encodes: both relay paths wrap a binary frame in an
    /// envelope whose payload is base64 inside a sealed frame, because the ciphertext field is a
    /// string. So a host choosing between a byte path and a text path for the *same* content
    /// gains nothing by choosing bytes there — it pays for a second wrapper around the same
    /// base64. `pty.output` reads this to decide, which is why the flag is a statement about the
    /// encoding rather than about the presence of the method.
    fn raw_binary(&self) -> bool {
        false
    }

    /// Bytes this reply channel has accepted but not yet handed to the network, if it can say.
    ///
    /// The one thing a fan-out over a byte stream cannot do without: [`Self::reply`] returns
    /// nothing, so a subscriber on a slow link is indistinguishable from a fast one until the
    /// process runs out of memory. A WebSocket answers this exactly; a channel that cannot leaves
    /// it `None`, and a caller then has no pressure signal and must bound itself some other way.
    fn buffered_bytes(&self) -> Option<u64> {
        None
    }
}

/// Per-request channel + caller context for the originating connection only.
pub struct ReplyContext {
    connection_id: String,
    local: bool,
    identity: Mutex<Option<CallerIdentity>>,
    supported_contribution_kinds: Mutex<Option<Vec<String>>>,
    channel: Arc<dyn ReplyChannel>,
}

impl std::fmt::Debug for ReplyContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplyContext")
            .field("connection_id", &self.connection_id)
            .field("local", &self.local)
            .field("identity", &self.identity())
            .field("raw_binary", &self.channel.raw_binary())
            .finish_non_exhaustive()
    }
}

impl ReplyContext {
    /// Build a context. `local` must be what **this server measured** from the accepted socket,
    /// never what the caller claimed — see [`Self::local`].
    #[must_use]
    pub fn new(connection_id: String, local: bool, channel: Arc<dyn ReplyChannel>) -> Self {
        Self {
            connection_id,
            local,
            identity: Mutex::new(None),
            supported_contribution_kinds: Mutex::new(None),
            channel,
        }
    }

    /// Stable id for the originating connection (socket), for presence/attachment tracking.
    #[must_use]
    pub fn connection_id(&self) -> &str {
        &self.connection_id
    }

    /// True when **this server** verified the peer is on this machine — not when the caller said so.
    ///
    /// Locality and role are independent facts and neither implies the other. A relay principal
    /// can authenticate as the owner of a machine, so "owns the machine" is not an answer to "is
    /// this connection on the machine"; and a loopback socket says nothing about who is behind it.
    /// A capability that needs both (a plain shell terminal) has to consult both, which it can only
    /// do if they are carried separately.
    #[must_use]
    pub fn local(&self) -> bool {
        self.local
    }

    /// Identity asserted via `client.hello`, if the connection has sent one.
    #[must_use]
    pub fn identity(&self) -> Option<CallerIdentity> {
        self.identity
            .lock()
            .expect("ReplyContext identity mutex poisoned")
            .clone()
    }

    /// Transport owns socket->identity; the daemon reads it off the context.
    ///
    /// Called by the server on every accepted `client.hello`, including a repeat one — a rename
    /// has to land here or the host keeps answering with the old name.
    pub fn set_identity(&self, identity: CallerIdentity) {
        *self
            .identity
            .lock()
            .expect("ReplyContext identity mutex poisoned") = Some(identity);
    }

    /// Plugin contribution `kind` values advertised by this connection's `client.hello`, if any
    /// (#1122). `None` means the peer did not declare a list (legacy / unrestricted).
    #[must_use]
    pub fn supported_contribution_kinds(&self) -> Option<Vec<String>> {
        self.supported_contribution_kinds
            .lock()
            .expect("ReplyContext contribution kinds mutex poisoned")
            .clone()
    }

    /// Record the plugin contribution `kind` values this connection advertised in `client.hello`
    /// (#1122).
    pub fn set_supported_contribution_kinds(&self, kinds: Option<Vec<String>>) {
        *self
            .supported_contribution_kinds
            .lock()
            .expect("ReplyContext contribution kinds mutex poisoned") = kinds;
    }

    /// Send an event to this one caller, filtering `machine.plugins.result` for peers that
    /// advertised a narrower `supportedContributionKinds` set in `client.hello` (#1122).
    pub fn reply(&self, event: &DaemonEvent) {
        if let DaemonEvent::MachinePluginsResult(roster) = event {
            if let Some(kinds) = self.supported_contribution_kinds() {
                if cadre_protocol::plugin_roster::roster_needs_filtering(roster, &kinds) {
                    let mut filtered = roster.clone();
                    cadre_protocol::plugin_roster::filter_roster_for_peer(&mut filtered, &kinds);
                    self.channel
                        .reply(&DaemonEvent::MachinePluginsResult(filtered));
                    return;
                }
            }
        }
        self.channel.reply(event);
    }

    /// See [`ReplyChannel::supports_binary`].
    #[must_use]
    pub fn supports_binary(&self) -> bool {
        self.channel.supports_binary()
    }

    /// See [`ReplyChannel::reply_binary`]. A no-op when the channel has no binary path, which is
    /// the same thing `ctx.replyBinary?.(...)` does.
    pub fn reply_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
        if self.channel.supports_binary() {
            self.channel.reply_binary(header, payload);
        }
    }

    /// See [`ReplyChannel::raw_binary`].
    #[must_use]
    pub fn raw_binary(&self) -> bool {
        self.channel.raw_binary()
    }

    /// See [`ReplyChannel::buffered_bytes`].
    #[must_use]
    pub fn buffered_bytes(&self) -> Option<u64> {
        self.channel.buffered_bytes()
    }
}

/// What a caller gets back from [`SessionHost::on_event`]: the TypeScript's `() => void`
/// unsubscribe, made hard to forget.
///
/// Unsubscribing on drop rather than only on an explicit call, because the one caller that matters
/// — the connection driver — must unsubscribe on *every* exit path including a panic in the read
/// loop. A returned closure would have to be invoked from each of them, and the one that got
/// missed would leak a handler that writes to a socket nobody is reading.
pub struct Subscription(Option<Box<dyn FnOnce() + Send>>);

impl Subscription {
    /// Wrap the teardown closure.
    #[must_use]
    pub fn new(unsubscribe: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(unsubscribe)))
    }

    /// A subscription that undoes nothing — for a host whose events are not per-subscriber.
    #[must_use]
    pub fn noop() -> Self {
        Self(None)
    }

    /// Unsubscribe now rather than at end of scope. Identical to dropping it; named for the call
    /// sites that read better saying so.
    pub fn unsubscribe(self) {
        drop(self);
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(unsubscribe) = self.0.take() {
            unsubscribe();
        }
    }
}

impl std::fmt::Debug for Subscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Subscription")
            .field(&self.0.is_some())
            .finish()
    }
}

/// A host's broadcast handler. `&DaemonEvent` rather than an owned one: the server fans a single
/// event out to every connection, and cloning it per subscriber would make a transcript event cost
/// O(connections) allocations for no reader that keeps it.
pub type EventHandler = Arc<dyn Fn(&DaemonEvent) + Send + Sync>;

/// Minimal structural interface the transport server bridges (the daemon's session manager
/// satisfies it).
///
/// `Send + Sync` because one host serves every connection and each connection is its own task.
pub trait SessionHost: Send + Sync {
    /// Handle one decoded command. Synchronous, as in the TypeScript: a host that needs to await
    /// spawns, because blocking here blocks the socket's read loop and therefore every later
    /// command on the same connection — including the `request.cancel` for this one.
    fn handle(&self, command: ClientCommand, ctx: &Arc<ReplyContext>);

    /// Subscribe to the host's broadcast events. Dropping the returned [`Subscription`]
    /// unsubscribes.
    fn on_event(&self, handler: EventHandler) -> Subscription;

    /// Called when a connection closes, so the host can drop its attachments/presence.
    fn on_disconnect(&self, connection_id: &str) {
        let _ = connection_id;
    }

    /// Whether this host has an inbound bulk path at all.
    ///
    /// Mirrors `if (!host.handleBinary) return;` — including the fact that it is checked *before*
    /// the frame is decoded, so a host with no binary path costs nothing to send bytes at beyond
    /// the read itself. A default of `false` is the TypeScript's default too: nothing implements
    /// `handleBinary` today.
    fn handles_binary(&self) -> bool {
        false
    }

    /// Inbound bulk payload. Only called when [`Self::handles_binary`].
    fn handle_binary(&self, frame: BinaryFrameMessage, ctx: &Arc<ReplyContext>) {
        let _ = (frame, ctx);
    }
}
