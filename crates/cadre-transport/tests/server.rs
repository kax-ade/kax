//! `TransportServer`, driven over a real loopback socket. Port of `server.test.ts`,
//! `version-gate.test.ts` (server half) and the server half of `binary-transport.test.ts`.
//!
//! Real sockets rather than a structural fake, for the same reason the TypeScript uses real ones:
//! the properties under test are about what happens between an accepted connection and a decoded
//! frame, and a fake socket is exactly the layer that would be assumed correct.
//!
//! The one exception is [`non_loopback_peer`], which cannot be reached through a socket while the
//! server binds `127.0.0.1` — it goes through `serve_upgraded`, the documented seam.

mod support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, DaemonInfoCmd, RequestCancel,
};
use cadre_transport::{
    decode_binary_frame, decode_daemon_frame, encode_binary_frame, encode_client_command,
    is_loopback_address, serve_upgraded, SessionHost, TransportServer, TransportServerOptions,
    PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_VERSION,
};
use futures::{SinkExt, StreamExt};
use support::{event, hello, input, wait_for, FakeSessionHost};
use tokio_tungstenite::tungstenite::Message;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn started(
    host: Arc<FakeSessionHost>,
    options: TransportServerOptions,
) -> (TransportServer, u16) {
    let server = TransportServer::new(host, options);
    server.start().await.expect("binds a free loopback port");
    let port = server.port();
    (server, port)
}

async fn open(port: u16) -> Socket {
    let (socket, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}"))
        .await
        .expect("the loopback server accepts");
    socket
}

async fn send(socket: &mut Socket, command: &ClientCommand) {
    socket
        .send(Message::Text(encode_client_command(command).into()))
        .await
        .expect("sends");
}

/// Read frames until one satisfies `want`, or give up after `ms`.
async fn next_event(socket: &mut Socket, ms: u64) -> Option<DaemonEvent> {
    let read = async {
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Text(text) = message {
                if let Some(event) = decode_daemon_frame(text.as_str()) {
                    return Some(event);
                }
            }
        }
        None
    };
    tokio::time::timeout(Duration::from_millis(ms), read)
        .await
        .unwrap_or(None)
}

/// Drain until the peer closes, returning the close frame's code and reason.
async fn closed(socket: &mut Socket, ms: u64) -> Option<(u16, String)> {
    let read = async {
        let mut seen = None;
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Close(frame)) => {
                    seen = frame.map(|f| (u16::from(f.code), f.reason.to_string()));
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        seen
    };
    tokio::time::timeout(Duration::from_millis(ms), read)
        .await
        .ok()
        .flatten()
}

/// Did the peer hang up at all, whatever it said?
async fn is_closed(socket: &mut Socket, ms: u64) -> bool {
    let read = async {
        while let Some(message) = socket.next().await {
            if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    };
    tokio::time::timeout(Duration::from_millis(ms), read)
        .await
        .unwrap_or(false)
}

/* ------------------------------------------------------------------ *
 * Dispatch
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn routes_a_decoded_client_frame_to_the_host() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;

    wait_for(
        || host.received_len() == 1,
        2000,
        "the command to reach the host",
    )
    .await;
    assert_eq!(host.received(), vec![input()]);
    server.stop().await;
}

#[tokio::test]
async fn broadcasts_host_events_to_connected_clients() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    // The subscription is registered when the connection is served, which is a task the accept
    // returned before.
    wait_for(
        || host.subscriber_count() == 1,
        2000,
        "the connection to subscribe",
    )
    .await;

    host.emit(&event());

    assert_eq!(next_event(&mut socket, 2000).await, Some(event()));
    server.stop().await;
}

/// The opening hello is the handshake and the host has never seen the connection, so there is
/// nothing for it to correct. A second one is a rename, and the host caches the identity it
/// announces in presence — so that one has to reach it, or everybody else keeps seeing the old name.
#[tokio::test]
async fn hands_on_a_repeat_hello_but_not_the_opening_handshake() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, None)).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the input").await;
    assert_eq!(
        host.received(),
        vec![input()],
        "the handshake hello was consumed by the transport"
    );

    send(&mut socket, &hello("Renamed", None, None)).await;
    wait_for(|| host.received_len() == 2, 2000, "the rename").await;
    assert_eq!(host.received()[1], hello("Renamed", None, None));
    server.stop().await;
}

/// With no token required a connection may send commands *before* any hello, so the host can
/// already have cached an identity for it. That first hello is then a rename, not a handshake.
#[tokio::test]
async fn hands_on_a_first_hello_that_follows_a_dispatched_command() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the input").await;
    send(&mut socket, &hello("Latecomer", None, None)).await;
    wait_for(|| host.received_len() == 2, 2000, "the late hello").await;
    assert_eq!(host.received()[1], hello("Latecomer", None, None));
    server.stop().await;
}

#[tokio::test]
async fn drops_malformed_frames_without_crashing() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    socket.send(Message::Text("{garbage".into())).await.unwrap();
    socket
        .send(Message::Text(r#"{"type":"nope"}"#.into()))
        .await
        .unwrap();
    send(&mut socket, &input()).await;

    wait_for(|| host.received_len() == 1, 2000, "only the valid command").await;
    assert_eq!(host.received(), vec![input()]);
    server.stop().await;
}

/// The identity a hello asserts is written onto the **shared** context, so a host that captured
/// the context from an earlier command sees the new name without being handed anything.
///
/// This is the property a by-value `ReplyContext` would have silently broken.
#[tokio::test]
async fn the_identity_lands_on_the_context_an_earlier_command_already_captured() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the input").await;
    let captured = Arc::clone(&host.contexts.lock().unwrap()[0]);
    assert_eq!(
        captured.identity(),
        None,
        "nothing has introduced itself yet"
    );

    send(&mut socket, &hello("Renamed", None, None)).await;
    wait_for(
        || captured.identity().is_some(),
        2000,
        "the identity to appear on the old context",
    )
    .await;
    let identity = captured.identity().unwrap();
    assert_eq!(identity.name, "Renamed");
    assert_eq!(identity.user_id, "u-1");
    server.stop().await;
}

#[tokio::test]
async fn a_closed_connection_is_reported_to_the_host_and_unsubscribes_it() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the input").await;
    assert_eq!(host.subscriber_count(), 1);

    socket.close(None).await.unwrap();
    while socket.next().await.is_some() {}

    wait_for(
        || host.disconnects.lock().unwrap().len() == 1,
        2000,
        "the disconnect",
    )
    .await;
    assert_eq!(
        host.subscriber_count(),
        0,
        "the event subscription is dropped with the connection"
    );
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * The loopback token
 * ------------------------------------------------------------------ */

fn with_token(token: &str) -> TransportServerOptions {
    TransportServerOptions {
        require_token: Some(token.to_owned()),
        ..Default::default()
    }
}

/// **Windows only, because the *probe* is — not the property.**
///
/// The measurement below reads "a wildcard bind on this port still succeeds, therefore the server
/// took a specific address". That inference holds on Windows, where a specific bind and a wildcard
/// bind of the same port coexist. It is simply false on Linux: there `0.0.0.0` conflicts with *any*
/// specific address on the port, so the wildcard bind fails whether the server bound `127.0.0.1` or
/// `0.0.0.0` — the probe returns the same answer for the safe case and the dangerous one, which
/// makes it no measurement at all.
///
/// So this is `cfg(windows)` rather than deleted or loosened, and that costs nothing today: until
/// `crates-linux` existed this suite only ever ran on `windows-latest`, so the Linux coverage being
/// preserved here is coverage that has never run. Asserting the property portably needs a different
/// probe — binding a specific *non-loopback* address on the same port, which succeeds only if the
/// server is not on the wildcard — and that needs a non-loopback address to exist, which is not
/// true of every container. Worth doing; not worth doing inside a change about build times.
#[cfg(windows)]
#[tokio::test]
async fn binds_loopback_only() {
    // The token is a capability, not a network boundary; refusing non-loopback is what keeps the
    // daemon off the LAN in the first place, so it is asserted rather than assumed.
    let host = FakeSessionHost::text_only();
    let (server, port) = started(host, TransportServerOptions::default()).await;

    let _ = open(port).await;
    // The measurement: binding the **wildcard** on the same port must still be possible. It would
    // not be if the server had bound `0.0.0.0` itself, because two wildcard binds of one port
    // collide. So this succeeds if and only if the server's listener is on a specific address —
    // and the only specific address it ever asks for is `127.0.0.1`.
    let wildcard = tokio::net::TcpListener::bind(("0.0.0.0", port)).await;
    assert!(
        wildcard.is_ok(),
        "the wildcard bind collided, so the server is listening on more than loopback"
    );
    server.stop().await;
}

#[tokio::test]
async fn dispatches_without_a_token_when_none_is_required() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, None)).await;
    send(&mut socket, &input()).await;

    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    server.stop().await;
}

#[tokio::test]
async fn drops_commands_that_arrive_before_the_token() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token("sekrit")).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        host.received_len(),
        0,
        "unauthenticated commands are dropped in silence"
    );

    send(&mut socket, &hello("U", Some("sekrit"), None)).await;
    send(&mut socket, &input()).await;
    wait_for(
        || host.received_len() == 1,
        2000,
        "the command after the token",
    )
    .await;
    assert_eq!(host.received(), vec![input()]);
    server.stop().await;
}

#[tokio::test]
async fn answers_daemon_info_before_authentication() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token("sekrit")).await;
    let mut socket = open(port).await;

    let info = ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
        r#type: DaemonInfoCmd::TYPE.to_owned(),
    });
    send(&mut socket, &info).await;

    wait_for(|| host.received_len() == 1, 2000, "daemon.info").await;
    assert_eq!(host.received(), vec![info]);
    server.stop().await;
}

/// `daemon.info` is the *only* pre-auth command. A second read-only-looking command is not.
#[tokio::test]
async fn no_other_command_is_answered_before_authentication() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token("sekrit")).await;
    let mut socket = open(port).await;

    send(
        &mut socket,
        &ClientCommand::RequestCancel(RequestCancel {
            r#type: RequestCancel::TYPE.to_owned(),
            request_id: "r-1".to_owned(),
            machine_id: None,
            reason: None,
        }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(host.received_len(), 0);
    server.stop().await;
}

#[tokio::test]
async fn closes_a_connection_presenting_the_wrong_token() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token("sekrit")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", Some("guess"), None)).await;

    assert!(is_closed(&mut socket, 2000).await, "the server hangs up");
    assert_eq!(host.received_len(), 0);
    server.stop().await;
}

/// The real deadline is 2 s; overriding it here would mean testing a different code path, so this
/// asserts the timer exists and fires rather than re-implementing its duration.
#[tokio::test]
async fn closes_a_connection_that_never_authenticates() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(host, with_token("sekrit")).await;
    let mut socket = open(port).await;

    assert!(
        is_closed(&mut socket, 4000).await,
        "dropped after the auth deadline"
    );
    server.stop().await;
}

/// And the deadline is *cleared* by a good hello: a connection that authenticates must not be
/// dropped two seconds later.
#[tokio::test]
async fn an_authenticated_connection_outlives_the_deadline() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token("sekrit")).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("U", Some("sekrit"), None)).await;
    tokio::time::sleep(Duration::from_millis(
        cadre_transport::AUTH_DEADLINE_MS + 500,
    ))
    .await;

    send(&mut socket, &input()).await;
    wait_for(
        || host.received_len() == 1,
        2000,
        "a command after the deadline passed",
    )
    .await;
    server.stop().await;
}

/// #893: only so many connections may sit unauthenticated at once, each able to send a large frame
/// inside the deadline. Over the limit the **oldest** is dropped to admit the newcomer, so idle
/// sockets cannot lock the owner's clients out.
#[tokio::test]
async fn evicts_the_oldest_unauthenticated_connection_rather_than_refusing_a_new_one() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        max_unauthenticated_connections: Some(1),
        ..with_token("sekrit")
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut idle = open(port).await;

    // A second connection is admitted, and it is the idle first one that goes.
    let mut owner = open(port).await;
    assert!(
        is_closed(&mut idle, 1000).await,
        "the oldest waiting connection was kept"
    );
    send(&mut owner, &hello("U", Some("sekrit"), None)).await;
    send(&mut owner, &input()).await;
    wait_for(
        || host.received_len() == 1,
        2000,
        "the newcomer authenticated",
    )
    .await;

    // An authenticated connection holds no slot, so it is never evicted.
    let _waiting = open(port).await;
    let _another = open(port).await;
    send(&mut owner, &input()).await;
    wait_for(
        || host.received_len() == 2,
        2000,
        "the authenticated connection survived",
    )
    .await;
    server.stop().await;
}

/// A slot comes back when its holder goes away without authenticating, too — a wrong token or a
/// disconnect — so nothing leaks a place.
#[tokio::test]
async fn a_connection_that_leaves_unauthenticated_gives_its_slot_back() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        max_unauthenticated_connections: Some(1),
        ..with_token("sekrit")
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut wrong = open(port).await;
    send(&mut wrong, &hello("U", Some("nope"), None)).await;
    assert!(is_closed(&mut wrong, 2000).await);
    drop(open(port).await);

    let mut owner = open(port).await;
    send(&mut owner, &hello("U", Some("sekrit"), None)).await;
    send(&mut owner, &input()).await;
    wait_for(
        || host.received_len() == 1,
        2000,
        "a later connection authenticated",
    )
    .await;
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * ReplyContext.local
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn marks_a_loopback_connection_local_from_the_accepted_socket() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    assert!(host.contexts.lock().unwrap()[0].local());
    server.stop().await;
}

/// The one property the loopback bind makes unreachable through a real socket, and therefore the
/// one that has to be driven at the seam.
///
/// Without this, changing the bind address would turn a local-only capability into an open one and
/// every other test would stay green.
#[tokio::test]
async fn non_loopback_peer() {
    let host = FakeSessionHost::text_only();
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    let server_ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
        server_io,
        tokio_tungstenite::tungstenite::protocol::Role::Server,
        None,
    )
    .await;
    let serve = tokio::spawn(serve_upgraded(
        Arc::clone(&host) as Arc<dyn SessionHost>,
        Arc::new(TransportServerOptions::default()),
        server_ws,
        Some("203.0.113.7".to_owned()),
        shutdown_rx,
    ));

    let mut client_ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
        client_io,
        tokio_tungstenite::tungstenite::protocol::Role::Client,
        None,
    )
    .await;
    client_ws
        .send(Message::Text(encode_client_command(&input()).into()))
        .await
        .unwrap();

    wait_for(|| host.received_len() == 1, 2000, "the injected command").await;
    assert!(
        !host.contexts.lock().unwrap()[0].local(),
        "a documented-remote peer is not local"
    );
    client_ws.close(None).await.unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), serve).await;
}

#[test]
fn treats_an_unknown_peer_address_as_not_local() {
    // `None` is what a socket already destroyed reports. Answering "local" to "I do not know" would
    // make ignorance the permissive case.
    assert!(!is_loopback_address(None));
    assert!(!is_loopback_address(Some("")));
}

#[test]
fn accepts_every_loopback_spelling_and_no_other_address() {
    for local in [
        "127.0.0.1",
        "127.0.0.2",
        "127.255.255.254",
        "::1",
        "::ffff:127.0.0.1",
    ] {
        assert!(is_loopback_address(Some(local)), "{local}");
    }
    for remote in [
        "10.0.0.4",
        "192.168.1.9",
        "8.8.8.8",
        "::ffff:10.0.0.4",
        "fe80::1",
        "2001:db8::1",
        // `127` has to be the **first octet**, not a substring: `192.168.127.1` is a perfectly
        // ordinary machine on somebody's LAN, and a check that looked for "127" anywhere would hand
        // it a local-only capability.
        "192.168.127.1",
        "10.127.0.1",
        "127.0.0.1.example.com",
        // Not loopback however much it looks like one.
        "localhost",
        "1127.0.0.1",
        "127.0.0",
        "227.0.0.1",
        "127.0.0.999",
    ] {
        assert!(!is_loopback_address(Some(remote)), "{remote}");
    }
}

/* ------------------------------------------------------------------ *
 * The protocol version gate
 * ------------------------------------------------------------------ */

fn versioned(version: &str) -> TransportServerOptions {
    TransportServerOptions {
        protocol_version: Some(version.to_owned()),
        ..Default::default()
    }
}

#[tokio::test]
async fn accepts_a_hello_declaring_the_same_version() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), versioned("0.1.0")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, Some("0.1.0"))).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    server.stop().await;
}

#[tokio::test]
async fn accepts_a_patch_level_difference() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), versioned("0.1.0")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, Some("0.1.9"))).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    server.stop().await;
}

#[tokio::test]
async fn refuses_a_minor_difference_naming_both_versions_and_the_remedy() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), versioned("0.1.0")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, Some("0.2.0"))).await;

    let refusal = next_event(&mut socket, 2000)
        .await
        .expect("a mismatch event");
    let DaemonEvent::DaemonProtocolMismatch(mismatch) = refusal else {
        panic!("expected a protocol mismatch, got {refusal:?}")
    };
    assert_eq!(mismatch.daemon_version, "0.1.0");
    assert_eq!(mismatch.client_version, "0.2.0");
    assert!(
        mismatch.reason.contains("0.1.0") && mismatch.reason.contains("0.2.0"),
        "{}",
        mismatch.reason
    );
    assert!(
        mismatch.hint.contains("cadre daemon restart"),
        "{}",
        mismatch.hint
    );

    let (code, reason) = closed(&mut socket, 2000).await.expect("a close frame");
    assert_eq!(code, PROTOCOL_MISMATCH_CLOSE_CODE);
    assert!(
        reason.starts_with("daemon speaks protocol 0.1.0"),
        "{reason}"
    );
    assert_eq!(host.received_len(), 0);
    server.stop().await;
}

#[tokio::test]
async fn keeps_an_unversioned_hello_working() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), versioned("0.1.0")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, None)).await;
    send(&mut socket, &input()).await;
    wait_for(
        || host.received_len() == 1,
        2000,
        "the existing-client promise",
    )
    .await;
    server.stop().await;
}

#[tokio::test]
async fn can_stop_grandfathering_and_then_says_which_version_is_missing() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        protocol_version: Some("0.1.0".to_owned()),
        require_protocol_version: true,
        ..Default::default()
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, None)).await;

    let DaemonEvent::DaemonProtocolMismatch(mismatch) = next_event(&mut socket, 2000)
        .await
        .expect("a mismatch event")
    else {
        panic!("expected a protocol mismatch")
    };
    assert_eq!(mismatch.client_version, "(none declared)");
    server.stop().await;
}

/// A gate you can walk around is not a gate: with grandfathering off, saying nothing at all must
/// not be a way past it.
#[tokio::test]
async fn with_grandfathering_off_a_client_that_never_says_hello_is_not_dispatched() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        protocol_version: Some("0.1.0".to_owned()),
        require_protocol_version: true,
        ..Default::default()
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut socket = open(port).await;

    send(&mut socket, &input()).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(host.received_len(), 0);
    server.stop().await;
}

/// RFC 6455 caps the close reason at 123 **bytes**, and the client version is peer-supplied.
#[tokio::test]
async fn truncates_the_close_reason_to_123_utf8_bytes_rather_than_123_characters() {
    let host = FakeSessionHost::text_only();
    // A multi-byte version string: 40 three-byte characters is 120 bytes of version alone.
    let long = "0.2.0".to_owned() + &"→".repeat(60);
    let (server, port) = started(Arc::clone(&host), versioned("0.1.0")).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, Some(&long))).await;

    let (code, reason) = closed(&mut socket, 2000).await.expect("a close frame");
    assert_eq!(code, PROTOCOL_MISMATCH_CLOSE_CODE);
    assert!(reason.len() <= 123, "{} bytes: {reason}", reason.len());
    // Not merely short: cut on a character boundary, so the string is still valid UTF-8 — which it
    // must be, or `tungstenite` would have refused to put it on the wire at all.
    assert!(
        reason.chars().count() < reason.len(),
        "the reason really did contain multibyte text"
    );
    server.stop().await;
}

/// The version gate runs after the token check so a caller without the capability learns nothing
/// at all, not even which versions we speak.
#[tokio::test]
async fn checks_the_token_before_the_version() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        require_token: Some("sekrit".to_owned()),
        protocol_version: Some("0.1.0".to_owned()),
        ..Default::default()
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", Some("guess"), Some("9.9.9"))).await;

    let (code, _) = closed(&mut socket, 2000)
        .await
        .unwrap_or((1000, String::new()));
    assert_ne!(
        code, PROTOCOL_MISMATCH_CLOSE_CODE,
        "a bad token must not disclose the version gate"
    );
    server.stop().await;
}

#[tokio::test]
async fn defaults_to_the_shipped_protocol_version() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;

    send(&mut socket, &hello("U", None, Some("9.9.9"))).await;

    let DaemonEvent::DaemonProtocolMismatch(mismatch) = next_event(&mut socket, 2000)
        .await
        .expect("a mismatch event")
    else {
        panic!("expected a protocol mismatch")
    };
    assert_eq!(mismatch.daemon_version, PROTOCOL_VERSION);
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * Binary frames
 * ------------------------------------------------------------------ */

fn header() -> BinaryFrameHeader {
    BinaryFrameHeader {
        r#type: "fs.readFile.chunk".to_owned(),
        request_id: "r-1".to_owned(),
        seq: Some(0),
        r#final: Some(true),
        machine_id: None,
        session_id: None,
        content_type: None,
        error: None,
        cols: None,
        rows: None,
        truncated: None,
    }
}

#[tokio::test]
async fn round_trips_a_binary_payload_byte_for_byte_in_both_directions() {
    let host = FakeSessionHost::binary_echo();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("u", None, None)).await;

    let payload: Vec<u8> = (0..4096u32).map(|i| ((i * 31) % 256) as u8).collect();
    socket
        .send(Message::Binary(
            encode_binary_frame(&header(), &payload).unwrap().into(),
        ))
        .await
        .unwrap();

    let echo = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Binary(bytes) = message {
                return decode_binary_frame(bytes);
            }
        }
        None
    })
    .await
    .expect("an echo within 3s")
    .expect("a decodable binary frame");

    assert_eq!(echo.header.r#type, "fs.readFile.chunk.echo");
    assert_eq!(echo.header.request_id, "r-1");
    assert_eq!(echo.payload.as_ref(), payload.as_slice());
    {
        let inbound = host.frames.lock().unwrap();
        assert_eq!(inbound[0].header, header());
        assert_eq!(inbound[0].payload.as_ref(), payload.as_slice());
    }
    server.stop().await;
}

#[tokio::test]
async fn leaves_text_frames_exactly_as_they_were() {
    let host = FakeSessionHost::binary_echo();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("u", None, None)).await;

    send(&mut socket, &input()).await;

    wait_for(|| host.received_len() == 1, 3000, "the text command").await;
    assert_eq!(host.received(), vec![input()]);
    assert_eq!(host.frames_len(), 0);
    server.stop().await;
}

#[tokio::test]
async fn drops_a_binary_frame_for_a_host_with_no_binary_path() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("u", None, None)).await;

    socket
        .send(Message::Binary(
            encode_binary_frame(&header(), &[1, 2, 3]).unwrap().into(),
        ))
        .await
        .unwrap();
    send(
        &mut socket,
        &ClientCommand::SessionList(cadre_protocol::generated::SessionList {
            r#type: cadre_protocol::generated::SessionList::TYPE.to_owned(),
        }),
    )
    .await;

    wait_for(
        || host.received_len() == 1,
        3000,
        "the text command after the dropped bytes",
    )
    .await;
    assert_eq!(host.frames_len(), 0);
    server.stop().await;
}

#[tokio::test]
async fn drops_a_binary_frame_from_a_connection_that_has_not_authenticated() {
    let host = FakeSessionHost::binary_echo();
    let (server, port) = started(Arc::clone(&host), with_token("secret")).await;
    let mut socket = open(port).await;

    socket
        .send(Message::Binary(
            encode_binary_frame(&header(), &[1, 2, 3]).unwrap().into(),
        ))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(host.frames_len(), 0);

    send(&mut socket, &hello("u", Some("secret"), None)).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    socket
        .send(Message::Binary(
            encode_binary_frame(&header(), &[1, 2, 3]).unwrap().into(),
        ))
        .await
        .unwrap();
    wait_for(|| host.frames_len() == 1, 3000, "the authenticated frame").await;
    server.stop().await;
}

/// What the direct WebSocket tells a host about its own reply channel.
#[tokio::test]
async fn declares_its_binary_path_raw_and_reports_what_it_has_queued() {
    let host = FakeSessionHost::binary_echo();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("u", None, None)).await;
    socket
        .send(Message::Binary(
            encode_binary_frame(&header(), &[1, 2, 3]).unwrap().into(),
        ))
        .await
        .unwrap();

    wait_for(
        || !host.contexts.lock().unwrap().is_empty(),
        3000,
        "a context",
    )
    .await;
    let ctx = Arc::clone(&host.contexts.lock().unwrap()[0]);
    // A host with content it could send either way (a terminal's bytes) reads this to decide. The
    // relay's `reply_binary` exists too but re-encodes as base64 inside the sealed envelope, so
    // presence of the method is not the question — this flag is.
    assert!(ctx.raw_binary());
    assert!(ctx.supports_binary());
    // A drained loopback socket reports zero; the contract is that it answers a number at all.
    assert!(ctx.buffered_bytes().is_some());
    server.stop().await;
}

/// The counter is not decorative: a reply queued while nothing is draining is visible as
/// backpressure, and returns to zero once it is written.
#[tokio::test]
async fn buffered_bytes_rises_with_a_queued_reply_and_falls_when_it_is_written() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let mut socket = open(port).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    let ctx = Arc::clone(&host.contexts.lock().unwrap()[0]);

    let peak = Arc::new(AtomicUsize::new(0));
    // Queue a burst from this thread; the connection task drains it concurrently, so the peak is
    // sampled rather than asserted at one instant.
    for _ in 0..64 {
        ctx.reply(&event());
        let now = ctx.buffered_bytes().unwrap() as usize;
        peak.fetch_max(now, Ordering::Relaxed);
    }
    assert!(
        peak.load(Ordering::Relaxed) > 0,
        "a queued reply must be visible as buffered"
    );

    // Drain the socket, then the counter must come back to zero.
    let drained = tokio::time::timeout(Duration::from_secs(3), async {
        let mut seen = 0;
        while seen < 64 {
            match socket.next().await {
                Some(Ok(Message::Text(_))) => seen += 1,
                Some(Ok(_)) => {}
                _ => break,
            }
        }
        seen
    })
    .await
    .unwrap_or(0);
    assert_eq!(drained, 64);
    wait_for(
        || ctx.buffered_bytes() == Some(0),
        2000,
        "the counter to return to zero",
    )
    .await;
    server.stop().await;
}

/// `stop()` must not be blockable by a peer that opens a TCP connection and never speaks.
///
/// The connection task holds a clone of the sender `stop()` waits to see dropped, and
/// `accept_async` waits for HTTP headers with no deadline of its own — so before the handshake
/// raced shutdown, one silent client held the daemon's listener open for as long as it liked. `ws`
/// has no equivalent hazard: `wss.close()` destroys sockets still in the upgrade.
#[tokio::test]
async fn stop_is_not_held_hostage_by_a_peer_that_never_completes_the_upgrade() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;

    // A raw TCP connection that sends nothing at all — not even a request line.
    let squatter = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connects");
    // Give the server time to accept it and enter the handshake.
    tokio::time::sleep(Duration::from_millis(100)).await;

    let started_at = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(5), server.stop())
        .await
        .expect("stop() must not wait on a handshake the peer will never finish");
    assert!(
        started_at.elapsed() < Duration::from_secs(2),
        "{:?}",
        started_at.elapsed()
    );
    drop(squatter);
}

/// #1122 / #1067 §3.2 option 1: a client that advertises a narrower `supportedContributionKinds`
/// list in `client.hello` loses only packages using unknown kinds (reported as `unreadable` with
/// `unknown-contribution`) on both direct replies and broadcasts, while a newer client on the same
/// daemon still receives the complete roster.
#[tokio::test]
async fn filters_plugin_roster_per_peer_capabilities_for_replies_and_broadcasts() {
    let scope = serde_json::json!({ "min": "project", "max": "session" });
    let roster: DaemonEvent = serde_json::from_value(serde_json::json!({
        "type": "machine.plugins.result",
        "machineId": "m-local",
        "revision": 2,
        "requestId": "req-1",
        "plugins": [
            {
                "manifest": {
                    "id": "cadre.editor-only",
                    "name": "Editor Only",
                    "version": "1.0.0",
                    "engines": { "cadre": ">=0.2.0" },
                    "permissions": [],
                    "contributions": [{
                        "kind": "editor",
                        "id": "ed",
                        "title": "Editor",
                        "scope": scope,
                        "entry": "frame/ed.html"
                    }]
                },
                "enabled": true,
                "source": "bundled"
            },
            {
                "manifest": {
                    "id": "cadre.git-panel",
                    "name": "Git Panel",
                    "version": "1.0.0",
                    "engines": { "cadre": ">=0.2.0" },
                    "permissions": ["panel"],
                    "contributions": [{
                        "kind": "panelView",
                        "id": "commit",
                        "title": "Commit",
                        "scope": scope,
                        "entry": "frame/commit.html"
                    }]
                },
                "enabled": true,
                "source": "bundled"
            }
        ]
    }))
    .expect("valid MachinePluginsResult");

    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;

    let mut old_socket = open(port).await;
    let mut new_socket = open(port).await;

    send(
        &mut old_socket,
        &ClientCommand::ClientHello(cadre_protocol::generated::ClientHello {
            r#type: cadre_protocol::generated::ClientHello::TYPE.to_owned(),
            user_id: "u-old".to_owned(),
            name: "Old".to_owned(),
            token: None,
            protocol_version: Some(PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                ["editor", "widget", "theme", "service"]
                    .into_iter()
                    .map(str::to_owned)
                    .collect(),
            ),
        }),
    )
    .await;
    send(
        &mut new_socket,
        &ClientCommand::ClientHello(cadre_protocol::generated::ClientHello {
            r#type: cadre_protocol::generated::ClientHello::TYPE.to_owned(),
            user_id: "u-new".to_owned(),
            name: "New".to_owned(),
            token: None,
            protocol_version: Some(PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                cadre_protocol::plugin_roster::all_contribution_kinds(),
            ),
        }),
    )
    .await;

    // Trigger a command from each socket so the host captures both `ReplyContext`s.
    send(&mut old_socket, &input()).await;
    send(&mut new_socket, &input()).await;
    wait_for(
        || host.contexts.lock().unwrap().len() == 2,
        3000,
        "both contexts",
    )
    .await;

    let contexts = host.contexts.lock().unwrap().clone();
    let old_ctx = contexts
        .iter()
        .find(|c| c.identity().as_ref().map(|i| i.user_id.as_str()) == Some("u-old"))
        .expect("old context");
    let new_ctx = contexts
        .iter()
        .find(|c| c.identity().as_ref().map(|i| i.user_id.as_str()) == Some("u-new"))
        .expect("new context");

    // 1. Direct reply path (`ctx.reply`).
    old_ctx.reply(&roster);
    new_ctx.reply(&roster);

    let Some(DaemonEvent::MachinePluginsResult(old_reply)) =
        next_event(&mut old_socket, 3000).await
    else {
        panic!("expected MachinePluginsResult for old client");
    };
    assert_eq!(old_reply.plugins.len(), 1);
    assert_eq!(old_reply.plugins[0].manifest.id, "cadre.editor-only");
    let unreadable = old_reply.unreadable.expect("unreadable populated");
    assert_eq!(unreadable.len(), 1);
    assert_eq!(unreadable[0].plugin_id.as_deref(), Some("cadre.git-panel"));
    assert_eq!(unreadable[0].name.as_deref(), Some("Git Panel"));
    assert_eq!(
        unreadable[0].reason,
        cadre_protocol::generated::PluginUnreadableReason::UnknownContribution
    );

    let Some(DaemonEvent::MachinePluginsResult(new_reply)) =
        next_event(&mut new_socket, 3000).await
    else {
        panic!("expected MachinePluginsResult for new client");
    };
    assert_eq!(new_reply.plugins.len(), 2);
    assert_eq!(new_reply.unreadable, None);

    // 2. Unsolicited broadcast path (`host.emit` -> `subscribe`).
    host.emit(&roster);

    let Some(DaemonEvent::MachinePluginsResult(old_bcast)) =
        next_event(&mut old_socket, 3000).await
    else {
        panic!("expected broadcast MachinePluginsResult for old client");
    };
    assert_eq!(old_bcast.plugins.len(), 1);
    assert_eq!(old_bcast.plugins[0].manifest.id, "cadre.editor-only");
    assert_eq!(
        old_bcast.unreadable.as_ref().map(Vec::len),
        Some(1),
        "broadcast must also report filtered package as unreadable"
    );

    let Some(DaemonEvent::MachinePluginsResult(new_bcast)) =
        next_event(&mut new_socket, 3000).await
    else {
        panic!("expected broadcast MachinePluginsResult for new client");
    };
    assert_eq!(new_bcast.plugins.len(), 2);
    assert_eq!(new_bcast.unreadable, None);

    server.stop().await;
}
