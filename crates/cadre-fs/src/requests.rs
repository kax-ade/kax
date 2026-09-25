//! In-flight requests, keyed by the `requestId` that already threads through the fs commands.
//!
//! Ported from `packages/daemon/src/requests.ts`, which lives one directory above the filesystem
//! code. It is here because [`crate::FsManager`] cannot work without it and there is no
//! `cadre-daemon` crate yet; when there is one, this module moves and this crate depends on it.
//!
//! Cancellation is what the 10 s client timeout is a poor substitute for. A timeout fires on a
//! fixed schedule whether or not the answer is still wanted; it cannot tell the daemon to stop
//! working; and the reply it gave up on still arrives, against a request nobody is listening for.
//! A cancel says "I have moved on" at the moment the user moves on — a collapsed tree node, a
//! closed panel, a superseded directory expansion.
//!
//! # What `cancelled` can and cannot do here, versus Node
//!
//! Node hands an `AbortSignal` to `filehandle.readFile`, so a read in progress really stops. Rust
//! has no portable equivalent: `tokio::fs` runs the syscall on a blocking thread that cannot be
//! interrupted once it has started. So the registry carries a flag, work checks it at every await
//! point it has, and the reply is suppressed either way — which is the half of cancellation the
//! caller actually observes, and the half the TypeScript already relies on for `readdir` (which
//! takes no signal there either).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    DaemonEvent, RequestCancel, RequestCancelled, RequestCancelledOutcome,
};

use crate::reply::ReplyContext;

/// A registration. `finish()` must run on every path, cancelled or not, or the entry leaks for the
/// lifetime of the daemon.
#[derive(Clone, Debug)]
pub struct RequestHandle {
    key: String,
    flag: Arc<AtomicBool>,
    table: Arc<Mutex<HashMap<String, Entry>>>,
}

#[derive(Clone, Debug)]
struct Entry {
    flag: Arc<AtomicBool>,
    connection_id: String,
}

impl RequestHandle {
    #[must_use]
    pub fn cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// Deregister. Only removes *our own* entry: a same-id request registered after us owns the
    /// slot now, and deleting it would deregister live work.
    pub fn finish(&self) {
        let mut table = self.table.lock().unwrap();
        if table
            .get(&self.key)
            .is_some_and(|e| Arc::ptr_eq(&e.flag, &self.flag))
        {
            table.remove(&self.key);
        }
    }
}

/// NUL, which cannot appear in either a connection id or a request id.
const KEY_SEP: char = '\0';

#[derive(Default, Debug)]
pub struct RequestRegistry {
    inflight: Arc<Mutex<HashMap<String, Entry>>>,
}

impl RequestRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Keyed by connection **and** request id, never by request id alone.
    ///
    /// `requestId` is minted by the client, and nothing stops two clients — a CLI and the GUI, or
    /// two relay senders — choosing the same one. Keyed by id alone, one client's `request.cancel`,
    /// or merely its next request, would silently suppress another's live reply.
    #[must_use]
    pub fn key(connection_id: &str, request_id: &str) -> String {
        format!("{connection_id}{KEY_SEP}{request_id}")
    }

    /// Register a request.
    ///
    /// A duplicate `requestId` **from the same connection** replaces the older entry: a client that
    /// reuses one has told us the earlier request no longer matters.
    #[must_use]
    pub fn begin(&self, request_id: &str, connection_id: &str) -> RequestHandle {
        let key = Self::key(connection_id, request_id);
        let flag = Arc::new(AtomicBool::new(false));
        let mut table = self.inflight.lock().unwrap();
        if let Some(previous) = table.get(&key) {
            previous.flag.store(true, Ordering::SeqCst);
        }
        table.insert(
            key.clone(),
            Entry {
                flag: flag.clone(),
                connection_id: connection_id.to_string(),
            },
        );
        RequestHandle {
            key,
            flag,
            table: self.inflight.clone(),
        }
    }

    /// True while this connection's `requestId` is registered and not yet cancelled.
    #[must_use]
    pub fn is_active(&self, connection_id: &str, request_id: &str) -> bool {
        self.inflight
            .lock()
            .unwrap()
            .get(&Self::key(connection_id, request_id))
            .is_some_and(|e| !e.flag.load(Ordering::SeqCst))
    }

    /// Handle a `request.cancel`. Always acknowledges — including with `outcome: "unknown"` when
    /// nothing was in flight — so a caller never waits on a cancel that raced its own result.
    ///
    /// A caller can only cancel its own requests: the lookup is scoped to the connection, so a
    /// cancel naming another client's id is answered `unknown` and changes nothing.
    pub fn cancel(&self, command: &RequestCancel, ctx: &dyn ReplyContext) {
        let key = Self::key(ctx.connection_id(), &command.request_id);
        let existed = {
            let mut table = self.inflight.lock().unwrap();
            match table.remove(&key) {
                Some(entry) => {
                    entry.flag.store(true, Ordering::SeqCst);
                    true
                }
                None => false,
            }
        };
        ctx.reply(DaemonEvent::RequestCancelled(RequestCancelled {
            request_id: command.request_id.clone(),
            machine_id: command.machine_id.clone(),
            outcome: if existed {
                RequestCancelledOutcome::Cancelled
            } else {
                RequestCancelledOutcome::Unknown
            },
            reason: command.reason.clone(),
            r#type: RequestCancelled::TYPE.to_string(),
        }));
    }

    /// Abort everything a closing connection was waiting for.
    pub fn cancel_connection(&self, connection_id: &str) {
        let mut table = self.inflight.lock().unwrap();
        table.retain(|_, entry| {
            if entry.connection_id == connection_id {
                entry.flag.store(true, Ordering::SeqCst);
                false
            } else {
                true
            }
        });
    }

    /// Diagnostics and tests.
    #[must_use]
    pub fn len(&self) -> usize {
        self.inflight.lock().unwrap().len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    struct Recorder {
        connection_id: String,
        events: StdMutex<Vec<DaemonEvent>>,
    }
    impl Recorder {
        fn new(connection_id: &str) -> Self {
            Self {
                connection_id: connection_id.into(),
                events: StdMutex::new(Vec::new()),
            }
        }
        fn outcomes(&self) -> Vec<RequestCancelledOutcome> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    DaemonEvent::RequestCancelled(c) => Some(c.outcome),
                    _ => None,
                })
                .collect()
        }
    }
    impl ReplyContext for Recorder {
        fn connection_id(&self) -> &str {
            &self.connection_id
        }
        fn reply(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    fn cancel_of(request_id: &str) -> RequestCancel {
        RequestCancel {
            request_id: request_id.into(),
            machine_id: None,
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        }
    }

    #[test]
    fn a_cancel_marks_the_handle_and_is_acknowledged() {
        let registry = RequestRegistry::new();
        let ctx = Recorder::new("c1");
        let handle = registry.begin("r1", "c1");
        assert!(!handle.cancelled());
        registry.cancel(&cancel_of("r1"), &ctx);
        assert!(handle.cancelled());
        assert_eq!(ctx.outcomes(), vec![RequestCancelledOutcome::Cancelled]);
    }

    #[test]
    fn a_cancel_for_nothing_is_still_acknowledged() {
        let registry = RequestRegistry::new();
        let ctx = Recorder::new("c1");
        registry.cancel(&cancel_of("nope"), &ctx);
        assert_eq!(ctx.outcomes(), vec![RequestCancelledOutcome::Unknown]);
    }

    #[test]
    fn one_connection_cannot_cancel_anothers_request() {
        let registry = RequestRegistry::new();
        let mine = registry.begin("r1", "c1");
        let other = Recorder::new("c2");
        registry.cancel(&cancel_of("r1"), &other);
        assert!(!mine.cancelled(), "another connection cancelled my request");
        assert_eq!(other.outcomes(), vec![RequestCancelledOutcome::Unknown]);
    }

    #[test]
    fn a_reused_request_id_from_one_connection_supersedes_the_older() {
        let registry = RequestRegistry::new();
        let first = registry.begin("r1", "c1");
        let second = registry.begin("r1", "c1");
        assert!(first.cancelled());
        assert!(!second.cancelled());
        // The superseded handle must not deregister the slot the new one owns.
        first.finish();
        assert!(registry.is_active("c1", "r1"));
        second.finish();
        assert!(registry.is_empty());
    }

    #[test]
    fn a_disconnect_cancels_only_that_connections_requests() {
        let registry = RequestRegistry::new();
        let mine = registry.begin("r1", "c1");
        let theirs = registry.begin("r1", "c2");
        registry.cancel_connection("c1");
        assert!(mine.cancelled());
        assert!(!theirs.cancelled());
        assert_eq!(registry.len(), 1);
    }

    #[test]
    fn finish_is_idempotent_and_leaks_nothing() {
        let registry = RequestRegistry::new();
        let handle = registry.begin("r1", "c1");
        handle.finish();
        handle.finish();
        assert!(registry.is_empty());
    }
}
