//! What a loopback connection gets before it has presented the token: nothing (#868), for no
//! longer than the deadline (#874), and within a bounded outbox (#874).
//!
//! Real sockets, as in `server.rs`: the properties are about bytes that do or do not cross a real
//! connection, which is exactly the layer a fake would assume correct.

mod support;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{ClientCommand, DaemonInfoCmd};
use cadre_transport::{
    encode_client_command, ServerError, TransportServer, TransportServerOptions, AUTH_DEADLINE_MS,
};
use futures::{SinkExt, StreamExt};
use support::{big_event, event, hello, input, wait_for, FakeSessionHost};
use tokio_tungstenite::tungstenite::Message;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const TOKEN: &str = "sekrit";

fn with_token() -> TransportServerOptions {
    TransportServerOptions {
        require_token: Some(TOKEN.to_owned()),
        ..Default::default()
    }
}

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

fn daemon_info() -> ClientCommand {
    ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
        r#type: DaemonInfoCmd::TYPE.to_owned(),
    })
}

/// Read until the connection ends (or `ms` passes), counting data frames. Returns `None` on
/// timeout, so a connection that is never closed cannot pass for one that was.
async fn data_frames_until_closed(socket: &mut Socket, ms: u64) -> Option<usize> {
    let read = async {
        let mut frames = 0;
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Text(_) | Message::Binary(_)) => frames += 1,
                Ok(Message::Close(_)) | Err(_) => break,
                Ok(_) => {}
            }
        }
        frames
    };
    tokio::time::timeout(Duration::from_millis(ms), read)
        .await
        .ok()
}

/* ------------------------------------------------------------------ *
 * #868 — no broadcast before authentication
 * ------------------------------------------------------------------ */

/// The P0: a connection that never presents the token must not read a session that is streaming
/// to an owner beside it. It receives no frame at all before the deadline closes it.
#[tokio::test]
async fn an_unauthenticated_connection_receives_nothing_while_a_session_streams() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;

    let mut owner = open(port).await;
    send(&mut owner, &hello("owner", Some(TOKEN), None)).await;
    wait_for(
        || host.subscriber_count() == 1,
        2000,
        "the owner to subscribe",
    )
    .await;
    let mut eavesdropper = open(port).await;

    // Stream for the whole deadline, so there is no window in which the eavesdropper could have
    // been subscribed and missed it.
    // The subscriber count is sampled *while* streaming: after the close it would read 1 whether or
    // not the eavesdropper had been subscribed, because closing drops the subscription either way.
    let streamer = {
        let host = Arc::clone(&host);
        tokio::spawn(async move {
            let mut most = 0;
            for _ in 0..((AUTH_DEADLINE_MS + 500) / 20) {
                most = most.max(host.subscriber_count());
                host.emit(&event());
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            most
        })
    };

    let frames = data_frames_until_closed(&mut eavesdropper, AUTH_DEADLINE_MS + 2000).await;
    assert_eq!(
        frames,
        Some(0),
        "an unauthenticated socket must receive nothing but the close"
    );
    assert_eq!(
        streamer.await.unwrap(),
        1,
        "only the authenticated socket was ever subscribed"
    );

    // The owner, meanwhile, was receiving the stream all along.
    let got = tokio::time::timeout(Duration::from_secs(2), owner.next())
        .await
        .expect("the owner receives the broadcast");
    assert!(matches!(got, Some(Ok(Message::Text(_)))));
    server.stop().await;
}

/// Subscribing is deferred, not withheld: the same socket starts receiving the broadcast the moment
/// its hello carries the token.
#[tokio::test]
async fn a_connection_is_subscribed_once_it_authenticates() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;
    let mut socket = open(port).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(host.subscriber_count(), 0, "not before the hello");

    send(&mut socket, &hello("U", Some(TOKEN), None)).await;
    wait_for(|| host.subscriber_count() == 1, 2000, "the subscription").await;
    host.emit(&event());
    let got = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .expect("a broadcast after authenticating");
    assert!(matches!(got, Some(Ok(Message::Text(_)))));
    server.stop().await;
}

/// `CADRE_REQUIRE_TOKEN=0` keeps its documented behaviour: with nothing required, a connection is
/// subscribed at once, hello or not.
#[tokio::test]
async fn with_no_token_required_a_connection_is_subscribed_at_once() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), TransportServerOptions::default()).await;
    let _socket = open(port).await;
    wait_for(
        || host.subscriber_count() == 1,
        2000,
        "the subscription without a hello",
    )
    .await;
    server.stop().await;
}

/// `daemon.info` stays answerable before the token — it is the adoption handshake — but once.
#[tokio::test]
async fn only_one_daemon_info_is_answered_before_authentication() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;
    let mut socket = open(port).await;

    for _ in 0..5 {
        send(&mut socket, &daemon_info()).await;
    }
    wait_for(|| host.received_len() >= 1, 2000, "the first daemon.info").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(host.received_len(), 1, "the rest are dropped");

    // And the limit is on the unauthenticated connection only.
    send(&mut socket, &hello("U", Some(TOKEN), None)).await;
    send(&mut socket, &daemon_info()).await;
    let infos = || {
        host.received()
            .iter()
            .filter(|c| matches!(c, ClientCommand::DaemonInfoCmd(_)))
            .count()
    };
    wait_for(|| infos() == 2, 2000, "daemon.info after the token").await;
    server.stop().await;
}

/// A wrong token ends the connection: a correct one pipelined behind it is not honoured, so a caller
/// guessing tokens pays a connection per guess (#883).
///
/// Whether the pipelined frames are read before the server's close goes out is a race inside the
/// server's `select!`, so one connection would catch a regression only about half the time
/// (measured: with the refusal made non-terminal, a single connection passed). Sixteen, each writing all three frames in one
/// flush, catch it with near certainty.
#[tokio::test]
async fn a_wrong_token_is_terminal_for_the_connection() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;

    for _ in 0..16 {
        let mut socket = open(port).await;
        for command in [
            hello("U", Some("guess"), None),
            hello("U", Some(TOKEN), None),
            input(),
        ] {
            socket
                .feed(Message::Text(encode_client_command(&command).into()))
                .await
                .expect("queues");
        }
        socket.flush().await.expect("flushes");
        assert_eq!(data_frames_until_closed(&mut socket, 3000).await, Some(0));
    }
    assert_eq!(
        host.received_len(),
        0,
        "nothing after a wrong token is dispatched"
    );
    assert_eq!(host.subscriber_count(), 0);
    server.stop().await;
}

/* ------------------------------------------------------------------ *
 * #874 — the deadline is enforced, and the outbox is bounded
 * ------------------------------------------------------------------ */

/// A peer that asks for something large and then never reads leaves the server blocked in a write.
/// The deadline has to fire *through* that write, or the peer stays connected without a token for
/// as long as it likes. Observed from the host's side, because the peer is not reading.
#[tokio::test]
async fn the_deadline_drops_an_unauthenticated_peer_that_never_reads() {
    let host = FakeSessionHost::text_only();
    // Far more than loopback socket buffers hold, far less than the outbox budget.
    *host.info_reply.lock().unwrap() = Some(big_event(48 * 1024 * 1024));
    let (server, port) = started(Arc::clone(&host), with_token()).await;
    let mut socket = open(port).await;
    send(&mut socket, &daemon_info()).await;
    wait_for(|| host.received_len() == 1, 2000, "daemon.info").await;

    // Never read `socket`. The connection must still be gone shortly after the deadline.
    wait_for(
        || !host.disconnects.lock().unwrap().is_empty(),
        AUTH_DEADLINE_MS + 3000,
        "the server to drop the non-reading peer at the deadline",
    )
    .await;
    drop(socket);
    server.stop().await;
}

/// An authenticated consumer that stops reading is dropped once its outbox passes the budget, and
/// the drop is reported so the daemon can log it — rather than the daemon buffering without bound.
#[tokio::test]
async fn a_consumer_that_falls_behind_the_outbox_budget_is_dropped_and_reported() {
    let host = FakeSessionHost::text_only();
    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hook_reports = Arc::clone(&reported);
    let limit = 1024 * 1024;
    let options = TransportServerOptions {
        max_outbox_bytes: Some(limit),
        on_error: Some(Arc::new(move |err: &ServerError| {
            if let ServerError::SlowConsumer { limit: l, .. } = err {
                assert_eq!(*l, 1024 * 1024);
                hook_reports.lock().unwrap().push(err.to_string());
            }
        })),
        ..with_token()
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("U", Some(TOKEN), None)).await;
    send(&mut socket, &input()).await;
    wait_for(|| host.received_len() == 1, 2000, "the command").await;
    let ctx = Arc::clone(&host.contexts.lock().unwrap()[0]);

    // Queue far more than the budget while the peer reads nothing. Loopback buffers absorb a few
    // MiB at most, so the outbox has to pass 1 MiB well before 64 MiB is produced.
    let chunk = big_event(256 * 1024);
    for _ in 0..256 {
        host.emit(&chunk);
        let queued = ctx.buffered_bytes().unwrap();
        assert!(
            queued <= limit,
            "the outbox holds {queued} bytes, over the budget"
        );
    }

    wait_for(
        || !reported.lock().unwrap().is_empty(),
        3000,
        "the slow consumer to be reported",
    )
    .await;
    wait_for(
        || !host.disconnects.lock().unwrap().is_empty(),
        3000,
        "the slow consumer to be dropped",
    )
    .await;
    assert_eq!(reported.lock().unwrap().len(), 1, "reported once");
    drop(socket);
    server.stop().await;
}

/// A re-hello with the wrong token on an authenticated connection ends it too: the subscription is
/// dropped at once, and the connection is gone even though the peer never echoes the close.
#[tokio::test]
async fn a_wrong_token_after_authenticating_drops_the_subscription_and_the_connection() {
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("U", Some(TOKEN), None)).await;
    wait_for(|| host.subscriber_count() == 1, 2000, "the subscription").await;

    send(&mut socket, &hello("U", Some("guess"), None)).await;
    wait_for(
        || host.subscriber_count() == 0,
        2000,
        "the subscription to go",
    )
    .await;
    // Never read: the server must still drop the connection by itself.
    wait_for(
        || !host.disconnects.lock().unwrap().is_empty(),
        AUTH_DEADLINE_MS + 2000,
        "the connection to be dropped",
    )
    .await;
    drop(socket);
    server.stop().await;
}

/// A correct token with an incompatible protocol version is refused before the subscription is
/// taken, so the refused client sees the mismatch and nothing else.
#[tokio::test]
async fn a_version_mismatch_after_a_good_token_takes_no_subscription() {
    let host = FakeSessionHost::text_only();
    let options = TransportServerOptions {
        protocol_version: Some("0.1.0".to_owned()),
        ..with_token()
    };
    let (server, port) = started(Arc::clone(&host), options).await;
    let mut socket = open(port).await;
    send(&mut socket, &hello("U", Some(TOKEN), Some("0.9.0"))).await;
    for _ in 0..10 {
        host.emit(&event());
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Exactly one data frame: the `daemon.protocol_mismatch` event.
    assert_eq!(data_frames_until_closed(&mut socket, 3000).await, Some(1));
    assert_eq!(host.subscriber_count(), 0);
    server.stop().await;
}

/// A peer that opens a TCP connection and never completes the WebSocket upgrade is dropped by the
/// same deadline, rather than holding a task and a descriptor for as long as it likes.
#[tokio::test]
async fn a_peer_that_never_completes_the_upgrade_is_dropped_at_the_deadline() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let host = FakeSessionHost::text_only();
    let (server, port) = started(Arc::clone(&host), with_token()).await;
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connects");
    // Half a request line, then silence.
    stream.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();

    let mut buf = [0u8; 64];
    let closed = tokio::time::timeout(
        Duration::from_millis(AUTH_DEADLINE_MS + 2000),
        stream.read(&mut buf),
    )
    .await;
    assert!(
        matches!(closed, Ok(Ok(0) | Err(_))),
        "the server must close the half-open upgrade: {closed:?}"
    );
    server.stop().await;
}
