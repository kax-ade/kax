//! The daemon identity challenge (#995 §1): a local client makes the listener prove it holds the
//! loopback token **before** the client hands the token over.
//!
//! See `docs/superpowers/specs/2026-10-26-daemon-identity-and-key-binding-proofs.md`. In short:
//!
//! 1. the client sends `daemon.challenge { nonce }` and then a pre-auth `daemon.info`;
//! 2. a current daemon answers the challenge first (frames are answered in order) with
//!    `HMAC-SHA256(token, "cadre-daemon-identity:v1:<port>:<nonce>")`, then the info, redacted;
//! 3. an older daemon drops the challenge and answers only the info, which then still carries its
//!    boot nonce -- the **legacy path**, accepted only when that nonce is the one `daemon.lock`
//!    records.
//!
//! The helper waits for the `daemon.info.result` in both cases, so it is consumed here and no
//! caller that subscribes afterwards sees the pre-auth (redacted) copy.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonChallengeCmd, DaemonEvent, DaemonInfoCmd,
};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};

use crate::session_transport::SessionTransport;

/// The transcript's domain prefix. Pinned against the TypeScript (`packages/transport/src/identity.ts`).
pub const IDENTITY_TRANSCRIPT_PREFIX: &str = "cadre-daemon-identity:v1:";

/// The bounds `DaemonChallengeCmd.nonce` carries in the schema, in characters. A challenge outside
/// them is not answered (#995 §1 review).
pub const CHALLENGE_NONCE_MIN: usize = 16;
/// See [`CHALLENGE_NONCE_MIN`].
pub const CHALLENGE_NONCE_MAX: usize = 128;

/// How long a client waits for the listener to answer before refusing to send the token.
pub const IDENTITY_TIMEOUT_MS: u64 = 5_000;

/// What a local client holds for this machine's daemon: the token, and the boot nonce
/// `daemon.lock` records (needed only for an older daemon that cannot answer the challenge).
#[derive(Clone, PartialEq, Eq)]
pub struct LoopbackCredentials {
    /// The loopback capability token from `daemon.lock`.
    pub token: String,
    /// The boot nonce `daemon.lock` records; only consulted for a daemon that predates #995.
    pub boot_nonce: Option<String>,
}

impl std::fmt::Debug for LoopbackCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the token: this type can reach a log.
        f.debug_struct("LoopbackCredentials")
            .field("boot_nonce", &self.boot_nonce)
            .finish_non_exhaustive()
    }
}

/// `cadre-daemon-identity:v1:<port>:<nonce>`.
#[must_use]
pub fn identity_transcript(port: u16, nonce: &str) -> String {
    format!("{IDENTITY_TRANSCRIPT_PREFIX}{port}:{nonce}")
}

/// The daemon's answer: base64 `HMAC-SHA256(key = token, message = transcript)`.
#[must_use]
pub fn identity_proof(token: &str, port: u16, nonce: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    let tag = hmac::sign(&key, identity_transcript(port, nonce).as_bytes());
    base64::engine::general_purpose::STANDARD.encode(tag.as_ref())
}

/// Whether `proof` answers `nonce` on `port` under `token`. Constant time (`ring::hmac::verify`).
#[must_use]
pub fn identity_proof_matches(token: &str, port: u16, nonce: &str, proof: &str) -> bool {
    let Ok(tag) = base64::engine::general_purpose::STANDARD.decode(proof) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    hmac::verify(&key, identity_transcript(port, nonce).as_bytes(), &tag).is_ok()
}

/// 32 fresh random bytes, base64. One per connection.
///
/// # Panics
///
/// If the OS random source fails, which nothing in this process can recover from.
#[must_use]
pub fn new_challenge_nonce() -> String {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .expect("the OS random source is available");
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// How the listener was accepted as the daemon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentityVerdict {
    /// It answered the challenge with the token's HMAC.
    Proven,
    /// It ignored the challenge (a daemon that predates #995) and reported the boot nonce
    /// `daemon.lock` records. The compatibility window; see the design note.
    LegacyNonceMatched,
}

/// Why the token was **not** sent.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum IdentityError {
    /// Something answered, and it is not the daemon that minted the token.
    #[error("the process on {url} could not prove it is the CADRE daemon; the loopback token was not sent")]
    NotTheDaemon {
        /// The URL that was dialled.
        url: String,
    },
    /// Nothing answered in time.
    #[error("the process on {url} did not answer the daemon identity challenge; the loopback token was not sent")]
    NoAnswer {
        /// The URL that was dialled.
        url: String,
    },
    /// The URL is not this machine's daemon address, so the token is never sent there.
    #[error(
        "{url} is not a ws://127.0.0.1:<port> daemon address; the loopback token was not sent"
    )]
    NotLoopback {
        /// The URL that was dialled.
        url: String,
    },
}

/// The port of a `ws://127.0.0.1:<port>` URL; `None` for anything else.
#[must_use]
pub fn loopback_port(url: &str) -> Option<u16> {
    let rest = url
        .get(..5)
        .filter(|scheme| scheme.eq_ignore_ascii_case("ws://"))
        .map(|_| &url[5..])?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let (host, port) = authority.split_once(':')?;
    if host != "127.0.0.1" || port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port.parse().ok().filter(|port| *port != 0)
}

/// Challenge the listener behind an already-connected `client`, and decide whether it is the
/// daemon `credentials` belong to. Sends nothing secret.
///
/// # Errors
///
/// See [`IdentityError`]. On any error the caller must not send the token.
pub async fn verify_daemon_identity(
    client: &dyn SessionTransport,
    url: &str,
    credentials: &LoopbackCredentials,
    timeout_ms: u64,
) -> Result<IdentityVerdict, IdentityError> {
    let port = loopback_port(url).ok_or_else(|| IdentityError::NotLoopback {
        url: url.to_owned(),
    })?;
    let nonce = new_challenge_nonce();

    // (proof seen before the info, the info's nonce)
    type Seen = (Option<String>, String);
    let (tx, rx) = tokio::sync::oneshot::channel::<Seen>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let proof: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let expected_nonce = nonce.clone();
    let seen_proof = Arc::clone(&proof);
    let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| match event {
        DaemonEvent::DaemonChallengeResult(result) if result.nonce == expected_nonce => {
            let mut slot = seen_proof.lock().expect("identity proof slot");
            if slot.is_none() {
                *slot = Some(result.proof.clone());
            }
        }
        DaemonEvent::DaemonInfoResult(info) => {
            if let Some(tx) = tx.lock().expect("identity channel").take() {
                let proof = seen_proof.lock().expect("identity proof slot").clone();
                let _ = tx.send((proof, info.nonce.clone()));
            }
        }
        _ => {}
    }));

    client.send(&ClientCommand::DaemonChallengeCmd(DaemonChallengeCmd {
        r#type: DaemonChallengeCmd::TYPE.to_owned(),
        nonce: nonce.clone(),
    }));
    client.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
        r#type: DaemonInfoCmd::TYPE.to_owned(),
    }));

    let Ok(Ok((proof, info_nonce))) =
        tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await
    else {
        return Err(IdentityError::NoAnswer {
            url: url.to_owned(),
        });
    };
    let refused = || IdentityError::NotTheDaemon {
        url: url.to_owned(),
    };
    match proof {
        // A listener that answers the challenge is held to it: a wrong proof is never rescued by
        // the legacy path, or an impostor would answer garbage and fall through to it.
        Some(proof) => identity_proof_matches(&credentials.token, port, &nonce, &proof)
            .then_some(IdentityVerdict::Proven)
            .ok_or_else(refused),
        None => match &credentials.boot_nonce {
            Some(expected)
                if !expected.is_empty()
                    && info_nonce != cadre_protocol::DAEMON_INFO_REDACTED
                    && bool::from(subtle::ConstantTimeEq::ct_eq(
                        expected.as_bytes(),
                        info_nonce.as_bytes(),
                    )) =>
            {
                Ok(IdentityVerdict::LegacyNonceMatched)
            }
            _ => Err(refused()),
        },
    }
}

/// [`verify_daemon_identity`], then send `hello` carrying the token. The one way a loopback
/// client in this workspace should present it.
///
/// # Errors
///
/// As [`verify_daemon_identity`]; the hello is not sent.
pub async fn present_loopback_token(
    client: &dyn SessionTransport,
    url: &str,
    credentials: &LoopbackCredentials,
    mut hello: ClientHello,
    timeout_ms: u64,
) -> Result<IdentityVerdict, IdentityError> {
    let verdict = verify_daemon_identity(client, url, credentials, timeout_ms).await?;
    hello.token = Some(credentials.token.clone());
    client.send(&ClientCommand::ClientHello(hello));
    Ok(verdict)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vector `packages/transport/src/identity.test.ts` pins too, computed independently
    /// (Python's `hmac`), so neither implementation is checked only against itself.
    #[test]
    fn the_proof_matches_the_pinned_vector() {
        let nonce = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
        assert_eq!(
            identity_transcript(7878, nonce),
            format!("cadre-daemon-identity:v1:7878:{nonce}")
        );
        assert_eq!(
            identity_proof("test-token-0995", 7878, nonce),
            "ZsTE6DW1oXcjXaBkSE1mVgoVCH2Qu3yAveM44bRwPuE="
        );
    }

    #[test]
    fn a_proof_binds_the_token_the_port_and_the_nonce() {
        let proof = identity_proof("t", 7878, "n");
        assert!(identity_proof_matches("t", 7878, "n", &proof));
        assert!(!identity_proof_matches("u", 7878, "n", &proof));
        assert!(!identity_proof_matches("t", 7879, "n", &proof));
        assert!(!identity_proof_matches("t", 7878, "m", &proof));
        assert!(!identity_proof_matches("t", 7878, "n", "not base64!"));
        assert!(!identity_proof_matches("t", 7878, "n", ""));
    }

    #[test]
    fn nonces_are_fresh_and_32_bytes() {
        let a = new_challenge_nonce();
        assert_ne!(a, new_challenge_nonce());
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(a)
                .unwrap()
                .len(),
            32
        );
    }

    #[test]
    fn only_a_ws_127_0_0_1_url_has_a_loopback_port() {
        assert_eq!(loopback_port("ws://127.0.0.1:7878"), Some(7878));
        assert_eq!(loopback_port("WS://127.0.0.1:7878/x"), Some(7878));
        for url in [
            "ws://localhost:7878",
            "ws://[::1]:7878",
            "wss://127.0.0.1:7878",
            "ws://127.0.0.1",
            "ws://127.0.0.1:0",
            "ws://u@127.0.0.1:7878",
            "ws://127.0.0.10:7878",
        ] {
            assert_eq!(loopback_port(url), None, "{url}");
        }
    }
}
