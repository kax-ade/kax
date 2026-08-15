//! The transport seam.
//!
//! `packages/daemon/src/fs/*` imports `ReplyContext` and `BinaryFrameMessage` from
//! `@cadre/transport`. There is no `cadre-transport` crate to import from yet, and inverting the
//! dependency would be wrong anyway: the filesystem code needs two methods and a struct, and
//! naming them here keeps the port testable without a socket. When a transport crate arrives it
//! implements this trait rather than this crate depending on it.

use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};

use crate::authorizer::{CallerIdentity, FsRequester};

/// A decoded binary frame: schema-checked header, opaque payload.
#[derive(Clone, Debug, PartialEq)]
pub struct BinaryFrame {
    pub header: BinaryFrameHeader,
    pub payload: Vec<u8>,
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
}

/// The requester view of a reply context, for the authorizer.
#[must_use]
pub fn requester_of(ctx: &dyn ReplyContext) -> FsRequester {
    FsRequester {
        connection_id: ctx.connection_id().to_string(),
        identity: ctx.identity().cloned(),
    }
}
