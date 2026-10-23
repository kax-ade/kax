//! `wss://`, against a **real** TLS server generated in-process. Not a mock.
//!
//! # The false-green this file is shaped to avoid
//!
//! A TLS test that passes because it never negotiated is the classic false positive: point a
//! client at a plaintext server, let `tokio-tungstenite` fall back, watch it go green, and ship a
//! build that cannot reach a `wss://` relay. This repository has already found seven tests that
//! passed without exercising the behaviour they named.
//!
//! So the server here **only** speaks TLS — it wraps every accepted socket in a
//! [`tokio_rustls::TlsAcceptor`] before it will look at a byte — and
//! [`a_plaintext_client_cannot_reach_the_tls_server`] proves it by failing a `ws://` dial against
//! the same port. That test is the control: it is what makes the success of
//! [`an_explicitly_trusted_root_completes_a_real_handshake`] mean "TLS was negotiated" rather than
//! "something answered". On top of that, the server records the protocol version rustls actually
//! agreed and the success case asserts TLS 1.3, which cannot be produced by a plaintext exchange.
//!
//! The cases, and what each one is the evidence for:
//!
//! | dial | trust | server cert | expected |
//! |---|---|---|---|
//! | `ws://` | — | — | refused — the server requires TLS, which is what makes the row below mean something |
//! | `wss://` | default (platform store) | self-signed CA | **refused** — verification is on by default |
//! | `wss://` | that CA added explicitly | same | connects, TLS 1.3, application data flows |
//! | `wss://` | a *different* CA added | self-signed CA | refused — adding an anchor is not turning verification off |
//! | `wss://` | the right CA added | leaf named `someone-else.invalid` | refused **by name** — a trusted issuer does not excuse the wrong host |
//! | `https://` | — | — | refused before dialling, naming `wss://` |
//!
//! The last-but-one row exists because an independent review pointed out that every other case
//! used a certificate valid for the host being dialled, so a regression that stopped checking
//! server names would have gone green across the whole file.

use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{ClientCommand, SessionInput};
use cadre_transport::{ClientError, TlsPolicy, TransportClient, TransportClientOptions};
use futures::StreamExt as _;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_tungstenite::tungstenite::Message;

/// A CA, and a `localhost` server certificate it signed.
///
/// A real two-level chain rather than a bare self-signed leaf: a leaf dropped into a root store
/// happens to verify under rustls-webpki, but it is not the shape a development relay has, and a
/// test that only proved the degenerate case would not tell us the hatch works for the real one.
struct DevPki {
    ca_pem: String,
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
}

fn dev_pki() -> DevPki {
    pki_for("localhost")
}

fn pki_for(leaf_name: &str) -> DevPki {
    let ca_key = rcgen::KeyPair::generate().expect("ca keypair");
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).expect("ca params");
    ca_params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "cadre transport test CA");
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Constrained(0));
    // Without `KeyCertSign` webpki refuses the anchor's signature over the leaf, and the failure
    // reads as an ordinary unknown-issuer — which would make the "trusted root" case fail for a
    // reason that has nothing to do with the code under test.
    ca_params.key_usages = vec![
        rcgen::KeyUsagePurpose::KeyCertSign,
        rcgen::KeyUsagePurpose::CrlSign,
        rcgen::KeyUsagePurpose::DigitalSignature,
    ];
    let ca = ca_params.self_signed(&ca_key).expect("self-signed ca");

    let leaf_key = rcgen::KeyPair::generate().expect("leaf keypair");
    let mut leaf_params =
        rcgen::CertificateParams::new(vec![leaf_name.to_owned()]).expect("leaf params");
    if leaf_name == "localhost" {
        // Both names, because the dial below uses `localhost` and a reader will reasonably try
        // `127.0.0.1`; rustls builds a `ServerName::IpAddress` for the latter and would refuse a
        // certificate carrying only the DNS name. Omitted for a deliberately-wrong-name leaf,
        // which must match nothing the tests dial.
        leaf_params
            .subject_alt_names
            .push(rcgen::SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }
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

/// What the server observed. The point of recording it is that none of it can be produced by a
/// plaintext connection.
#[derive(Default)]
struct Observed {
    /// The TLS version rustls agreed, as rustls names it.
    tls_version: Mutex<Option<String>>,
    /// Text messages received after the WebSocket upgrade.
    text: Mutex<Vec<String>>,
}

/// A WebSocket server that speaks TLS and **only** TLS.
///
/// Deliberately not a [`cadre_transport::TransportServer`]: that one binds plaintext loopback by
/// construction (`server.ts:68`), which is correct for it and useless here. This is the smallest
/// thing that can refuse a plaintext client.
async fn start_tls_server(pki: &DevPki) -> (u16, Arc<Observed>) {
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("server protocol versions")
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
                // A plaintext client dies here: the first bytes it sends are `GET / HTTP/1.1`,
                // which is not a TLS ClientHello, and rustls refuses the connection outright.
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                if let Some(version) = tls.get_ref().1.protocol_version() {
                    *seen.tls_version.lock().unwrap() = Some(format!("{version:?}"));
                }
                let Ok(mut websocket) = tokio_tungstenite::accept_async(tls).await else {
                    return;
                };
                while let Some(Ok(message)) = websocket.next().await {
                    if let Message::Text(text) = message {
                        seen.text.lock().unwrap().push(text.to_string());
                    }
                }
            });
        }
    });

    (port, observed)
}

fn a_command() -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_owned(),
        session_id: "s-tls".to_owned(),
        user_id: "u-1".to_owned(),
        text: "over tls".to_owned(),
        client_msg_id: "c-tls".to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn options() -> TransportClientOptions {
    TransportClientOptions {
        connect_timeout_ms: 5_000,
    }
}

/// The control. Without this, "the `wss://` case connected" could mean the server accepted
/// plaintext and no TLS ever happened.
#[tokio::test]
async fn a_plaintext_client_cannot_reach_the_tls_server() {
    let pki = dev_pki();
    let (port, observed) = start_tls_server(&pki).await;

    let client = TransportClient::new(format!("ws://localhost:{port}"), options());
    let outcome = client.connect().await;

    assert!(
        outcome.is_err(),
        "a ws:// dial reached a TLS-only server: {outcome:?}"
    );
    assert_eq!(
        *observed.tls_version.lock().unwrap(),
        None,
        "the server negotiated TLS with a plaintext client, so it is not TLS-only"
    );
}

/// Certificate verification is **on** by default: a self-signed development CA is refused, and the
/// refusal is reported as a TLS refusal rather than as a generic connection error.
#[tokio::test]
async fn the_default_policy_refuses_a_self_signed_server() {
    let pki = dev_pki();
    let (port, _observed) = start_tls_server(&pki).await;

    // `TransportClient::new` — the default constructor, i.e. what a caller gets without thinking
    // about TLS at all.
    let client = TransportClient::new(format!("wss://localhost:{port}"), options());
    let outcome = client.connect().await;

    match outcome {
        Err(ClientError::Tls { detail, .. }) => {
            // rustls's own words. Asserted loosely on purpose: the exact spelling is rustls's to
            // change, but a refusal that does not mention the certificate is one an operator
            // cannot act on.
            assert!(
                detail.contains("certificate"),
                "the refusal should name the certificate: {detail}"
            );
        }
        other => panic!("expected a TLS refusal, got {other:?}"),
    }
}

/// The escape hatch, and the proof that a handshake actually happened.
#[tokio::test]
async fn an_explicitly_trusted_root_completes_a_real_handshake() {
    let pki = dev_pki();
    let (port, observed) = start_tls_server(&pki).await;

    let policy = TlsPolicy::platform()
        .trusting_additional_root_pem(&pki.ca_pem)
        .expect("the generated CA is a valid PEM");
    let client = TransportClient::with_tls(format!("wss://localhost:{port}"), options(), policy);
    client
        .connect()
        .await
        .expect("connects over TLS to a server whose CA is trusted");

    client.send(&a_command());

    // Application data over the encrypted channel. Polled rather than awaited on a channel because
    // the server records into a `Mutex<Vec<_>>`, the same shape `tests/support` uses.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while observed.text.lock().unwrap().is_empty() {
        assert!(
            std::time::Instant::now() < deadline,
            "no application data crossed the TLS channel"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // The load-bearing assertion: a version rustls negotiated. A plaintext exchange cannot set
    // this, so its presence is the evidence that TLS was really performed.
    let version = observed.tls_version.lock().unwrap().clone();
    assert_eq!(
        version.as_deref(),
        Some("TLSv1_3"),
        "expected a real TLS 1.3 session"
    );

    let text = observed.text.lock().unwrap().clone();
    assert_eq!(
        text,
        vec![cadre_transport::encode_client_command(&a_command())]
    );

    client.close().await;
}

/// The other half of the hatch: adding a root does not switch verification off. A *different* CA
/// than the server's is trusted, and the connection is still refused.
#[tokio::test]
async fn an_unrelated_trusted_root_does_not_make_verification_pass() {
    let pki = dev_pki();
    let (port, _observed) = start_tls_server(&pki).await;
    let unrelated = dev_pki();

    let policy = TlsPolicy::platform()
        .trusting_additional_root_pem(&unrelated.ca_pem)
        .expect("valid PEM");
    let client = TransportClient::with_tls(format!("wss://localhost:{port}"), options(), policy);

    assert!(
        matches!(client.connect().await, Err(ClientError::Tls { .. })),
        "trusting some other CA must not verify this server"
    );
}

/// Trusting the CA is not the same as trusting whatever it signed: the name still has to match.
///
/// Added after an independent review pointed out that every other case here uses a certificate
/// valid for the host being dialled, so a regression that stopped checking server names would have
/// gone green across the whole file. The CA below **is** trusted; only the leaf's SAN is wrong.
#[tokio::test]
async fn a_trusted_ca_does_not_excuse_the_wrong_host_name() {
    let pki = pki_for("someone-else.invalid");
    let (port, observed) = start_tls_server(&pki).await;

    let policy = TlsPolicy::platform()
        .trusting_additional_root_pem(&pki.ca_pem)
        .expect("valid PEM");
    let client = TransportClient::with_tls(format!("wss://localhost:{port}"), options(), policy);

    match client.connect().await {
        Err(ClientError::Tls { detail, .. }) => {
            // The exact rustls sentence, because it is the evidence: `NotValidForName` can only be
            // reached **after** the chain verified against the trusted anchor. An `UnknownIssuer`
            // here would mean the CA was not trusted and the test proved nothing about names.
            assert!(
                detail.contains("certificate not valid for name \"localhost\""),
                "expected a name mismatch, got: {detail}"
            );
            assert!(detail.contains("someone-else.invalid"), "{detail}");
        }
        other => panic!("expected a name-mismatch refusal, got {other:?}"),
    }
    // The server does *not* record a negotiated version here, and that is correct rather than a
    // gap: the client aborts on the certificate before sending its Finished, so the server's
    // `accept()` never completes. The assertion above is the stronger evidence anyway.
    assert_eq!(*observed.tls_version.lock().unwrap(), None);
}

/// A scheme this client cannot speak is refused before anything is dialled, and the message says
/// which scheme was meant.
#[tokio::test]
async fn a_non_websocket_scheme_is_refused_by_name() {
    let client = TransportClient::new("https://relay.example/relay/v1", options());
    match client.connect().await {
        Err(ClientError::Tls { detail, .. }) => {
            assert!(detail.contains("wss://"), "{detail}");
        }
        other => panic!("expected a scheme refusal, got {other:?}"),
    }
}
