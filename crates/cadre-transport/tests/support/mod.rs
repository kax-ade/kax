//! Shared fixtures for the integration tests. Not a test target: `tests/support/` is a directory
//! module, so cargo does not compile it as its own binary.

#![allow(dead_code)] // each test binary uses a different subset

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, SessionEvent, SessionEventEvent,
    SessionInput,
};
use cadre_transport::{BinaryFrameMessage, EventHandler, ReplyContext, SessionHost, Subscription};

/// Poll until `cond` holds, or panic after `ms`.
///
/// A poll rather than a channel because that is what the TypeScript tests do and because the thing
/// being waited for is usually a side effect on a shared `Vec` rather than a value anybody returns.
pub async fn wait_for(mut cond: impl FnMut() -> bool, ms: u64, what: &str) {
    let deadline = Instant::now() + Duration::from_millis(ms);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Records what it is handed, and can broadcast events to every subscriber.
#[derive(Default)]
pub struct FakeSessionHost {
    pub received: Mutex<Vec<ClientCommand>>,
    /// The context each command arrived on, so a test can inspect `local`, `identity`,
    /// `raw_binary` and `buffered_bytes` after the fact.
    pub contexts: Mutex<Vec<Arc<ReplyContext>>>,
    pub frames: Mutex<Vec<BinaryFrameMessage>>,
    pub disconnects: Mutex<Vec<String>>,
    /// An `Arc` rather than a plain field because `SessionHost::on_event` takes `&self` and the
    /// unsubscribe closure has to outlive the borrow. The alternative — a raw pointer back into
    /// `self` — is what the first draft did, and it is `unsafe` for no gain.
    handlers: Arc<Mutex<Vec<(u64, EventHandler)>>>,
    next_id: AtomicU64,
    /// Whether this host claims an inbound binary path. `false` reproduces the shape of every host
    /// that exists today.
    binary: bool,
    /// When set, `handle_binary` echoes the frame back with `.echo` appended to its `type`.
    echo: bool,
    /// When set, a `daemon.info` is answered with this event — a way to make the server write
    /// something large to a connection that has not authenticated.
    pub info_reply: Mutex<Option<DaemonEvent>>,
}

impl FakeSessionHost {
    #[must_use]
    pub fn text_only() -> Arc<Self> {
        Arc::new(Self::default())
    }

    #[must_use]
    pub fn binary_echo() -> Arc<Self> {
        Arc::new(Self {
            binary: true,
            echo: true,
            ..Self::default()
        })
    }

    pub fn emit(&self, event: &DaemonEvent) {
        let handlers: Vec<EventHandler> = self
            .handlers
            .lock()
            .unwrap()
            .iter()
            .map(|(_, h)| Arc::clone(h))
            .collect();
        for handler in handlers {
            handler(event);
        }
    }

    #[must_use]
    pub fn received(&self) -> Vec<ClientCommand> {
        self.received.lock().unwrap().clone()
    }

    #[must_use]
    pub fn received_len(&self) -> usize {
        self.received.lock().unwrap().len()
    }

    #[must_use]
    pub fn frames_len(&self) -> usize {
        self.frames.lock().unwrap().len()
    }

    #[must_use]
    pub fn subscriber_count(&self) -> usize {
        self.handlers.lock().unwrap().len()
    }
}

impl SessionHost for FakeSessionHost {
    fn handle(&self, command: ClientCommand, ctx: &Arc<ReplyContext>) {
        if matches!(command, ClientCommand::DaemonInfoCmd(_)) {
            if let Some(reply) = self.info_reply.lock().unwrap().as_ref() {
                ctx.reply(reply);
            }
        }
        self.received.lock().unwrap().push(command);
        self.contexts.lock().unwrap().push(Arc::clone(ctx));
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.handlers.lock().unwrap().push((id, handler));
        let handlers = Arc::clone(&self.handlers);
        Subscription::new(move || {
            handlers.lock().unwrap().retain(|(each, _)| *each != id);
        })
    }

    fn on_disconnect(&self, connection_id: &str) {
        self.disconnects
            .lock()
            .unwrap()
            .push(connection_id.to_owned());
    }

    fn handles_binary(&self) -> bool {
        self.binary
    }

    fn handle_binary(&self, frame: BinaryFrameMessage, ctx: &Arc<ReplyContext>) {
        self.contexts.lock().unwrap().push(Arc::clone(ctx));
        if self.echo {
            let mut header = frame.header.clone();
            header.r#type = format!("{}.echo", header.r#type);
            ctx.reply_binary(&header, &frame.payload);
        }
        self.frames.lock().unwrap().push(frame);
    }
}

/* -------- message constructors, so a test reads as its TypeScript twin does -------- */

#[must_use]
pub fn input() -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_owned(),
        session_id: "s-1".to_owned(),
        user_id: "u-1".to_owned(),
        text: "hi".to_owned(),
        client_msg_id: "c-1".to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

#[must_use]
pub fn hello(name: &str, token: Option<&str>, version: Option<&str>) -> ClientCommand {
    ClientCommand::ClientHello(ClientHello {
        r#type: ClientHello::TYPE.to_owned(),
        user_id: "u-1".to_owned(),
        name: name.to_owned(),
        token: token.map(str::to_owned),
        protocol_version: version.map(str::to_owned),
        supported_contribution_kinds: None,
    })
}

#[must_use]
pub fn event() -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_owned(),
        session_id: "s-1".to_owned(),
        seq: 0,
        ts: "2026-06-08T10:00:00Z".to_owned(),
        request_id: None,
        event: SessionEventEvent {
            kind: EventKind::AssistantText,
            data: Some(serde_json::json!({ "text": "ok" })),
        },
    })
}

/// A `session.event` whose assistant text is `bytes` long, for filling buffers.
#[must_use]
pub fn big_event(bytes: usize) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_owned(),
        session_id: "s-1".to_owned(),
        seq: 0,
        ts: "2026-06-08T10:00:00Z".to_owned(),
        request_id: None,
        event: SessionEventEvent {
            kind: EventKind::AssistantText,
            data: Some(serde_json::json!({ "text": "x".repeat(bytes) })),
        },
    })
}
