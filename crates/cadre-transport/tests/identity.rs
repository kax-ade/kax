//! The daemon identity challenge (#995 §1), end to end over real sockets.
//!
//! The property: a client using [`present_loopback_token`] hands the token **only** to a listener
//! that proved it holds it (or, for a daemon that predates the challenge, that reported the boot
//! nonce `daemon.lock` records). Every impostor below records every byte it receives, and the
//! assertion is that the token is not among them.

mod support;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{ClientCommand, ClientHello, DaemonEvent, DaemonInfoCmd};
use cadre_transport::{
    encode_client_command, identity_proof, present_loopback_token, IdentityError, IdentityVerdict,
    LoopbackCredentials, TransportClient, TransportClientOptions, TransportServer,
    TransportServerOptions,
};
use futures::{SinkExt, StreamExt};
use support::{input, wait_for, FakeSessionHost};
use tokio_tungstenite::tungstenite::Message;

const TOKEN: &str = "the-real-token-0995";
const BOOT_NONCE: &str = "boot-nonce-0995";

fn info_json(nonce: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "daemon.info.result",
        "pid": 4242, "port": 7878, "url": "ws://127.0.0.1:7878",
        "stateDir": "/s", "logFile": "/s/logs/daemon.log",
        "nonce": nonce, "cadreVersion": "0.0.0", "protocolVersion": "0.1.0",
        "nodeVersion": "none", "startedBy": "foreground",
        "startedAt": "2026-08-16T00:00:00.000Z", "capabilities": [], "bindings": []
    })
}

fn info_event(nonce: &str) -> DaemonEvent {
    serde_json::from_value(info_json(nonce)).expect("a valid daemon.info.result")
}

fn hello() -> ClientHello {
    ClientHello {
        r#type: ClientHello::TYPE.to_owned(),
        user_id: "u-1".to_owned(),
        name: "test".to_owned(),
        token: None,
        protocol_version: None,
        supported_contribution_kinds: None,
    }
}

fn credentials() -> LoopbackCredentials {
    LoopbackCredentials {
        token: TOKEN.to_owned(),
        boot_nonce: Some(BOOT_NONCE.to_owned()),
    }
}

/// How an impostor answers each frame.
#[derive(Clone, Copy)]
enum Impostor {
    /// Answers `daemon.info` with a nonce it made up; ignores the challenge.
    IgnoresChallenge,
    /// Answers the challenge with a proof made under a token it guessed.
    WrongProof,
    /// Answers the challenge with a correct proof **for another port** (a relay of a real
    /// daemon's answer), then the info.
    OtherPortsProof,
    /// Ignores the challenge and reports the redaction sentinel, as a current daemon would before
    /// authentication -- an impostor relaying a current daemon's pre-auth info.
    RelaysRedactedInfo,
    /// Says nothing at all.
    Silent,
    /// A daemon that predates #995: ignores the challenge, reports the real boot nonce.
    LegacyDaemon,
}

/// A raw WebSocket listener that records every text frame it receives.
async fn impostor(kind: Impostor) -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let record = Arc::clone(&seen);
    tokio::spawn(async move {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
            return;
        };
        while let Some(Ok(message)) = ws.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            record.lock().unwrap().push(text.to_string());
            let frame: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
            let reply = match (kind, frame["type"].as_str()) {
                (Impostor::Silent, _) => None,
                (Impostor::WrongProof, Some("daemon.challenge")) => Some(serde_json::json!({
                    "type": "daemon.challenge.result",
                    "nonce": frame["nonce"],
                    "proof": identity_proof("a-guess", port, frame["nonce"].as_str().unwrap()),
                })),
                (Impostor::OtherPortsProof, Some("daemon.challenge")) => Some(serde_json::json!({
                    "type": "daemon.challenge.result",
                    "nonce": frame["nonce"],
                    "proof": identity_proof(TOKEN, port.wrapping_add(1), frame["nonce"].as_str().unwrap()),
                })),
                (Impostor::IgnoresChallenge, Some("daemon.info")) => Some(info_json("made-up")),
                (Impostor::RelaysRedactedInfo, Some("daemon.info")) => {
                    Some(info_json(cadre_protocol::DAEMON_INFO_REDACTED))
                }
                (Impostor::LegacyDaemon, Some("daemon.info")) => Some(info_json(BOOT_NONCE)),
                (Impostor::WrongProof | Impostor::OtherPortsProof, Some("daemon.info")) => {
                    Some(info_json("made-up"))
                }
                _ => None,
            };
            if let Some(reply) = reply {
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
            }
        }
    });
    (port, seen)
}

async fn dial(
    port: u16,
    timeout_ms: u64,
) -> (TransportClient, Result<IdentityVerdict, IdentityError>) {
    let url = format!("ws://127.0.0.1:{port}");
    let client = TransportClient::new(
        url.clone(),
        TransportClientOptions {
            connect_timeout_ms: 2_000,
        },
    );
    cadre_transport::SessionTransport::connect(&client)
        .await
        .expect("connects");
    let verdict = present_loopback_token(&client, &url, &credentials(), hello(), timeout_ms).await;
    (client, verdict)
}

/// Every impostor: the dial is refused and the token never crosses the socket.
#[tokio::test]
async fn an_impostor_on_the_port_never_receives_the_token() {
    for kind in [
        Impostor::IgnoresChallenge,
        Impostor::WrongProof,
        Impostor::OtherPortsProof,
        Impostor::RelaysRedactedInfo,
        Impostor::Silent,
    ] {
        let (port, seen) = impostor(kind).await;
        let (client, verdict) = dial(port, 500).await;
        assert!(verdict.is_err(), "an impostor was accepted: {verdict:?}");
        // Give anything the client might still send time to arrive before looking.
        tokio::time::sleep(Duration::from_millis(100)).await;
        client.close().await;
        let seen = seen.lock().unwrap().clone();
        assert!(
            seen.iter().all(|frame| !frame.contains(TOKEN)),
            "the token reached an impostor: {seen:?}"
        );
        assert!(
            seen.iter().all(|frame| !frame.contains("client.hello")),
            "a hello reached an impostor: {seen:?}"
        );
        // It was challenged, so the test is exercising the challenge rather than a dead socket.
        assert!(
            seen.iter().any(|frame| frame.contains("daemon.challenge")),
            "{seen:?}"
        );
    }
}

/// The compatibility window: a daemon that cannot answer the challenge but reports the lock's
/// boot nonce still gets the token, so `cadre daemon stop` keeps working against it.
#[tokio::test]
async fn an_older_daemon_reporting_the_locks_nonce_gets_the_token() {
    let (port, seen) = impostor(Impostor::LegacyDaemon).await;
    let (client, verdict) = dial(port, 2_000).await;
    assert_eq!(verdict, Ok(IdentityVerdict::LegacyNonceMatched));
    wait_for(
        || {
            seen.lock()
                .unwrap()
                .iter()
                .any(|f| f.contains("client.hello"))
        },
        2_000,
        "the hello",
    )
    .await;
    assert!(seen.lock().unwrap().iter().any(|f| f.contains(TOKEN)));
    client.close().await;
}

/// …but not when the caller has no boot nonce to compare with.
#[tokio::test]
async fn the_legacy_path_needs_the_locks_nonce() {
    let (port, seen) = impostor(Impostor::LegacyDaemon).await;
    let url = format!("ws://127.0.0.1:{port}");
    let client = TransportClient::new(
        url.clone(),
        TransportClientOptions {
            connect_timeout_ms: 2_000,
        },
    );
    cadre_transport::SessionTransport::connect(&client)
        .await
        .unwrap();
    let verdict = present_loopback_token(
        &client,
        &url,
        &LoopbackCredentials {
            token: TOKEN.to_owned(),
            boot_nonce: None,
        },
        hello(),
        1_000,
    )
    .await;
    assert!(
        matches!(verdict, Err(IdentityError::NotTheDaemon { .. })),
        "{verdict:?}"
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(seen.lock().unwrap().iter().all(|f| !f.contains(TOKEN)));
    client.close().await;
}

async fn real_daemon(
    options: TransportServerOptions,
) -> (TransportServer, Arc<FakeSessionHost>, u16) {
    let host = FakeSessionHost::text_only();
    *host.info_reply.lock().unwrap() = Some(info_event(BOOT_NONCE));
    let server = TransportServer::new(
        Arc::clone(&host) as Arc<dyn cadre_transport::SessionHost>,
        options,
    );
    server.start().await.unwrap();
    let port = server.port();
    (server, host, port)
}

/// The real server proves itself and the connection then authenticates.
#[tokio::test]
async fn the_real_daemon_proves_itself_and_the_hello_authenticates() {
    let (server, host, port) = real_daemon(TransportServerOptions {
        require_token: Some(TOKEN.to_owned()),
        ..Default::default()
    })
    .await;
    let (client, verdict) = dial(port, 2_000).await;
    assert_eq!(verdict, Ok(IdentityVerdict::Proven));
    cadre_transport::SessionTransport::send(&client, &input());
    wait_for(
        || {
            host.received()
                .iter()
                .any(|c| matches!(c, ClientCommand::SessionInput(_)))
        },
        2_000,
        "an authenticated command",
    )
    .await;
    // The challenge is the transport's own: the host never saw it.
    assert!(!host
        .received()
        .iter()
        .any(|c| matches!(c, ClientCommand::DaemonChallengeCmd(_))));
    client.close().await;
    server.stop().await;
}

/// `CADRE_REQUIRE_TOKEN=0` still proves identity when the daemon is given its key.
#[tokio::test]
async fn a_daemon_that_does_not_require_the_token_still_proves_itself() {
    let (server, _host, port) = real_daemon(TransportServerOptions {
        identity_key: Some(TOKEN.to_owned()),
        ..Default::default()
    })
    .await;
    let (client, verdict) = dial(port, 2_000).await;
    assert_eq!(verdict, Ok(IdentityVerdict::Proven));
    client.close().await;
    server.stop().await;
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn next_event(socket: &mut Socket) -> DaemonEvent {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .expect("an answer")
            .expect("open")
            .expect("readable");
        if let Message::Text(text) = message {
            return serde_json::from_str(text.as_str()).expect("an event");
        }
    }
}

async fn send(socket: &mut Socket, command: &ClientCommand) {
    socket
        .send(Message::Text(encode_client_command(command).into()))
        .await
        .unwrap();
}

/// Before authentication `daemon.info` carries no nonce and no paths; after it, the real ones.
#[tokio::test]
async fn pre_auth_daemon_info_is_redacted_and_authenticated_info_is_not() {
    let (server, _host, port) = real_daemon(TransportServerOptions {
        require_token: Some(TOKEN.to_owned()),
        ..Default::default()
    })
    .await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}"))
        .await
        .unwrap();
    let info = ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
        r#type: DaemonInfoCmd::TYPE.to_owned(),
    });
    send(&mut socket, &info).await;
    let DaemonEvent::DaemonInfoResult(pre) = next_event(&mut socket).await else {
        panic!("not info")
    };
    let redacted = cadre_protocol::DAEMON_INFO_REDACTED;
    assert_eq!(
        (
            pre.nonce.as_str(),
            pre.state_dir.as_str(),
            pre.log_file.as_str()
        ),
        (redacted, redacted, redacted)
    );

    let mut hello = hello();
    hello.token = Some(TOKEN.to_owned());
    send(&mut socket, &ClientCommand::ClientHello(hello)).await;
    send(&mut socket, &info).await;
    let DaemonEvent::DaemonInfoResult(post) = next_event(&mut socket).await else {
        panic!("not info")
    };
    assert_eq!(post.nonce, BOOT_NONCE);
    assert_eq!(post.state_dir, "/s");
    server.stop().await;
}

/// Answering the challenge authenticates nothing, and it is answered once per connection.
#[tokio::test]
async fn the_challenge_is_answered_once_and_authenticates_nothing() {
    let (server, host, port) = real_daemon(TransportServerOptions {
        require_token: Some(TOKEN.to_owned()),
        ..Default::default()
    })
    .await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}"))
        .await
        .unwrap();
    let challenge = |nonce: &str| {
        ClientCommand::DaemonChallengeCmd(cadre_protocol::generated::DaemonChallengeCmd {
            r#type: "daemon.challenge".to_owned(),
            nonce: nonce.to_owned(),
        })
    };
    send(
        &mut socket,
        &challenge("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="),
    )
    .await;
    let DaemonEvent::DaemonChallengeResult(answer) = next_event(&mut socket).await else {
        panic!("not a challenge result")
    };
    assert_eq!(
        answer.proof,
        identity_proof(TOKEN, port, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    );
    // A second challenge on the same connection gets nothing, and neither does a command.
    send(
        &mut socket,
        &challenge("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="),
    )
    .await;
    send(&mut socket, &input()).await;
    let quiet = tokio::time::timeout(Duration::from_millis(300), socket.next()).await;
    assert!(
        quiet.is_err() || !matches!(quiet, Ok(Some(Ok(Message::Text(_))))),
        "{quiet:?}"
    );
    assert!(host.received().is_empty(), "{:?}", host.received());
    server.stop().await;
}

/// An unauthenticated peer cannot have an outsized nonce MACed and echoed back (#995 §1 review). A
/// nonce outside the schema's 16..=128 characters is not answered, and does not use up the one
/// answer the connection gets.
#[tokio::test]
async fn a_challenge_outside_the_schema_bounds_is_not_answered() {
    let (server, _host, port) = real_daemon(TransportServerOptions {
        require_token: Some(TOKEN.to_owned()),
        ..Default::default()
    })
    .await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}"))
        .await
        .unwrap();
    let challenge = |nonce: String| {
        ClientCommand::DaemonChallengeCmd(cadre_protocol::generated::DaemonChallengeCmd {
            r#type: "daemon.challenge".to_owned(),
            nonce,
        })
    };
    send(&mut socket, &challenge("A".repeat(1 << 20))).await;
    send(&mut socket, &challenge("A".repeat(15))).await;
    let quiet = tokio::time::timeout(Duration::from_millis(300), socket.next()).await;
    assert!(
        quiet.is_err() || !matches!(quiet, Ok(Some(Ok(Message::Text(_))))),
        "an out-of-bounds nonce was answered: {quiet:?}"
    );
    let nonce = "A".repeat(128);
    send(&mut socket, &challenge(nonce.clone())).await;
    let DaemonEvent::DaemonChallengeResult(answer) = next_event(&mut socket).await else {
        panic!("not a challenge result")
    };
    assert_eq!(answer.proof, identity_proof(TOKEN, port, &nonce));
    server.stop().await;
}
