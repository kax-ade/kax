//! The live end-to-end check: the **real** TypeScript `TransportClient` talking to the Rust
//! `TransportServer` over a loopback socket.
//!
//! Every other test in this crate has a Rust implementation on at least one end. This one has none:
//! `packages/transport/dist/index.js` drives the client, the Rust `TransportServer` drives the
//! daemon side, and the conversation covers the version gate, a text command, a broadcast event, a
//! raw binary frame with its echo, and a 4426 refusal.
//!
//! **Ignored by default**, because it needs a checkout with `node_modules` and a built
//! `packages/transport/dist` — which a git worktree does not have. Point it at one and run it:
//!
//! ```sh
//! CADRE_TS_REPO=/c/Users/you/cadre cargo test -p cadre-transport --test interop -- --ignored --nocapture
//! ```
use std::sync::Arc;

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, SessionEvent, SessionEventEvent,
};
use cadre_transport::{
    BinaryFrameMessage, EventHandler, ReplyContext, SessionHost, Subscription, TransportServer,
    TransportServerOptions,
};

/// Answers a `session.input` with a `session.event` carrying its text, and echoes binary frames —
/// the smallest host that makes both directions observable from the other side.
struct EchoHost;

impl SessionHost for EchoHost {
    fn handle(&self, command: ClientCommand, ctx: &Arc<ReplyContext>) {
        let ClientCommand::SessionInput(input) = command else {
            return;
        };
        ctx.reply(&DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            r#type: SessionEvent::TYPE.to_owned(),
            session_id: input.session_id,
            seq: 0,
            ts: "2026-06-08T10:00:00Z".to_owned(),
            request_id: None,
            event: SessionEventEvent {
                kind: EventKind::AssistantText,
                data: Some(serde_json::json!({ "text": input.text })),
            },
        }));
    }

    fn on_event(&self, _handler: EventHandler) -> Subscription {
        // Nothing broadcasts here; every reply is addressed to its own connection.
        Subscription::noop()
    }

    fn handles_binary(&self) -> bool {
        true
    }

    fn handle_binary(&self, frame: BinaryFrameMessage, ctx: &Arc<ReplyContext>) {
        let mut header = frame.header;
        header.r#type = format!("{}.echo", header.r#type);
        ctx.reply_binary(&header, &frame.payload);
    }
}

#[tokio::test]
#[ignore = "needs CADRE_TS_REPO pointing at a checkout with node_modules and a built transport dist"]
async fn the_typescript_client_talks_to_the_rust_server() {
    let Ok(repo) = std::env::var("CADRE_TS_REPO") else {
        panic!("set CADRE_TS_REPO to a checkout with node_modules and packages/transport/dist");
    };
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/ts-client-e2e.mjs");

    let server = TransportServer::new(Arc::new(EchoHost), TransportServerOptions::default());
    server.start().await.expect("binds a loopback port");
    let port = server.port();

    // `spawn_blocking`, because `Command::status` blocks and this runtime is also serving the
    // socket the child is about to connect to.
    let repo_for_child = repo.clone();
    let status = tokio::task::spawn_blocking(move || {
        cadre_process::command("node")
            .arg(&script)
            .arg(&repo_for_child)
            .arg(port.to_string())
            // Run from the transport package so `@cadre/protocol` resolves out of its
            // `node_modules`.
            .current_dir(std::path::Path::new(&repo_for_child).join("packages/transport"))
            .status()
    })
    .await
    .expect("the child ran")
    .expect("node is on PATH");

    server.stop().await;
    assert!(
        status.success(),
        "the TypeScript client reported a disagreement (see output above)"
    );
}
