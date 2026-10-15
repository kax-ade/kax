//! `internal/queue.ts` — the single-consumer event queue every adapter pushes into.
//!
//! # Why this is a channel and not a port of the class
//!
//! `AsyncEventQueue` is a hand-written async iterator with an item buffer and a waiter list. That
//! is what TypeScript needs because it has no channel primitive; Rust has one, and
//! `tokio::sync::mpsc::unbounded_channel` is the same object with the same semantics — push never
//! blocks, close ends the iteration, exactly one consumer.
//!
//! Unbounded is deliberate and it is the TypeScript's own choice rather than an inherited
//! accident. The producers here are a transcript poll loop and a JSON-RPC pump; both run on the
//! daemon's own runtime, and a bounded channel would make `push` an `await` that can *block the
//! pump* — i.e. a slow reader would stop the tailer from draining the file, which is precisely the
//! backpressure `PtyChannel::pause` exists to express *for bytes* and which structure events must
//! not have (a stalled normalizer loses no data, but a stalled tailer misses a rotation). What
//! bounds the queue instead is upstream: `FileTailer` caps a single read at `max_chunk_bytes`, and
//! the daemon evicts an idle mirror.
//!
//! # The one behaviour that is not free
//!
//! `AsyncEventQueue.pending` — the count of items buffered because no consumer was waiting — is
//! load-bearing: `claude_tail::adapter` resolves a *batch* of transcript lines whenever
//! `pending === 0`, which is what makes the backfill window one branch decision rather than
//! several. `tokio::sync::mpsc::UnboundedReceiver::len` gives exactly that number, so the batching
//! rule ports unchanged. It is called out because it looks like an incidental accessor and is not.

use cadre_protocol::generated::EventKind;
use serde_json::Value;

use crate::types::NormalizedEvent;

/// The producing half. Cloneable, so a session can hand one to a tailer and keep one for its own
/// status events — which is what `PtySession` does (the tail pump and the exit handler both push).
/// See [`EventSink::close_on_drop`].
#[derive(Debug)]
pub struct CloseOnDrop<T = NormalizedEvent>(EventSink<T>);

impl<T> Drop for CloseOnDrop<T> {
    fn drop(&mut self) {
        self.0.close();
    }
}

#[derive(Clone, Debug)]
pub struct EventSink<T = NormalizedEvent> {
    /// Shared and takeable, so [`EventSink::close`] can end the stream for **every** clone.
    ///
    /// A bare `UnboundedSender` would not do, and the difference was a measured hang rather than a
    /// preference: a session that keeps a sink for its own status events (`pty::PtySession` does,
    /// and hands a second clone to its approval gate) holds a live sender for as long as the session
    /// object exists — and the daemon holds that object across a `stop`, so the receiver never ends,
    /// so the agent pump the daemon waits for never finishes. Dropping clones cannot fix it: the
    /// last one is inside the thing being stopped. Found by `cadre-daemon`'s `tests/live_terminal.rs`
    /// against a real `claude`, where `stop_all` never returned.
    ///
    /// Costs one uncontended lock per event. Nothing hot goes through here — terminal *bytes* travel
    /// on `PtyChannel`, not on this queue, which carries normalized events at conversation rate.
    tx: std::sync::Arc<std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<T>>>>,
}

impl<T> EventSink<T> {
    fn with_tx<R>(&self, f: impl FnOnce(Option<&tokio::sync::mpsc::UnboundedSender<T>>) -> R) -> R {
        let guard = self
            .tx
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        f(guard.as_ref())
    }

    /// End the stream for every clone of this sink, now.
    ///
    /// **Idempotent, and it must be called after the session's last event rather than before.** The
    /// `pty` adapter emits its `exited` status and *then* closes; closing first would swallow the
    /// one event that says how the session ended.
    pub fn close(&self) {
        self.tx
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }

    /// A guard that [`close`](Self::close)s this sink's stream when it is dropped.
    ///
    /// For a session that must keep a sink of its own to push through (its methods emit events), and
    /// so would otherwise hold its stream open for as long as it lives. The daemon holds a session
    /// until that stream ends, so the stream has to end with the *transport*: give this guard to
    /// the transport's handlers, which are dropped when the host goes.
    #[must_use]
    pub fn close_on_drop(&self) -> CloseOnDrop<T> {
        CloseOnDrop(Self {
            tx: std::sync::Arc::clone(&self.tx),
        })
    }

    /// Push an item. Silent when the consumer is gone, matching `AsyncEventQueue.push`'s
    /// `if (this.closed) return`: a session that has ended still has in-flight producers (a poll
    /// loop mid-`await`, a child's exit handler), and turning each of those into an error would
    /// make every teardown log a failure that is the ordinary path.
    pub fn push(&self, item: T) {
        self.with_tx(|tx| {
            if let Some(tx) = tx {
                let _ = tx.send(item);
            }
        });
    }

    /// True once every receiver has been dropped. Lets a pump stop reading a file whose events
    /// nobody will see, instead of discovering it one item at a time.
    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.with_tx(|tx| tx.is_none_or(tokio::sync::mpsc::UnboundedSender::is_closed))
    }
}

impl EventSink<NormalizedEvent> {
    /// `push({ kind, data })` with the `serde_json::json!` noise moved off the call site.
    pub fn emit(&self, kind: EventKind, data: Value) {
        self.push(NormalizedEvent::new(kind, data));
    }
}

/// The consuming half of a session's normalized log.
///
/// Not a `Stream` implementation by inheritance: [`Events::into_stream`] is offered for callers
/// that compose several sessions, and `recv` is offered for the ones that do not — the same split
/// the `Events` of `crates/cadre-claude-sdk` (deleted in #1182) settled on.
#[derive(Debug)]
pub struct Events<T = NormalizedEvent> {
    rx: tokio::sync::mpsc::UnboundedReceiver<T>,
}

impl<T> Events<T> {
    /// The next event, or `None` once every sink is dropped and the buffer is drained.
    pub async fn recv(&mut self) -> Option<T> {
        self.rx.recv().await
    }

    /// Take whatever is already buffered without waiting. `None` means "nothing right now",
    /// which is *not* the same as closed.
    pub fn try_recv(&mut self) -> Option<T> {
        self.rx.try_recv().ok()
    }

    /// Items buffered because the consumer was not waiting — `AsyncEventQueue.pending`.
    ///
    /// See the module header: `claude_tail` batches its branch resolution on `pending == 0`.
    #[must_use]
    pub fn pending(&self) -> usize {
        self.rx.len()
    }

    /// For callers that want a `Stream` (several sessions merged, `StreamExt` combinators).
    #[must_use]
    pub fn into_stream(self) -> tokio_stream::wrappers::UnboundedReceiverStream<T>
    where
        T: 'static,
    {
        tokio_stream::wrappers::UnboundedReceiverStream::new(self.rx)
    }
}

/// A fresh queue. The sink is cloneable; the events end when the last clone is dropped.
#[must_use]
pub fn channel<T>() -> (EventSink<T>, Events<T>) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    (
        EventSink {
            tx: std::sync::Arc::new(std::sync::Mutex::new(Some(tx))),
        },
        Events { rx },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pending_counts_what_the_consumer_has_not_taken() {
        // The property `claude_tail`'s batching depends on. Asserted here rather than only there,
        // because a change to this module is where it would silently stop being true.
        let (sink, mut events) = channel::<u32>();
        sink.push(1);
        sink.push(2);
        assert_eq!(events.pending(), 2);
        assert_eq!(events.recv().await, Some(1));
        assert_eq!(events.pending(), 1);
        assert_eq!(events.recv().await, Some(2));
        assert_eq!(events.pending(), 0);
    }

    #[tokio::test]
    async fn dropping_every_sink_ends_the_stream_after_the_buffer_drains() {
        let (sink, mut events) = channel::<u32>();
        sink.push(7);
        drop(sink);
        // Buffered items survive the close: `AsyncEventQueue.close` resolves waiters but does not
        // discard `items`, and a session that pushed a final `status: exited` before closing must
        // not lose it.
        assert_eq!(events.recv().await, Some(7));
        assert_eq!(events.recv().await, None);
    }

    #[tokio::test]
    async fn a_push_after_close_is_silent_rather_than_an_error() {
        let (sink, events) = channel::<u32>();
        drop(events);
        sink.push(1);
        assert!(sink.is_closed());
    }
}
