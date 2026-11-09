//! The transport seam.
//!
//! `packages/daemon/src/fs/*` imports `ReplyContext` and `BinaryFrameMessage` from
//! `@cadre/transport`. There is no `cadre-transport` crate to import from yet, and inverting the
//! dependency would be wrong anyway: the filesystem code needs two methods and a struct, and
//! naming them here keeps the port testable without a socket. When a transport crate arrives it
//! implements this trait rather than this crate depending on it.

use bytes::Bytes;
use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};

use crate::authorizer::{CallerIdentity, FsRequester};

/// A decoded binary frame: schema-checked header, opaque payload.
///
/// `payload` is a [`Bytes`] and not a `Vec<u8>` because the transport that produces it slices its
/// receive buffer rather than copying — `cadre_transport::BinaryFrame::payload` is a `Bytes` for
/// exactly that reason, stated in its own docs — and a `Vec<u8>` here made the composition root
/// undo it with a `to_vec()` on the seam between them. That is a full copy of the whole payload, on
/// a path whose entire justification is that a 10 MiB write is not copied.
///
/// It is also the copy this crate *keeps*: [`crate::FsManager::handle_binary`] buffers every chunk
/// in a pending-write table until the transfer is whole, so the `Vec<u8>` version copied each chunk
/// a second time on the way in. Both go away by naming the type the producer already has.
///
/// The dependency this adds is `bytes`, which was already in the build through `cadre-transport`
/// and `cadre-webrtc` (both pin `1`). It does **not** make this crate depend on a transport: the
/// point of [`ReplyContext`] is that a transport implements it rather than the reverse, and `Bytes`
/// is a refcounted byte buffer, not a socket.
#[derive(Clone, Debug, PartialEq)]
pub struct BinaryFrame {
    pub header: BinaryFrameHeader,
    pub payload: Bytes,
}

/// Per-request channel + caller context for the originating connection only.
///
/// `reply` is synchronous and infallible, exactly as in the TypeScript: a transport that has gone
/// away drops the event, and the filesystem code has nothing useful to do about it. Making it
/// fallible would put an error path on every one of the forty reply sites in
/// [`crate::FsManager`], each of which would discard the error.
pub trait ReplyContext: Send + Sync {
    /// Per-socket on the direct transport, `relay:<machine>:<sender>` over the relay. Assigned by
    /// whichever transport accepted the connection, so it cannot be spoofed by a client.
    fn connection_id(&self) -> &str;

    /// What the connection asserted about who is on it. `None` on a connection that said nothing.
    fn identity(&self) -> Option<&CallerIdentity> {
        None
    }

    /// Native agent registration, never supplied by plugin parameters.
    fn agent_session(&self) -> Option<&str> {
        None
    }

    /// False once a native agent registration has ended or been rebound.
    fn invocation_active(&self) -> bool {
        true
    }

    /// Send a text event back to this caller.
    fn reply(&self, event: DaemonEvent);

    /// Can this transport carry raw bytes at all?
    ///
    /// Separate from [`ReplyContext::reply_binary`] because the answer changes the *reply*: a read
    /// over a text-only transport is refused with `no-binary-channel` up front rather than
    /// silently dropping the content. This is the `replyBinary?:` optionality of the TypeScript
    /// interface, which Rust has no direct spelling for.
    fn supports_binary(&self) -> bool {
        false
    }

    /// Send one bulk frame. Never called unless [`ReplyContext::supports_binary`] is true.
    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        let _ = (header, payload);
    }

    /// Bytes this connection has accepted but not yet handed to the network, if it can say.
    ///
    /// The pressure signal `fs.readFile` streams against: it queues the next chunk only while this
    /// is under the manager's high-water mark, so a slow consumer holds a few MiB of a read in the
    /// daemon rather than the whole file. `None` — the default — is "no signal", not zero: the read
    /// then streams without pausing and is bounded only by the per-connection read cap. The
    /// loopback WebSocket answers exactly (`cadre_transport::ReplyContext::buffered_bytes`); the
    /// relay path cannot say today.
    fn buffered_bytes(&self) -> Option<u64> {
        None
    }
}

/// The requester view of a reply context, for the authorizer.
#[must_use]
pub fn requester_of(ctx: &dyn ReplyContext) -> FsRequester {
    FsRequester {
        connection_id: ctx.connection_id().to_string(),
        identity: ctx.identity().cloned(),
    }
}
