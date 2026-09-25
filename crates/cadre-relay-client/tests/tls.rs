//! `wss://` against a **real** TLS relay stub, plus the refusals that replaced the old blanket
//! `wss://` rejection.
//!
//! # Why this is not the Go relay, said plainly
//!
//! `tests/live_relay.rs` drives the real `cadre-relay` binary, and everything provable that way is
//! proved there. **The Go relay does not serve TLS** — `cmd/cadre-relay` hands its mux to
//! `net.Listen`/`http.Serve` with no certificate — so there is no end-to-end `wss://` run against
//! it to be had, and none is claimed. What is here instead is a stub that speaks exactly §3 of
//! `docs/relay-ws-protocol.md` (the `hello` -> `ready` handshake) over a rustls session with a
//! certificate generated in-process.
//!
//! That narrows what these tests can prove — the stub is a second reading of the document by the
//! same author, which is the failure mode `live_relay.rs`'s header warns about — so they are
//! deliberately scoped to the *TLS* seam and nothing else. Which close code a refusal carries,
//! whether a room request is answered: all still `live_relay.rs`'s to prove, over `ws://`, against
//! the real thing.
//!
//! # The false-green this file is shaped around
//!
//! A TLS test that passes because it never negotiated is exactly the shape of the false greens
//! this repository has already found. So the stub **refuses plaintext**: every accepted socket is
//! handed to a [`tokio_rustls::TlsAcceptor`] before a byte is read, and
//! [`a_plaintext_dial_cannot_reach_the_tls_relay`] proves that by failing a `ws://` connect against
//! the same port. The success case additionally asserts the TLS version the server negotiated,
//! which no plaintext exchange can produce.

use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_relay_client::{
    decode_envelope, encode_envelope, event, CloseCause, ConnectError, Envelope, PrincipalKind,
    RelayClient, RelayClientOptions, StaticToken,
};
use cadre_transport::TlsPolicy;
use futures::{SinkExt as _, StreamExt as _};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

const TOKEN: &str = "a-token-the-stub-does-not-verify";

/// A CA and the `localhost` leaf it signed. Generated per test so nothing can expire in the repo
/// and no two tests share an anchor.
struct DevPki {
    ca_pem: String,
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
}

fn dev_pki() -> DevPki {
    let ca_key = rcgen::KeyPair::generate().expect("ca keypair");
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).expect("ca params");
    ca_params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "cadre relay test CA");
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Constrained(0));
    // `KeyCertSign` is not optional: without it webpki refuses the anchor's signature over the
    // leaf and the "trusted CA" case fails for a reason unrelated to the code under test.
    ca_params.key_usages = vec![
        rcgen::KeyUsagePurpose::KeyCertSign,
        rcgen::KeyUsagePurpose::CrlSign,
        rcgen::KeyUsagePurpose::DigitalSignature,
    ];
    let ca = ca_params.self_signed(&ca_key).expect("self-signed ca");

    let leaf_key = rcgen::KeyPair::generate().expect("leaf keypair");
    let mut leaf_params =
        rcgen::CertificateParams::new(vec!["localhost".to_owned()]).expect("leaf params");
    leaf_params
        .subject_alt_names
        .push(rcgen::SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    leaf_params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let leaf = leaf_params
        .signed_by(&leaf_key, &ca, &ca_key)
        .expect("ca-signed leaf");

    DevPki {
        ca_pem: ca.pem(),
        chain: vec![leaf.der().clone(), ca.der().clone()],
        key: PrivateKeyDer::try_from(leaf_key.serialize_der()).expect("pkcs#8 key"),
    }
}

/// What the stub saw. None of it is reachable without a completed TLS handshake.
#[derive(Default)]
struct Observed {
    tls_version: Mutex<Option<String>>,
    /// The `hello` envelope, as it arrived.
    hello: Mutex<Option<Envelope>>,
    /// The request path of the WebSocket upgrade, so the versioned-path logic is checked to
    /// survive the TLS wrapping too.
    path: Mutex<Option<String>>,
}

/// A relay stub that answers §3 and refuses plaintext.
// `result_large_err` fires on the `accept_hdr_async` callback below, whose `Result` type is
// tungstenite's (`http::Response<Option<String>>` in the error arm) and not this file's to shrink.
// The callback runs once per connection in a test.
#[allow(clippy::result_large_err)]
async fn start_tls_relay(pki: &DevPki) -> (u16, Arc<Observed>) {
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("protocol versions")
    .with_no_client_auth()
    .with_single_cert(pki.chain.clone(), pki.key.clone_key())
    .expect("server certificate");

    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let observed = Arc::new(Observed::default());

    let seen = Arc::clone(&observed);
    tokio::spawn(async move {
        loop {
            let Ok((socket, _peer)) = listener.accept().await else {
                return;
            };
            let acceptor = acceptor.clone();
            let seen = Arc::clone(&seen);
            tokio::spawn(async move {
                // The plaintext client dies on this line: `GET /relay/v1 HTTP/1.1` is not a TLS
                // ClientHello.
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                if let Some(version) = tls.get_ref().1.protocol_version() {
                    *seen.tls_version.lock().unwrap() = Some(format!("{version:?}"));
                }
                let path = Arc::new(Mutex::new(None));
                let captured = Arc::clone(&path);
                let upgrade = tokio_tungstenite::accept_hdr_async(
                    tls,
                    |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                     response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        *captured.lock().unwrap() = Some(request.uri().path().to_owned());
                        Ok(response)
                    },
                )
                .await;
                let Ok(mut websocket) = upgrade else { return };
                *seen.path.lock().unwrap() = path.lock().unwrap().clone();

                // §3: the first message must be `hello`; answer `ready` echoing its correlation
                // id. Anything else is left alone — this stub is not a conformance test.
                while let Some(Ok(message)) = websocket.next().await {
                    let Message::Text(text) = message else {
                        continue;
                    };
                    let Ok(envelope) = decode_envelope(&text) else {
                        continue;
                    };
                    if envelope.name != event::HELLO {
                        continue;
                    }
                    let id = envelope.id.clone().unwrap_or_default();
                    *seen.hello.lock().unwrap() = Some(envelope);
                    let ready = Envelope::correlated(
                        event::READY,
                        id,
                        json!({ "principal": { "kind": "user", "id": "u-tls" } }),
                    );
                    if websocket
                        .send(Message::Text(encode_envelope(&ready).into()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            });
        }
    });

    (port, observed)
}

fn options(url: String) -> RelayClientOptions {
    let mut options = RelayClientOptions::new(url);
    // One shot. A redial loop would turn "refused" into "refused, slowly, forever" and make a
    // failing assertion take the full backoff to report.
    options.reconnect.enabled = false;
    options.handshake_timeout = Duration::from_secs(5);
    options
}

/// The control that makes the success case mean something: the stub is TLS-only, so a `ws://`
/// client cannot reach it.
#[tokio::test]
async fn a_plaintext_dial_cannot_reach_the_tls_relay() {
    let pki = dev_pki();
    let (port, observed) = start_tls_relay(&pki).await;

    let outcome = RelayClient::connect(
        options(format!("ws://localhost:{port}")),
        StaticToken(TOKEN.into()),
    )
    .await;

    assert!(
        outcome.is_err(),
        "a ws:// dial completed against a TLS-only relay"
    );
    assert_eq!(
        *observed.tls_version.lock().unwrap(),
        None,
        "the stub negotiated TLS with a plaintext client, so it is not TLS-only"
    );
}

/// Verification is on by default: the stub's own CA is not a public root, so the default policy
/// refuses it — and the refusal is classified as **terminal**, not as a transient transport fault.
#[tokio::test]
async fn the_default_policy_refuses_the_stubs_certificate() {
    let pki = dev_pki();
    let (port, _observed) = start_tls_relay(&pki).await;

    let outcome = RelayClient::connect(
        options(format!("wss://localhost:{port}")),
        StaticToken(TOKEN.into()),
    )
    .await;

    match outcome {
        Err(ConnectError::Refused(CloseCause::TlsRefused(detail))) => {
            assert!(
                detail.contains("certificate"),
                "the refusal should name the certificate: {detail}"
            );
        }
        other => panic!("expected a TLS refusal, got {:?}", other.map(|(_, p, _)| p)),
    }
}

/// The escape hatch, and the evidence that a handshake really happened: the stub reports the TLS
/// version rustls agreed, and the `hello` of §3 arrived through the encrypted channel.
#[tokio::test]
async fn a_trusted_root_completes_the_handshake_over_tls() {
    let pki = dev_pki();
    let (port, observed) = start_tls_relay(&pki).await;

    let policy = TlsPolicy::platform()
        .trusting_additional_root_pem(&pki.ca_pem)
        .expect("the generated CA is valid PEM");
    let (client, principal, _events) = RelayClient::connect(
        options(format!("wss://localhost:{port}")).with_tls(policy),
        StaticToken(TOKEN.into()),
    )
    .await
    .expect("connects to a wss:// relay whose CA is trusted");

    assert_eq!(principal.kind, PrincipalKind::User);
    assert_eq!(principal.id, "u-tls");

    // The load-bearing assertion. A plaintext exchange cannot set this.
    assert_eq!(
        observed.tls_version.lock().unwrap().clone().as_deref(),
        Some("TLSv1_3"),
        "expected a real TLS 1.3 session"
    );
    // …and the credential crossed it, as §3's first message, with the versioned path intact.
    let hello = observed
        .hello
        .lock()
        .unwrap()
        .clone()
        .expect("a hello arrived");
    assert_eq!(hello.name, event::HELLO);
    assert_eq!(
        hello
            .data
            .and_then(|data| data["token"].as_str().map(str::to_owned))
            .as_deref(),
        Some(TOKEN)
    );
    assert_eq!(
        observed.path.lock().unwrap().clone().as_deref(),
        Some("/relay/v1")
    );

    client.close().await;
}

/// Adding a root is not the same as switching verification off.
#[tokio::test]
async fn trusting_an_unrelated_root_still_refuses() {
    let pki = dev_pki();
    let (port, _observed) = start_tls_relay(&pki).await;
    let unrelated = dev_pki();

    let policy = TlsPolicy::platform()
        .trusting_additional_root_pem(&unrelated.ca_pem)
        .expect("valid PEM");
    let outcome = RelayClient::connect(
        options(format!("wss://localhost:{port}")).with_tls(policy),
        StaticToken(TOKEN.into()),
    )
    .await;

    assert!(
        matches!(
            outcome,
            Err(ConnectError::Refused(CloseCause::TlsRefused(_)))
        ),
        "trusting some other CA must not verify this relay"
    );
}

/// The behaviour that replaced the old blanket `wss://` refusal: a URL this build genuinely cannot
/// reach still fails by name, before anything is dialled.
#[tokio::test]
async fn an_unreachable_url_is_refused_before_dialling() {
    // The scheme mistake. `https://` to a WebSocket client used to produce tungstenite's
    // `UnsupportedUrlScheme` with nothing to act on.
    let outcome = RelayClient::connect(
        options("https://relay.example".to_owned()),
        StaticToken(TOKEN.into()),
    )
    .await;
    match outcome {
        Err(ConnectError::Unreachable(err)) => {
            assert!(err.to_string().contains("wss://"), "{err}");
        }
        other => panic!(
            "expected a scheme refusal, got {:?}",
            other.map(|(_, p, _)| p)
        ),
    }
}

// That a `TlsRefused` is **terminal** — the reason it is a variant of its own rather than a
// `Transport` carrying rustls's words — is asserted in `client.rs`'s
// `only_recoverable_causes_are_retried`, where `is_terminal` is in scope. Restating it here
// through the public surface would only be able to compare two values for inequality, which
// proves nothing about the redial loop.
