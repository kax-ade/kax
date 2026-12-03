//! `TransportClient`, driven against a real `TransportServer` where a peer is needed and against a
//! hand-rolled listener where the peer has to misbehave. Port of `client.test.ts` plus the client
//! half of `version-gate.test.ts` and `binary-transport.test.ts`.

mod support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};
use cadre_transport::{
    encode_daemon_event, BinaryFrameMessage, ClientError, SessionHost, TransportClient,
    TransportClientOptions, TransportCloseInfo, TransportMode, TransportServer,
    TransportServerOptions, PROTOCOL_MISMATCH_CLOSE_CODE,
};
use futures::SinkExt;
use support::{event, hello, input, wait_for, FakeSessionHost};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

async fn started(host: Arc<FakeSessionHost>) -> (TransportServer, String) {
    let server = TransportServer::new(host, TransportServerOptions::default());
    server.start().await.expect("binds");
    let url = format!("ws://127.0.0.1:{}", server.port());
    (server, url)
}

fn client(url: &str) -> TransportClient {
    TransportClient::new(url, TransportClientOptions::default())
}

/// A port nothing is listening on, from the shared allocator. Not a released `127.0.0.1:0`: that
/// is an ephemeral port any outgoing connection may be given before the test uses it (#1546).
fn dead_port() -> u16 {
    cadre_test_ports::free_port()
}

#[tokio::test]
async fn reports_direct_transport_info() {
    let transport = client("ws://127.0.0.1:1").transport_info();
    assert_eq!(transport.mode, TransportMode::Direct);
    assert!(!transport.relay_only);
}

#[tokio::test]
async fn connects_and_encodes_sent_commands() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");

    client.send(&input());

    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    assert_eq!(host.received(), vec![input()]);
    client.close().await;
    server.stop().await;
}

#[tokio::test]
async fn rejects_connect_when_the_socket_errors_before_opening() {
    let port = dead_port();
    let client = client(&format!("ws://127.0.0.1:{port}"));
    let error = client.connect().await.expect_err("nothing is listening");
    assert!(matches!(error, ClientError::Connect(_)), "{error}");
    assert_eq!(error.to_string(), "websocket connection error");
}

#[tokio::test]
async fn dispatches_decoded_events_and_respects_unsubscribe() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    wait_for(
        || host.subscriber_count() == 1,
        2000,
        "the server-side subscription",
    )
    .await;

    let seen: Arc<Mutex<Vec<DaemonEvent>>> = Arc::default();
    let sink = Arc::clone(&seen);
    let subscription = client.on_event(Arc::new(move |e: &DaemonEvent| {
        sink.lock().unwrap().push(e.clone())
    }));

    host.emit(&event());
    wait_for(|| seen.lock().unwrap().len() == 1, 2000, "the event").await;
    assert_eq!(seen.lock().unwrap()[0], event());

    subscription.unsubscribe();
    host.emit(&event());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        seen.lock().unwrap().len(),
        1,
        "no second delivery after unsubscribing"
    );
    client.close().await;
    server.stop().await;
}

#[tokio::test]
async fn ignores_malformed_inbound_frames() {
    // A raw server, because a well-behaved `TransportServer` cannot be made to emit garbage.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        ws.send(Message::Text("{garbage".into())).await.unwrap();
        ws.send(Message::Text(r#"{"type":"nope"}"#.into()))
            .await
            .unwrap();
        ws.send(Message::Text(encode_daemon_event(&event()).into()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
    });

    let client = client(&format!("ws://127.0.0.1:{port}"));
    client.connect().await.expect("connects");
    let seen: Arc<Mutex<Vec<DaemonEvent>>> = Arc::default();
    let sink = Arc::clone(&seen);
    let _subscription = client.on_event(Arc::new(move |e: &DaemonEvent| {
        sink.lock().unwrap().push(e.clone())
    }));

    wait_for(
        || seen.lock().unwrap().len() == 1,
        3000,
        "the one good event",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        &[event()],
        "the two bad frames were dropped"
    );
}

/// A socket that never opens *or* errors — a firewall DROP, or a squatter that accepts TCP and
/// never upgrades — used to leave `connect()` pending forever, hanging the caller with nothing to
/// report.
#[tokio::test]
async fn rejects_when_the_socket_never_opens_or_errors() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        // Accept the TCP connection and then say nothing at all.
        let (stream, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(stream);
    });

    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions {
            connect_timeout_ms: 200,
        },
    );
    let started = Instant::now();
    let error = client
        .connect()
        .await
        .expect_err("a squatter is not a daemon");
    assert!(matches!(error, ClientError::Timeout { .. }), "{error}");
    assert!(
        error.to_string().contains("timed out after 200ms"),
        "{error}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "the deadline actually bounded the wait"
    );
}

#[tokio::test]
async fn does_not_reject_a_connection_that_opened_before_the_deadline() {
    let host = FakeSessionHost::text_only();
    let server = TransportServer::new(
        Arc::clone(&host) as Arc<dyn SessionHost>,
        TransportServerOptions::default(),
    );
    server.start().await.unwrap();
    let client = TransportClient::new(
        format!("ws://127.0.0.1:{}", server.port()),
        TransportClientOptions {
            connect_timeout_ms: 100,
        },
    );
    client.connect().await.expect("connects");

    // Outliving the deadline must not retroactively close a live socket.
    tokio::time::sleep(Duration::from_millis(250)).await;
    client.send(&input());
    wait_for(
        || host.received_len() == 1,
        2000,
        "a command sent after the deadline passed",
    )
    .await;
    client.close().await;
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * send before the socket opens
 * ------------------------------------------------------------------ */

/// The real symptom: a mount effect attached a session while the handshake was still in flight,
/// `WebSocket.send` threw `InvalidStateError`, the throw escaped the effect and React unmounted the
/// whole tree — a blank window.
#[tokio::test]
async fn delivers_the_held_commands_in_order_once_the_socket_opens() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);

    // `connect()` moves to Connecting at call time, so these two are held rather than dropped.
    let connecting = client.connect();
    client.send(&hello("U", None, None));
    client.send(&input());
    assert_eq!(
        host.received_len(),
        0,
        "nothing is delivered before the socket opens"
    );
    connecting.await.expect("connects");

    // The opening hello is consumed by the transport (it is the handshake), so only the input
    // reaches the host — and it reaches it, which is the point.
    wait_for(|| host.received_len() == 1, 2000, "the held input").await;
    assert_eq!(host.received(), vec![input()]);
    client.close().await;
    server.stop().await;
}

/// The **same client**, reconnected after the daemon came back. That is what makes this a test
/// rather than a tautology: a failed connect must clear the buffer, or the next socket — a
/// different connection to a restarted daemon — re-issues a dead session's work.
#[tokio::test]
async fn drops_held_commands_when_the_connection_fails() {
    let host = FakeSessionHost::text_only();
    // A port nothing is listening on *yet*.
    let port = dead_port();
    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions::default(),
    );

    // `connect()` moves to Connecting at call time, so the command is *held* rather than dropped —
    // which is what gives the failure something to clear.
    let connecting = client.connect();
    client.send(&input());
    connecting.await.expect_err("nothing is listening yet");

    // The daemon starts on that same port, and the same client reconnects to it.
    let server = TransportServer::new(
        Arc::clone(&host) as Arc<dyn SessionHost>,
        TransportServerOptions {
            port,
            ..Default::default()
        },
    );
    server
        .start()
        .await
        .expect("binds the port the client is still pointed at");
    client.connect().await.expect("reconnects");

    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(
        host.received_len(),
        0,
        "a dead session's work must not be re-issued"
    );
    // And the connection really is live, so the zero above is not an artefact of a broken socket.
    client.send(&input());
    wait_for(
        || host.received_len() == 1,
        2000,
        "a command sent on the new connection",
    )
    .await;
    client.close().await;
    server.stop().await;
}

#[tokio::test]
async fn a_command_sent_after_the_connection_closed_is_dropped_not_queued() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    client.close().await;

    client.send(&input());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(host.received_len(), 0);
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * close()
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn close_resolves_immediately_when_there_was_never_a_socket() {
    let client = client("ws://127.0.0.1:1");
    let started = Instant::now();
    client.close().await;
    assert!(started.elapsed() < Duration::from_millis(200));
}

#[tokio::test]
async fn close_resolves_immediately_after_connect_failed() {
    let port = dead_port();
    let client = client(&format!("ws://127.0.0.1:{port}"));
    client.connect().await.expect_err("nothing is listening");

    let started = Instant::now();
    client.close().await;
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "must not wait for a close that will never come"
    );
}

#[tokio::test]
async fn close_resolves_on_the_handshake_when_the_peer_behaves() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");

    let started = Instant::now();
    client.close().await;
    assert!(
        started.elapsed() < Duration::from_millis(cadre_transport::CLOSE_HANDSHAKE_GRACE_MS),
        "a cooperative peer must not cost the full grace period"
    );
    server.stop().await;
}

/// `close()` starts a handshake the peer must finish. A peer that never replies used to leave this
/// pending forever and the peer holding a socket nobody would read again.
#[tokio::test]
async fn close_settles_and_drops_the_connection_when_the_peer_never_completes_the_handshake() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        // Complete the WebSocket handshake, then never poll the stream again — so the close frame
        // we send is never read and never echoed.
        let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(ws);
    });

    let client = client(&format!("ws://127.0.0.1:{port}"));
    client.connect().await.expect("connects");

    let started = Instant::now();
    client.close().await;
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(cadre_transport::CLOSE_HANDSHAKE_GRACE_MS),
        "it waited for the handshake first: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "but it did not wait forever: {elapsed:?}"
    );
}

/* ------------------------------------------------------------------ *
 * onClose
 * ------------------------------------------------------------------ *
 *
 * The defect this covers: a transport could not say that its socket had gone away. A daemon that
 * died left the app with a green dot, a live Disconnect button and a `send` that dropped every
 * command — including a permission decision — in silence.
 */

/// A raw server that hands out one connection and then closes it however the test asks.
async fn closing_server(frame: Option<CloseFrame>, event_first: Option<DaemonEvent>) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        if let Some(event) = event_first {
            ws.send(Message::Text(encode_daemon_event(&event).into()))
                .await
                .unwrap();
        }
        // A beat, so the event is a separate read on the client side rather than racing the close.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = ws.send(Message::Close(frame)).await;
        let _ = ws.close(None).await;
    });
    format!("ws://127.0.0.1:{port}")
}

fn close_recorder() -> (
    Arc<Mutex<Vec<TransportCloseInfo>>>,
    cadre_transport::CloseHandler,
) {
    let seen: Arc<Mutex<Vec<TransportCloseInfo>>> = Arc::default();
    let sink = Arc::clone(&seen);
    (
        seen,
        Arc::new(move |info: &TransportCloseInfo| sink.lock().unwrap().push(info.clone())),
    )
}

#[tokio::test]
async fn reports_a_close_the_peer_initiated_with_the_reason_it_gave() {
    let url = closing_server(
        Some(CloseFrame {
            code: CloseCode::from(1001),
            reason: "daemon exited".into(),
        }),
        None,
    )
    .await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let (seen, handler) = close_recorder();
    let _subscription = client.on_close(handler);

    wait_for(
        || seen.lock().unwrap().len() == 1,
        3000,
        "the close notification",
    )
    .await;
    let info = seen.lock().unwrap()[0].clone();
    assert_eq!(info.code, Some(1001));
    assert_eq!(info.reason.as_deref(), Some("daemon exited"));
}

#[tokio::test]
async fn says_so_even_when_the_peer_gave_no_reason() {
    let url = closing_server(None, None).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let (seen, handler) = close_recorder();
    let _subscription = client.on_close(handler);

    wait_for(
        || seen.lock().unwrap().len() == 1,
        3000,
        "the close notification",
    )
    .await;
    assert_eq!(
        seen.lock().unwrap()[0].reason.as_deref(),
        Some("the daemon connection closed")
    );
}

#[tokio::test]
async fn announces_once_though_a_failing_socket_produces_two_signals() {
    let url = closing_server(
        Some(CloseFrame {
            code: CloseCode::from(1001),
            reason: "bye".into(),
        }),
        None,
    )
    .await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let count = Arc::new(AtomicUsize::new(0));
    let sink = Arc::clone(&count);
    let _subscription = client.on_close(Arc::new(move |_: &TransportCloseInfo| {
        sink.fetch_add(1, Ordering::SeqCst);
    }));

    wait_for(
        || count.load(Ordering::SeqCst) == 1,
        3000,
        "the notification",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

/// `close()` is already the answer. A transport that reported it too would make "the daemon died"
/// indistinguishable from "we hung up" — and the engine closes the *previous* transport on every
/// reconnect, so this is the difference between a swap and an outage.
#[tokio::test]
async fn stays_silent_for_a_close_this_process_asked_for() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let (seen, handler) = close_recorder();
    let _subscription = client.on_close(handler);

    client.close().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(seen.lock().unwrap().len(), 0);
    server.stop().await;
}

#[tokio::test]
async fn a_handler_that_panics_does_not_rob_the_others_of_the_notification() {
    let url = closing_server(None, None).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let seen: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let _first = client.on_close(Arc::new(|_: &TransportCloseInfo| {
        panic!("subscriber blew up")
    }));
    let sink = Arc::clone(&seen);
    let _second = client.on_close(Arc::new(move |_: &TransportCloseInfo| {
        sink.lock().unwrap().push("second")
    }));

    wait_for(
        || !seen.lock().unwrap().is_empty(),
        3000,
        "the second handler",
    )
    .await;
    assert_eq!(seen.lock().unwrap().as_slice(), &["second"]);
}

#[tokio::test]
async fn unsubscribing_stops_the_close_notification() {
    let url = closing_server(None, None).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let (seen, handler) = close_recorder();
    client.on_close(handler).unsubscribe();

    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(seen.lock().unwrap().len(), 0);
}

/* ------------------------------------------------------------------ *
 * A refusal is a refusal, not a network failure
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn exposes_the_mismatch_from_the_event() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        protocol_version: Some("0.1.0".to_owned()),
        ..Default::default()
    };
    let server = TransportServer::new(Arc::clone(&host) as Arc<dyn SessionHost>, options);
    server.start().await.unwrap();
    let client = client(&format!("ws://127.0.0.1:{}", server.port()));
    // `connect()` succeeds: the daemon accepted the socket and only then said no, which is exactly
    // what makes a refusal legible rather than a connect failure.
    client.connect().await.expect("the socket opens");
    client.send(&hello("U", None, Some("0.2.0")));

    wait_for(|| client.protocol_mismatch().is_some(), 3000, "the refusal").await;
    let mismatch = client.protocol_mismatch().unwrap();
    assert_eq!(mismatch.daemon_version, "0.1.0");
    assert_eq!(mismatch.client_version, "0.2.0");

    client.close().await;
    client.connect().await.expect("reconnects");
    client.send(&hello("U", None, Some("0.1.0")));
    client.send(&input());
    wait_for(
        || host.received_len() == 1,
        3000,
        "a command on the compatible connection",
    )
    .await;
    assert!(client.protocol_mismatch().is_none());
    client.close().await;
    server.stop().await;
}

/// Either signal alone is enough: a client that only watched the socket still gets a legible
/// answer when the event is lost with the close.
#[tokio::test]
async fn still_reports_a_refusal_when_only_the_close_code_survives() {
    let url = closing_server(
        Some(CloseFrame {
            code: CloseCode::from(PROTOCOL_MISMATCH_CLOSE_CODE),
            reason: "daemon speaks protocol 0.1.0, this client speaks 0.2.0".into(),
        }),
        None,
    )
    .await;
    let client = client(&url);
    client.connect().await.expect("connects");

    wait_for(
        || client.protocol_mismatch().is_some(),
        3000,
        "the synthesised refusal",
    )
    .await;
    let mismatch = client.protocol_mismatch().unwrap();
    assert_eq!(mismatch.daemon_version, "unknown");
    assert!(mismatch.reason.starts_with("daemon speaks protocol 0.1.0"));
    assert!(mismatch.hint.contains("cadre daemon restart"));
}

/// 4426 is chosen so that no network failure produces it. It has to survive the round trip through
/// `tungstenite`'s `CloseCode`, which maps unknown codes into a catch-all.
#[tokio::test]
async fn a_refusal_close_code_survives_the_round_trip() {
    let url = closing_server(
        Some(CloseFrame {
            code: CloseCode::from(PROTOCOL_MISMATCH_CLOSE_CODE),
            reason: "".into(),
        }),
        None,
    )
    .await;
    let client = client(&url);
    client.connect().await.expect("connects");
    let (seen, handler) = close_recorder();
    let _subscription = client.on_close(handler);

    wait_for(|| seen.lock().unwrap().len() == 1, 3000, "the close").await;
    assert_eq!(
        seen.lock().unwrap()[0].code,
        Some(PROTOCOL_MISMATCH_CLOSE_CODE)
    );
    // And with no reason on the wire, the synthesised one is used rather than an empty string.
    assert_eq!(
        seen.lock().unwrap()[0].reason.as_deref(),
        Some("daemon refused this protocol version")
    );
}

/* ------------------------------------------------------------------ *
 * Binary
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

/// A bulk payload is large, and holding megabytes for a socket that may never open trades a
/// dropped request for a memory leak — so unlike `send`, this one refuses rather than buffers.
#[tokio::test]
async fn refuses_to_send_binary_before_the_socket_is_open() {
    let host = FakeSessionHost::binary_echo();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);

    assert!(!client.send_binary(&header(), &[1]), "no socket yet");
    client.connect().await.expect("connects");
    assert!(client.send_binary(&header(), &[1]), "and now there is one");
    client.close().await;
    server.stop().await;
}

#[tokio::test]
async fn round_trips_binary_frames_through_the_client() {
    let host = FakeSessionHost::binary_echo();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    client.send(&hello("u", None, None));

    let echoes: Arc<Mutex<Vec<BinaryFrameMessage>>> = Arc::default();
    let sink = Arc::clone(&echoes);
    let _subscription = client.on_binary(Arc::new(move |frame: &BinaryFrameMessage| {
        sink.lock().unwrap().push(frame.clone())
    }));

    let payload: Vec<u8> = (0..4096u32).map(|i| ((i * 31) % 256) as u8).collect();
    assert!(client.send_binary(&header(), &payload));

    wait_for(|| echoes.lock().unwrap().len() == 1, 3000, "the echo").await;
    let echo = echoes.lock().unwrap()[0].clone();
    assert_eq!(echo.header.r#type, "fs.readFile.chunk.echo");
    assert_eq!(echo.payload.as_ref(), payload.as_slice());
    client.close().await;
    server.stop().await;
}

/// `can_receive_binary_frames` reads the answer off the shape when a transport does not answer for
/// itself, and a `TransportClient`'s binary path exists for as long as it does.
#[tokio::test]
async fn a_direct_client_can_receive_binary_frames() {
    let transport = client("ws://127.0.0.1:1");
    assert!(cadre_transport::can_receive_binary_frames(&transport));
}

/// Reconnecting a client that is already open must leave the **new** connection usable.
///
/// The previous connection's task exits when its outbox sender is dropped with the old state, and
/// that exit races the new attempt. Before each attempt carried a generation, the loser wrote
/// `Conn::Closed` over the winner's `Conn::Open`: the socket stayed up, its sender was dropped, and
/// every later `send` vanished into a connection that looked alive.
#[tokio::test]
async fn reconnecting_an_open_client_does_not_strand_the_new_connection() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;
    let client = client(&url);
    client.connect().await.expect("connects");
    client.send(&input());
    wait_for(
        || host.received_len() == 1,
        2000,
        "the first connection's command",
    )
    .await;

    // Reconnect without closing first. The old task is now racing this.
    client.connect().await.expect("reconnects");
    // Give the old task every chance to run its teardown before the new socket is used.
    tokio::time::sleep(Duration::from_millis(200)).await;

    client.send(&input());
    wait_for(
        || host.received_len() == 2,
        3000,
        "a command on the second connection",
    )
    .await;
    client.close().await;
    server.stop().await;
}

/// The same race from the other side: a slow attempt that fails **after** a newer one has opened
/// must not close the newer one, and must not spend its close notification.
#[tokio::test]
async fn a_superseded_attempt_neither_closes_nor_reports_on_the_live_connection() {
    let host = FakeSessionHost::text_only();
    let (server, url) = started(Arc::clone(&host)).await;

    // A client pointed at a squatter that accepts TCP and never upgrades: its connect will sit for
    // the whole (short) window and then fail.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let stalled_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(stream);
    });

    let stalled = TransportClient::new(
        format!("ws://127.0.0.1:{stalled_port}"),
        TransportClientOptions {
            connect_timeout_ms: 400,
        },
    );
    let (seen, handler) = close_recorder();
    let _subscription = stalled.on_close(handler);
    let slow = tokio::spawn({
        let client = stalled.clone();
        async move { client.connect().await }
    });

    // Before the slow attempt gives up, a second client opens a real connection. (Two clients
    // rather than one, because a `TransportClient`'s URL is fixed — what is under test is that the
    // stale attempt's teardown is scoped to its own generation.)
    tokio::time::sleep(Duration::from_millis(50)).await;
    let live = client(&url);
    live.connect().await.expect("connects");
    // Supersede the stalled attempt on the *same* client, so its failure is a stale generation.
    // Deliberately dropped rather than awaited: claiming the next generation is the whole point,
    // and this is also the "abandoned connect future" case the module docs describe.
    drop(stalled.connect());

    assert!(
        slow.await.expect("the task ran").is_err(),
        "the stalled attempt failed"
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        seen.lock().unwrap().len(),
        0,
        "a superseded attempt reports nothing"
    );

    live.send(&input());
    wait_for(
        || host.received_len() == 1,
        3000,
        "the live connection still carries commands",
    )
    .await;
    live.close().await;
    server.stop().await;
}

/// And the last corner of the same race: a **failed** attempt whose failure lands after a newer
/// attempt on the *same client* has opened.
///
/// One URL, one client, two attempts. The listener stalls the first connection past the client's
/// deadline and upgrades the second immediately, so the timeout of attempt A is guaranteed to be
/// resolved after attempt B is live. Without the generation check in `fail_connect`, A's failure
/// writes `Conn::Closed` over B's `Conn::Open` and every later `send` disappears into a socket that
/// is still up.
#[tokio::test]
async fn a_failed_attempt_does_not_close_the_newer_one_that_replaced_it() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let received: Arc<Mutex<Vec<String>>> = Arc::default();
    let sink = Arc::clone(&received);
    tokio::spawn(async move {
        // Connection #1: accepted, never upgraded — attempt A will time out on it.
        let (stalled, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            drop(stalled);
        });
        // Connection #2 onwards: a real WebSocket that records the text frames it is sent.
        while let Ok((stream, _)) = listener.accept().await {
            let sink = Arc::clone(&sink);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                while let Some(Ok(message)) = futures::StreamExt::next(&mut ws).await {
                    if let Message::Text(text) = message {
                        sink.lock().unwrap().push(text.to_string());
                    }
                }
            });
        }
    });

    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions {
            connect_timeout_ms: 300,
        },
    );
    let slow = tokio::spawn({
        let client = client.clone();
        async move { client.connect().await }
    });
    // Let attempt A reach the stalled handshake before B claims the next generation.
    tokio::time::sleep(Duration::from_millis(60)).await;
    client
        .connect()
        .await
        .expect("the second attempt gets a socket that upgrades");

    // A's deadline fires only now, with B already open.
    assert!(
        slow.await.expect("the task ran").is_err(),
        "the stalled attempt timed out"
    );
    tokio::time::sleep(Duration::from_millis(100)).await;

    client.send(&input());
    wait_for(
        || !received.lock().unwrap().is_empty(),
        3000,
        "a command on the surviving socket",
    )
    .await;
    assert!(received.lock().unwrap()[0].contains("session.input"));
}
