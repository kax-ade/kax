//! The upgrade-time `Origin` allowlist (#746), over a real loopback socket.
//!
//! A web page can open a WebSocket to `127.0.0.1`, so what these fence is that a page is refused
//! **at the upgrade** — before it holds a socket at all — while every client CADRE ships still gets
//! in: native clients send no `Origin`, and the Tauri webview sends its platform's own.

mod support;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_transport::{
    encode_client_command, tauri_origins, OriginPolicy, ServerError, TransportServer,
    TransportServerOptions, TAURI_ORIGINS,
};
use futures::SinkExt;
use support::{input, wait_for, FakeSessionHost};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

struct Harness {
    server: TransportServer,
    host: Arc<FakeSessionHost>,
    port: u16,
    errors: Arc<Mutex<Vec<String>>>,
}

async fn harness(policy: OriginPolicy) -> Harness {
    let host = FakeSessionHost::text_only();
    let errors = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&errors);
    let server = TransportServer::new(
        Arc::clone(&host) as Arc<dyn cadre_transport::SessionHost>,
        TransportServerOptions {
            origin_policy: policy,
            on_error: Some(Arc::new(move |err: &ServerError| {
                sink.lock().unwrap().push(err.to_string());
            })),
            ..Default::default()
        },
    );
    server.start().await.expect("binds a free loopback port");
    let port = server.port();
    Harness {
        server,
        host,
        port,
        errors,
    }
}

fn release_policy() -> OriginPolicy {
    OriginPolicy {
        allow_loopback_http: false,
        extra: Vec::new(),
    }
}

/// Dial with the given `Origin` headers (none, one, or several), then send one command.
async fn dial(port: u16, origins: &[&str]) -> Result<(), WsError> {
    let mut request = format!("ws://127.0.0.1:{port}")
        .into_client_request()
        .expect("request");
    for origin in origins {
        request
            .headers_mut()
            .append("origin", HeaderValue::from_str(origin).expect("header"));
    }
    let (mut socket, _) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .expect("the upgrade is answered promptly")?;
    socket
        .send(Message::Text(encode_client_command(&input()).into()))
        .await
        .expect("sends");
    Ok(())
}

fn assert_forbidden(result: Result<(), WsError>, what: &str) {
    match result {
        Err(WsError::Http(response)) => {
            assert_eq!(response.status().as_u16(), 403, "{what}: wrong status");
        }
        Err(other) => panic!("{what}: refused, but not with an HTTP answer: {other}"),
        Ok(()) => panic!("{what}: the upgrade was accepted"),
    }
}

#[tokio::test]
async fn a_foreign_origin_is_refused_at_the_upgrade_and_reaches_nothing() {
    let h = harness(release_policy()).await;

    assert_forbidden(
        dial(h.port, &["https://attacker.example"]).await,
        "a foreign origin",
    );

    // Nothing was dispatched and nothing subscribed: the page never held a socket.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        h.host.received_len(),
        0,
        "a refused upgrade reached the host"
    );
    assert_eq!(h.host.subscriber_count(), 0);
    wait_for(
        || !h.errors.lock().unwrap().is_empty(),
        2000,
        "the refusal to be reported",
    )
    .await;
    let errors = h.errors.lock().unwrap().clone();
    assert!(
        errors
            .iter()
            .any(|e| e.contains("origin") && e.contains("https://attacker.example")),
        "the log line does not name the refused origin: {errors:?}"
    );
    h.server.stop().await;
}

#[tokio::test]
async fn the_relay_served_browser_build_is_not_on_the_allowlist() {
    let h = harness(release_policy()).await;
    // Any https origin that is not a Tauri one — the browser build included — is a web page.
    assert_forbidden(
        dial(h.port, &["https://relay.cadre.example"]).await,
        "the browser build",
    );
    assert_forbidden(dial(h.port, &["null"]).await, "an opaque origin");
    h.server.stop().await;
}

#[tokio::test]
async fn two_origin_headers_are_refused_rather_than_one_being_picked() {
    let h = harness(release_policy()).await;
    assert_forbidden(
        dial(h.port, &["tauri://localhost", "https://attacker.example"]).await,
        "a duplicated Origin",
    );
    h.server.stop().await;
}

#[tokio::test]
async fn a_native_client_with_no_origin_is_accepted() {
    let h = harness(release_policy()).await;
    dial(h.port, &[])
        .await
        .expect("no Origin header is what the CLI sends");
    wait_for(|| h.host.received_len() == 1, 2000, "the command").await;
    h.server.stop().await;
}

#[tokio::test]
async fn this_platforms_tauri_origins_are_accepted_in_a_release_policy() {
    let h = harness(release_policy()).await;
    for (n, origin) in tauri_origins().iter().enumerate() {
        dial(h.port, &[origin])
            .await
            .unwrap_or_else(|err| panic!("{origin} was refused: {err}"));
        wait_for(|| h.host.received_len() == n + 1, 2000, origin).await;
    }
    h.server.stop().await;
}

/// Chromium resolves `*.localhost` to loopback, so off Windows a page on any local web server on
/// port 80/443 presents `http://tauri.localhost` — which only Windows' webview actually uses.
#[tokio::test]
async fn another_platforms_tauri_origin_is_refused() {
    let h = harness(release_policy()).await;
    for origin in TAURI_ORIGINS
        .iter()
        .filter(|origin| !tauri_origins().contains(origin))
    {
        assert_forbidden(dial(h.port, &[origin]).await, origin);
    }
    h.server.stop().await;
}

#[tokio::test]
async fn a_dev_server_origin_is_accepted_only_by_a_dev_policy() {
    let release = harness(release_policy()).await;
    assert_forbidden(
        dial(release.port, &["http://localhost:3000"]).await,
        "vite in a release build",
    );
    release.server.stop().await;

    let dev = harness(OriginPolicy {
        allow_loopback_http: true,
        extra: Vec::new(),
    })
    .await;
    dial(dev.port, &["http://localhost:3000"])
        .await
        .expect("vite in a dev build");
    wait_for(|| dev.host.received_len() == 1, 2000, "the command").await;
    dev.server.stop().await;
}

#[tokio::test]
async fn an_explicitly_configured_origin_is_accepted() {
    let h = harness(OriginPolicy {
        allow_loopback_http: false,
        extra: vec!["https://staging.example".to_owned()],
    })
    .await;
    dial(h.port, &["https://staging.example"])
        .await
        .expect("an operator-named origin");
    assert_forbidden(
        dial(h.port, &["https://other.example"]).await,
        "an unnamed origin",
    );
    h.server.stop().await;
}
