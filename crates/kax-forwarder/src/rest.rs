//! The relay's REST surface, as `forwarder.ts` uses it: challenge/verify, the owner lookup, the
//! share list, and ICE servers.
//!
//! # Why this is a separate object with an injected transport
//!
//! The TypeScript takes `fetchImpl?: typeof fetch` and its tests pass a `vi.fn`. Rust has no
//! ambient `fetch`, so the option becomes a requirement — and rather than inventing a second
//! injection point, this reuses [`kax_archive::HttpTransport`], which exists for exactly this
//! reason and whose docs argue the case: a daemon with one HTTP client for archive traffic and
//! another for the uplink has two proxy configurations, two TLS trust stores and two sets of
//! timeouts, and the one that silently disagrees is whichever nobody is watching.
//!
//! # The credential is minted, not held
//!
//! [`RelayRest::authenticate`] runs a fresh challenge/verify **per call**, and
//! [`crate::forwarder::RelayForwarder`] hands it to `kax-relay-client` as the `TokenSource`, which
//! re-invokes it on every connection attempt. That is not belt-and-braces: a reconnect after an
//! outage longer than the token TTL is precisely the case where the token from the first connect no
//! longer works, and the relay's refusal for an expired token is the same uniform `4401` as its
//! refusal for a principal that may not be here at all. A stored token would work until the first
//! long outage and then fail as an unexplained redial loop.
//!
//! # Every bearer call reads one token cache, and none keeps its own copy
//!
//! The socket's token is minted per connection attempt, but the REST calls beside it run long after
//! the connection that minted it: the grantee poll re-reads `/owner` and `/shares` every minute for
//! as long as the uplink stays up, and the relay's machine tokens live five minutes. Before this
//! cache, each caller held the token from the last connect, so an uplink that stayed connected past
//! the TTL got `401` from every poll until it next reconnected -- and the owner and share list,
//! which share revocation (#870) and root pinning (#924) depend on, quietly stopped refreshing.
//!
//! So [`RelayRest`] owns the one [`TokenCache`] that every bearer route, *and* the relay client's
//! `TokenSource`, go through:
//!
//! - **Replaced before it expires.** A cached token is re-minted once 80% of its own lifetime
//!   (`exp - iat`, both relay-clock, so local clock skew does not matter) has passed.
//! - **Re-authenticated once on a `401`**, then retried once. A second `401` is returned to the
//!   caller: the relay also answers `401` for an owner with no live devices, which no fresh token
//!   will fix, so retrying again would be a loop.
//! - **Minted by one caller at a time.** Concurrent callers that find the token due wait for the
//!   one mint in flight instead of each running challenge/verify.
//!
//! # `/machines/:id/shares` answering anything but 2xx is not an error
//!
//! It is "this relay does not do sharing", and the TypeScript returns `null` for it so that the
//! machine keeps running with the owner as its only grantee. Reproduced exactly: [`RelayRest::shares`]
//! answers `Ok(None)` for a route the relay does not have (`404`/`405`/`501`). Treating that as an
//! error would take a daemon offline against an older relay. Any other refusal -- a `401` that
//! survives a re-authentication, a `5xx` -- is a list this machine failed to read, and is returned
//! as an error so the forwarder can report that the refresh is not happening.

use kax_archive::{HttpRequest, HttpTransport};
use kax_protocol::generated::{
    IceServer, IceServersResponse, KeyGrant, MachineOwnerResponse, MachineShareInfo,
    SignedShareManifest,
};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;

fn machine_url(relay_url: &str, machine_id: &str, suffix: &str) -> String {
    format!(
        "{relay_url}/machines/{}/{}",
        encode_path_segment(machine_id),
        suffix
    )
}

fn encode_path_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    encoded
}

/// The share of a token's lifetime after which it is replaced rather than presented again, as a
/// fraction `NUM / DEN`. A five-minute token is re-minted after four minutes: early enough that a
/// request in flight at the boundary does not carry a credential that expires under it, late enough
/// that a poll every thirty seconds costs one challenge/verify per four minutes.
const REFRESH_AFTER_NUM: u32 = 4;
const REFRESH_AFTER_DEN: u32 = 5;

/// What a REST call can fail with.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RelayRestError {
    /// The relay verified the signature but this device was signed out.
    #[error("this device was revoked")]
    DeviceRevoked,
    /// Only the operator can restore this account.
    #[error("this account is suspended")]
    AccountSuspended,
    /// The exchange did not happen: DNS, TCP, TLS, a proxy.
    #[error("relay {route} failed to reach the relay: {detail}")]
    Transport {
        /// Which call.
        route: &'static str,
        /// What the transport said.
        detail: String,
    },
    /// The relay answered, and said no.
    #[error("relay {route} failed: {status}")]
    Status {
        /// Which call.
        route: &'static str,
        /// The HTTP status it answered with.
        status: u16,
    },
    /// The relay answered 2xx with a body this client cannot read.
    #[error("relay {route} returned a body that did not parse: {detail}")]
    Body {
        /// Which call.
        route: &'static str,
        /// The parse failure.
        detail: String,
    },
    /// The machine's own secret key could not sign the challenge.
    #[error("could not sign the relay challenge: {0}")]
    Signing(String),
}

/// The relay's REST surface for one machine.
///
/// Clones share one [`TokenCache`], which is the point: the uplink's `TokenSource` and its REST
/// calls hold clones of the same `RelayRest`, and a token either of them mints is the one both use.
#[derive(Clone)]
pub struct RelayRest {
    relay_url: String,
    machine_id: String,
    public_key: String,
    secret_key: String,
    http: Arc<dyn HttpTransport>,
    tokens: Arc<TokenCache>,
    pub(crate) credential_refusal: Option<tokio::sync::watch::Sender<Option<RelayRestError>>>,
}

/// The one bearer token every call on a [`RelayRest`] (and its clones) presents. See the module
/// docs.
#[derive(Default)]
struct TokenCache {
    current: Mutex<Option<CachedToken>>,
    /// Bumped on every store. A `401` is answered by comparing generations, never token bytes: the
    /// relay's JWTs carry no unique id and second-resolution `iat`, and Ed25519 signs
    /// deterministically, so two mints in the same second are the *same string* -- and a
    /// byte comparison would then make every concurrent refused caller mint again.
    generation: std::sync::atomic::AtomicU64,
    /// Held across a mint, so concurrent callers that find the token due run one challenge/verify
    /// between them. A `tokio` mutex because it is held across the two requests.
    minting: tokio::sync::Mutex<()>,
}

struct CachedToken {
    token: String,
    generation: u64,
    /// When to stop presenting it and mint a replacement. `None` for a token whose lifetime could
    /// not be read, which is then replaced only on a `401`.
    refresh_at: Option<Instant>,
}

/// A token and the cache generation it was stored under.
type Bearer = (String, u64);

impl TokenCache {
    fn fresh(&self) -> Option<Bearer> {
        let current = self.current.lock().expect("token cache mutex poisoned");
        let cached = current.as_ref()?;
        match cached.refresh_at {
            Some(at) if Instant::now() >= at => None,
            _ => Some((cached.token.clone(), cached.generation)),
        }
    }

    fn current(&self) -> Option<Bearer> {
        self.current
            .lock()
            .expect("token cache mutex poisoned")
            .as_ref()
            .map(|cached| (cached.token.clone(), cached.generation))
    }

    fn store(&self, token: &str, minted: Instant) -> u64 {
        let generation = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        *self.current.lock().expect("token cache mutex poisoned") = Some(CachedToken {
            token: token.to_owned(),
            generation,
            refresh_at: token_lifetime(token).and_then(|lifetime| {
                lifetime
                    .checked_mul(REFRESH_AFTER_NUM)
                    .and_then(|scaled| scaled.checked_div(REFRESH_AFTER_DEN))
                    .and_then(|delay| minted.checked_add(delay))
            }),
        });
        generation
    }
}

/// How long a relay JWT is valid for: `exp - iat`, read without verifying the signature.
///
/// Unverified on purpose, and harmless: this only decides *when this process asks for a new token*,
/// and the relay verifies every token it is shown. Both claims come from the relay's clock, so the
/// difference is immune to this machine's clock being wrong, which `exp - now` is not. A token with
/// no readable `iat`/`exp`, or a non-positive difference, answers `None`, and the caller then falls
/// back to replacing it on a `401` alone.
fn token_lifetime(token: &str) -> Option<Duration> {
    use base64::Engine as _;
    #[derive(serde::Deserialize)]
    struct Claims {
        iat: i64,
        exp: i64,
    }
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let claims: Claims = serde_json::from_slice(&bytes).ok()?;
    let seconds = claims.exp.checked_sub(claims.iat)?;
    u64::try_from(seconds)
        .ok()
        .filter(|seconds| *seconds > 0)
        .map(Duration::from_secs)
}

impl std::fmt::Debug for RelayRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The secret key is deliberately not a field here. A `Debug` that printed it would put an
        // ed25519 identity into whatever log line printed the options struct.
        f.debug_struct("RelayRest")
            .field("relay_url", &self.relay_url)
            .field("machine_id", &self.machine_id)
            .finish_non_exhaustive()
    }
}

impl RelayRest {
    /// Build the REST client. `relay_url` is the `http(s)://` origin, with or without a trailing
    /// slash.
    #[must_use]
    pub fn new(
        relay_url: impl Into<String>,
        machine_id: impl Into<String>,
        public_key: impl Into<String>,
        secret_key: impl Into<String>,
        http: Arc<dyn HttpTransport>,
    ) -> Self {
        Self {
            relay_url: relay_url.into().trim_end_matches('/').to_owned(),
            machine_id: machine_id.into(),
            public_key: public_key.into(),
            secret_key: secret_key.into(),
            http,
            tokens: Arc::new(TokenCache::default()),
            credential_refusal: None,
        }
    }

    /// Share the permanent refusal of a saved credential with every machine
    /// using that credential. A new connection must use a fresh channel.
    #[must_use]
    pub fn with_credential_refusal(
        mut self,
        channel: tokio::sync::watch::Sender<Option<RelayRestError>>,
    ) -> Self {
        self.credential_refusal = Some(channel);
        self
    }

    /// The origin REST calls are made against.
    #[must_use]
    pub fn relay_url(&self) -> &str {
        &self.relay_url
    }

    /// The WebSocket origin for the same relay: `http` → `ws`, `https` → `wss`, anything else left
    /// alone.
    ///
    /// Left alone rather than rewritten to `ws://` for an unrecognised scheme, because a caller who
    /// already passed `ws://` means it, and silently downgrading an unknown scheme to plaintext is
    /// the failure mode that is invisible until someone reads a packet capture.
    #[must_use]
    pub fn websocket_url(&self) -> String {
        websocket_origin(&self.relay_url)
    }

    /// Challenge → sign → verify → JWT, **always a new one**, which then becomes the token every
    /// bearer call on this `RelayRest` presents.
    ///
    /// The relay client's `TokenSource` calls this per connection attempt and needs a genuinely new
    /// credential each time (see the module docs), so this never answers from the cache.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`] for any leg. Unlike an expired token, a suspended account or
    /// revoked key cannot be repaired by minting again for the same pool.
    pub async fn authenticate(&self) -> Result<String, RelayRestError> {
        let _minting = self.tokens.minting.lock().await;
        Ok(self.mint().await?.0)
    }

    /// The token to present now: the cached one while it is fresh, otherwise a new one.
    async fn bearer(&self) -> Result<Bearer, RelayRestError> {
        if let Some(token) = self.tokens.fresh() {
            return Ok(token);
        }
        let _minting = self.tokens.minting.lock().await;
        // Re-read under the lock: whoever held it may have just minted.
        if let Some(token) = self.tokens.fresh() {
            return Ok(token);
        }
        self.mint().await
    }

    /// A replacement for the token stored under generation `rejected`, which the relay just
    /// answered `401` to. If another caller has already replaced it, that replacement is used
    /// rather than minting a second one.
    async fn reauthenticate(&self, rejected: u64) -> Result<String, RelayRestError> {
        let _minting = self.tokens.minting.lock().await;
        match self.tokens.current() {
            Some((token, generation)) if generation != rejected => Ok(token),
            _ => Ok(self.mint().await?.0),
        }
    }

    /// The challenge/verify exchange itself, storing its result. Callers hold `tokens.minting`.
    async fn mint(&self) -> Result<Bearer, RelayRestError> {
        // A fleet shares one key, including the background WebSocket token sources.
        if let Some(error) = self
            .credential_refusal
            .as_ref()
            .and_then(|channel| channel.borrow().clone())
        {
            return Err(error);
        }
        const CHALLENGE: &str = "POST /auth/challenge";
        const VERIFY: &str = "POST /auth/verify";
        let started = Instant::now();

        let challenge = self
            .send(
                CHALLENGE,
                "POST",
                &format!("{}/auth/challenge", self.relay_url),
                Some(serde_json::json!({ "publicKey": self.public_key })),
            )
            .await?;
        let challenge: ChallengeResponse = parse(CHALLENGE, &challenge)?;
        // A sign-in signs the nonce's bytes as they are, so anything but the relay's 32 random
        // bytes is refused before it is signed: a relay that sent the bytes of a key-binding
        // transcript would otherwise get a binding proof out of a sign-in (#995 §2).
        if !kax_crypto::is_challenge_nonce(&challenge.nonce) {
            return Err(RelayRestError::Signing(
                "the relay issued a malformed challenge nonce".to_string(),
            ));
        }

        let signature = kax_crypto::sign_detached(&challenge.nonce, &self.secret_key)
            .map_err(|err| RelayRestError::Signing(err.to_string()))?;

        let verified = self
            .send(
                VERIFY,
                "POST",
                &format!("{}/auth/verify", self.relay_url),
                Some(serde_json::json!({
                    "challengeId": challenge.challenge_id,
                    "signature": signature,
                })),
            )
            .await?;
        let verified: VerifyResponse = parse(VERIFY, &verified)?;
        // The lifetime is counted from before the exchange rather than after it, so a slow verify
        // makes the refresh slightly early rather than slightly late.
        let generation = self.tokens.store(&verified.token, started);
        Ok((verified.token, generation))
    }

    /// `GET url` with the current bearer; on a `401`, re-authenticate **once** and send again.
    ///
    /// The second response is returned whatever it is. One retry is enough for the case it exists
    /// for -- a token that expired or was rotated -- and any more would turn a refusal no token can
    /// fix (the relay's uniform `401` for "not yours" and for an owner with no devices) into a loop.
    async fn authorized_get(
        &self,
        route: &'static str,
        url: &str,
    ) -> Result<kax_archive::HttpResponse, RelayRestError> {
        let (token, generation) = self.bearer().await?;
        let response = self.get_with(route, url, &token).await?;
        if response.status != 401 {
            return Ok(response);
        }
        let fresh = self.reauthenticate(generation).await?;
        self.get_with(route, url, &fresh).await
    }

    async fn get_with(
        &self,
        route: &'static str,
        url: &str,
        token: &str,
    ) -> Result<kax_archive::HttpResponse, RelayRestError> {
        self.http
            .send(HttpRequest {
                method: "GET",
                url: url.to_owned(),
                headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
                body: None,
            })
            .await
            .map_err(|err| RelayRestError::Transport {
                route,
                detail: err.to_string(),
            })
    }

    /// Answer the relay's proof-of-possession challenge (§3, issue #153).
    ///
    /// # The same key, one layer up
    ///
    /// [`Self::authenticate`] already signs a nonce with this key to *get* the token; the token now
    /// carries `cnf.jkt`, the thumbprint of that key, and the relay makes the socket prove
    /// possession of it again before admitting the connection. So this is not a second credential
    /// — it is the same one, presented on the seam where a stolen bearer token used to be enough.
    ///
    /// # What is signed, and what is not taken from the relay
    ///
    /// [`kax_relay_client::possession_transcript`] folds a fixed domain prefix and **this
    /// forwarder's own `machine_id`** in with the relay's nonce. The machine id comes from local
    /// configuration on purpose: the only thing the peer contributes to what this key signs is 32
    /// bytes of randomness inside a message shape it does not control.
    ///
    /// No network call, so this cannot fail for an outage; the only failure is a secret key this
    /// process cannot sign with, which is a misconfiguration.
    ///
    /// # Errors
    ///
    /// [`RelayRestError::Signing`] if the configured secret key cannot produce a signature.
    pub fn prove_possession(&self, nonce: &str) -> Result<kax_relay_client::Proof, RelayRestError> {
        let transcript = kax_relay_client::possession_transcript(&self.machine_id, nonce);
        // `sign_detached` takes its message base64-encoded, as the whole `@kax/crypto` surface
        // does; the relay signs and verifies the decoded bytes.
        let signature =
            kax_crypto::sign_detached(&kax_crypto::b64_encode(&transcript), &self.secret_key)
                .map_err(|err| RelayRestError::Signing(err.to_string()))?;
        Ok(kax_relay_client::Proof {
            public_key: self.public_key.clone(),
            signature,
        })
    }

    /// `GET /machines/:id/owner`. The owner is the first grantee and the only one a machine always
    /// has.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`]. Unlike [`Self::shares`], a failure here is fatal to `start`: a machine
    /// that does not know its owner would publish a hello nobody can decrypt, which is
    /// indistinguishable on every client from a machine that is offline.
    pub async fn owner(&self) -> Result<MachineOwnerResponse, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/owner";
        let url = machine_url(&self.relay_url, &self.machine_id, "owner");
        let response = self.authorized_get(ROUTE, &url).await?;
        if !response.ok() {
            return Err(RelayRestError::Status {
                route: ROUTE,
                status: response.status,
            });
        }
        parse(ROUTE, &response.body)
    }

    /// `GET /machines/:id/shares`, filtered to this machine.
    ///
    /// `Ok(None)` means the relay does not have the route -- `404`, `405` or `501`, an older relay
    /// with no sharing -- and the caller keeps running with the owner alone. See the module docs.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`] when the request did not happen, a token could not be minted, or the
    /// relay answered any other refusal -- a `401` that survived a re-authentication, a `5xx`, a
    /// `429`. Those are a share list this machine *failed* to read, not one it does not have, and
    /// reporting them as `Ok(None)` would let a stale grantee set pass for a refreshed one.
    pub async fn shares(&self) -> Result<Option<Vec<MachineShareInfo>>, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/shares";
        let url = machine_url(&self.relay_url, &self.machine_id, "shares");
        let response = self.authorized_get(ROUTE, &url).await?;
        if matches!(response.status, 404 | 405 | 501) {
            return Ok(None);
        }
        if !response.ok() {
            return Err(RelayRestError::Status {
                route: ROUTE,
                status: response.status,
            });
        }
        // Each entry is validated and **filtered by machine id**, exactly as the TypeScript's
        // `safeParse` + `machineId === options.machineId` does. An entry that fails either is
        // dropped rather than failing the whole list: one malformed share must not cost this
        // machine every other grantee.
        let raw: Vec<serde_json::Value> = parse(ROUTE, &response.body)?;
        let shares = raw
            .into_iter()
            .filter_map(|value| serde_json::from_value::<MachineShareInfo>(value).ok())
            .filter(|share| share.machine_id == self.machine_id)
            .collect();
        Ok(Some(shares))
    }

    /// `GET /machines/:id/keys` — the grants addressed to **this** principal.
    ///
    /// The client half of the uplink's `POST /machines/:id/key-grants`: the relay stores one grant
    /// per (machine, grantee, keyId) and serves a reader only its own, epoch-ascending.
    ///
    /// # The looseness this reproduces, and why it is not tidiness
    ///
    /// `relay-client.ts:572-576` reads the body as `unknown[]` and runs `KeyGrant.safeParse` **per
    /// element**, keeping what parses. A `Vec<KeyGrant>` here would be strictly stricter: one row a
    /// newer relay grew a member of — or one row from a machine mid-migration — would fail the whole
    /// response and leave this client with **no keys at all**, which renders as a machine whose
    /// sessions never decrypt rather than as an error anybody can read. So the list is
    /// `Vec<Value>` + `filter_map`, exactly as [`Self::shares`] does for the same reason.
    ///
    /// A non-2xx is `Ok(Vec::new())` rather than an error, which is `relay-client.ts`'s
    /// `if (!res.ok) return;` — a grant fetch that fails is a race the next one fixes, not a reason
    /// to fail a connect that has already succeeded.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`] when the request did not happen, a token could not be minted, or the
    /// relay still answered `401` after a re-authentication -- a credential that stays refused is
    /// worth a line, where any other refusal is a race the next fetch fixes.
    pub async fn key_grants(&self) -> Result<Vec<KeyGrant>, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/keys";
        let url = machine_url(&self.relay_url, &self.machine_id, "keys");
        let response = self.authorized_get(ROUTE, &url).await?;
        if response.status == 401 {
            return Err(RelayRestError::Status {
                route: ROUTE,
                status: 401,
            });
        }
        if !response.ok() {
            return Ok(Vec::new());
        }
        // A body that is not an array at all is also `[]`: the TypeScript's `for (const raw of
        // grants)` over a non-iterable throws inside `fetchGrants`, whose caller (`connect`)
        // awaits it — so that case *does* differ, and it differs in the direction of not taking
        // the connection down for a relay that answered nonsense.
        let Ok(rows) = serde_json::from_slice::<Vec<serde_json::Value>>(&response.body) else {
            return Ok(Vec::new());
        };
        Ok(rows
            .into_iter()
            .filter_map(|row| serde_json::from_value::<KeyGrant>(row).ok())
            .collect())
    }

    /// `GET /machines/:id/share-manifest` (issues #941, #981).
    ///
    /// Returns `Ok(None)` when the relay has no manifest stored (`404`/`405`/`501`), and
    /// `Ok(Some(signed))` when one is present. Transport or parse failures return `Err` so a
    /// transient failure never erases a previously accepted manifest.
    pub async fn share_manifest(&self) -> Result<Option<SignedShareManifest>, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/share-manifest";
        let url = machine_url(&self.relay_url, &self.machine_id, "share-manifest");
        let response = self.authorized_get(ROUTE, &url).await?;
        if matches!(response.status, 404 | 405 | 501) {
            return Ok(None);
        }
        if !response.ok() {
            return Err(RelayRestError::Status {
                route: ROUTE,
                status: response.status,
            });
        }
        let parsed =
            serde_json::from_slice::<SignedShareManifest>(&response.body).map_err(|err| {
                RelayRestError::Body {
                    route: ROUTE,
                    detail: err.to_string(),
                }
            })?;
        Ok(Some(parsed))
    }

    /// `GET /machines/:id/relay-key` (issue #980). Never an error: see [`RelayKeyAnswer`] for which
    /// answers may be acted on.
    pub async fn relay_key_answer(&self) -> RelayKeyAnswer {
        const ROUTE: &str = "GET /machines/:id/relay-key";
        let url = machine_url(&self.relay_url, &self.machine_id, "relay-key");
        let Ok(response) = self.authorized_get(ROUTE, &url).await else {
            return RelayKeyAnswer::Unknown;
        };
        if response.status == 404 {
            return RelayKeyAnswer::NoRoute;
        }
        if !response.ok() {
            return RelayKeyAnswer::Unknown;
        }
        let Ok(body) = serde_json::from_slice::<serde_json::Value>(&response.body) else {
            return RelayKeyAnswer::Unknown;
        };
        let text = |name: &str| {
            body.get(name)
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        match body.get("held").and_then(serde_json::Value::as_bool) {
            Some(false) => RelayKeyAnswer::Absent,
            Some(true) => match (text("publicKey"), text("deviceId"), text("workspaceId")) {
                (Some(public_key), Some(device_id), Some(workspace_id)) => RelayKeyAnswer::Held {
                    public_key,
                    device_id,
                    workspace_id,
                },
                _ => RelayKeyAnswer::Unknown,
            },
            None => RelayKeyAnswer::Unknown,
        }
    }

    /// `GET /machines` — every machine this **user** can see.
    ///
    /// The one REST call in this file a *user* principal makes: every other route here is scoped to
    /// the `machine_id` this client was built for, and `RelayRest` is normally built by a machine
    /// uplink. A client-side caller (the desktop, and the daemon's farm bridge) builds one with the
    /// account's keys and reads the roster through it — `kax-cli`'s `fetch_machines` is the same
    /// call written against `HttpTransport` directly, and this is the version that shares the token
    /// cache, so a roster read and the calls that follow it present one credential.
    ///
    /// Rows are parsed **per element**, like [`Self::shares`] and for the same reason: one machine
    /// a newer relay grew a member of must not cost the roster every other row. A row that fails is
    /// dropped rather than failing the list.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`] when the request did not happen, no token could be minted, or the relay
    /// refused the list. Unlike [`Self::key_grants`] an ordinary refusal is not `Ok(vec![])`: the
    /// farm's roster is the answer to "which machines can I cook on", and an empty answer produced
    /// by a `500` would read as "none" rather than as "the relay did not answer".
    pub async fn machines(
        &self,
    ) -> Result<Vec<kax_protocol::generated::MachineInfo>, RelayRestError> {
        const ROUTE: &str = "GET /machines";
        let url = format!("{}/machines", self.relay_url);
        let response = self.authorized_get(ROUTE, &url).await?;
        if !response.ok() {
            return Err(RelayRestError::Status {
                route: ROUTE,
                status: response.status,
            });
        }
        let rows: Vec<serde_json::Value> = parse(ROUTE, &response.body)?;
        Ok(rows
            .into_iter()
            .filter_map(|row| serde_json::from_value(row).ok())
            .collect())
    }

    /// `GET /ice-servers`, with the shared token and its one re-authentication on a `401`.
    ///
    /// An empty list on any failure, as the TypeScript does: host candidates only is a degraded
    /// path, and a WebRTC attempt that cannot gather is better than an uplink that fails to start
    /// because a TURN credential endpoint was down.
    pub async fn ice_servers(&self) -> Vec<IceServer> {
        let url = format!("{}/ice-servers", self.relay_url);
        let Ok(response) = self.authorized_get("GET /ice-servers", &url).await else {
            return Vec::new();
        };
        if !response.ok() {
            return Vec::new();
        }
        serde_json::from_slice::<IceServersResponse>(&response.body)
            .map(|body| body.ice_servers)
            .unwrap_or_default()
    }

    async fn send(
        &self,
        route: &'static str,
        method: &'static str,
        url: &str,
        body: Option<serde_json::Value>,
    ) -> Result<Vec<u8>, RelayRestError> {
        let mut headers = Vec::new();
        if body.is_some() {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
        }
        let response = self
            .http
            .send(HttpRequest {
                method,
                url: url.to_owned(),
                headers,
                body: body.map(|value| value.to_string().into_bytes()),
            })
            .await
            .map_err(|err| RelayRestError::Transport {
                route,
                detail: err.to_string(),
            })?;
        if !response.ok() {
            // Only the two documented verify responses are terminal.
            // Never promote a proxy error or another route's 403.
            if route == "POST /auth/verify" && response.status == 403 {
                let body = serde_json::from_slice::<serde_json::Value>(&response.body).ok();
                let refusal = match body.as_ref().and_then(|v| v.get("error")?.as_str()) {
                    Some("device revoked") => Some(RelayRestError::DeviceRevoked),
                    Some("account suspended") => Some(RelayRestError::AccountSuspended),
                    _ => None,
                };
                if let Some(error) = refusal {
                    if let Some(channel) = &self.credential_refusal {
                        channel.send_if_modified(|held| {
                            if held.is_some() {
                                return false;
                            }
                            *held = Some(error.clone());
                            true
                        });
                    }
                    return Err(error);
                }
            }
            return Err(RelayRestError::Status {
                route,
                status: response.status,
            });
        }
        Ok(response.body)
    }
}

fn parse<T: serde::de::DeserializeOwned>(
    route: &'static str,
    body: &[u8],
) -> Result<T, RelayRestError> {
    serde_json::from_slice(body).map_err(|err| RelayRestError::Body {
        route,
        detail: err.to_string(),
    })
}

#[derive(serde::Deserialize)]
struct ChallengeResponse {
    #[serde(rename = "challengeId")]
    challenge_id: String,
    nonce: String,
}

#[derive(serde::Deserialize)]
struct VerifyResponse {
    token: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The scheme swap, including the case that must **not** be rewritten.
    #[test]
    fn the_websocket_url_swaps_only_a_known_scheme() {
        let rest = |url: &str| {
            RelayRest::new(url, "m", "pk", "sk", Arc::new(NeverTransport)).websocket_url()
        };
        assert_eq!(rest("http://relay.test"), "ws://relay.test");
        assert_eq!(rest("https://relay.test:8443/"), "wss://relay.test:8443");
        // Already a WebSocket URL: left alone rather than double-prefixed.
        assert_eq!(rest("ws://relay.test"), "ws://relay.test");
    }

    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// A relay whose tokens expire `ttl` after they are issued, on the `tokio` clock so a paused
    /// test can step past it.
    ///
    /// `opaque` issues tokens with no readable lifetime, so the only thing that can replace one is
    /// the `401` path; otherwise they are JWT-shaped with `iat`/`exp`, as the Go relay's are.
    /// `refuse` answers `401` to every bearer route whatever the token -- the relay's refusal for an
    /// owner with no live devices, which no new token fixes.
    struct ExpiringRelay {
        ttl: Duration,
        opaque: bool,
        /// Every mint answers the same string, as two same-second mints of the Go relay's do.
        identical: AtomicBool,
        /// When non-zero, `/shares` answers this status.
        shares_status: std::sync::atomic::AtomicU16,
        verify_error: Mutex<Option<&'static str>>,
        refuse: AtomicBool,
        issued: Mutex<Vec<(String, Instant)>>,
        verifies: AtomicUsize,
        route_calls: AtomicUsize,
        unauthorized: AtomicUsize,
    }

    impl ExpiringRelay {
        fn new(ttl_secs: u64, opaque: bool) -> Arc<Self> {
            Arc::new(Self {
                ttl: Duration::from_secs(ttl_secs),
                opaque,
                identical: AtomicBool::new(false),
                shares_status: std::sync::atomic::AtomicU16::new(0),
                verify_error: Mutex::new(None),
                refuse: AtomicBool::new(false),
                issued: Mutex::new(Vec::new()),
                verifies: AtomicUsize::new(0),
                route_calls: AtomicUsize::new(0),
                unauthorized: AtomicUsize::new(0),
            })
        }

        fn rest(self: &Arc<Self>) -> RelayRest {
            let machine = kax_crypto::generate_signing_key_pair();
            RelayRest::new(
                "http://relay.test",
                "m-1",
                machine.public_key,
                machine.secret_key,
                Arc::clone(self) as Arc<dyn HttpTransport>,
            )
        }

        fn mint(&self) -> String {
            let n = self.verifies.fetch_add(1, Ordering::SeqCst);
            let token = if self.identical.load(Ordering::SeqCst) {
                "same-every-time".to_owned()
            } else if self.opaque {
                format!("opaque-{n}")
            } else {
                use base64::Engine as _;
                let iat = 1_700_000_000 + i64::try_from(n).unwrap_or_default();
                let payload = serde_json::json!({ "iat": iat, "exp": iat + self.ttl.as_secs() as i64, "n": n });
                format!(
                    "e30.{}.sig",
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string())
                )
            };
            self.issued
                .lock()
                .unwrap()
                .push((token.clone(), Instant::now()));
            token
        }

        fn valid(&self, request: &HttpRequest) -> bool {
            let Some(bearer) = request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .and_then(|(_, value)| value.strip_prefix("Bearer "))
            else {
                return false;
            };
            self.issued
                .lock()
                .unwrap()
                .iter()
                .any(|(token, at)| token == bearer && Instant::now() < *at + self.ttl)
        }

        fn verifies(&self) -> usize {
            self.verifies.load(Ordering::SeqCst)
        }
        fn unauthorized(&self) -> usize {
            self.unauthorized.load(Ordering::SeqCst)
        }
        fn route_calls(&self) -> usize {
            self.route_calls.load(Ordering::SeqCst)
        }
    }

    #[async_trait::async_trait]
    impl HttpTransport for ExpiringRelay {
        async fn send(
            &self,
            request: HttpRequest,
        ) -> kax_archive::Result<kax_archive::HttpResponse> {
            let reply = |status: u16, body: serde_json::Value| {
                Ok(kax_archive::HttpResponse {
                    status,
                    body: body.to_string().into_bytes(),
                })
            };
            if request.url.ends_with("/auth/challenge") {
                return reply(
                    200,
                    serde_json::json!({ "challengeId": "c", "nonce": kax_crypto::b64_encode(&[1u8; 32]) }),
                );
            }
            if request.url.ends_with("/auth/verify") {
                if let Some(error) = *self.verify_error.lock().unwrap() {
                    self.verifies.fetch_add(1, Ordering::SeqCst);
                    return reply(403, serde_json::json!({ "error": error }));
                }
                // A real round trip's worth of suspension, so concurrent callers genuinely overlap
                // a mint instead of running one after another on a single-threaded test runtime.
                tokio::time::sleep(Duration::from_millis(20)).await;
                return reply(200, serde_json::json!({ "token": self.mint() }));
            }
            self.route_calls.fetch_add(1, Ordering::SeqCst);
            if self.refuse.load(Ordering::SeqCst) || !self.valid(&request) {
                self.unauthorized.fetch_add(1, Ordering::SeqCst);
                return reply(401, serde_json::json!({ "error": "unauthorized" }));
            }
            if request.url.ends_with("/owner") {
                return reply(
                    200,
                    serde_json::json!({ "userId": "u-owner", "publicKey": "pk", "displayName": "Owner" }),
                );
            }
            let shares_status = self.shares_status.load(Ordering::SeqCst);
            if request.url.ends_with("/shares") && shares_status != 0 {
                return reply(shares_status, serde_json::json!({ "error": "status" }));
            }
            if request.url.ends_with("/shares") || request.url.ends_with("/keys") {
                return reply(200, serde_json::json!([]));
            }
            if request.url.ends_with("/ice-servers") {
                return reply(
                    200,
                    serde_json::json!({ "iceServers": [], "ttlSeconds": 60 }),
                );
            }
            panic!("unexpected request {}", request.url);
        }
    }

    #[tokio::test]
    async fn only_a_permanent_refusal_stops_other_machine_mints_for_this_fleet() {
        let relay = ExpiringRelay::new(300, false);
        let (channel, rx) = tokio::sync::watch::channel(None);
        let mut east = relay.rest();
        let mut west = relay.rest();
        east.credential_refusal = Some(channel.clone());
        west.credential_refusal = Some(channel);
        *relay.verify_error.lock().unwrap() = Some("forbidden");
        assert!(matches!(
            east.authenticate().await,
            Err(RelayRestError::Status { status: 403, .. })
        ));
        assert!(!rx.has_changed().unwrap());
        *relay.verify_error.lock().unwrap() = Some("device revoked");
        assert_eq!(
            east.authenticate().await,
            Err(RelayRestError::DeviceRevoked)
        );
        assert!(rx.has_changed().unwrap());
        *relay.verify_error.lock().unwrap() = None;
        assert_eq!(
            west.authenticate().await,
            Err(RelayRestError::DeviceRevoked)
        );
        assert_eq!(relay.verifies(), 2);
        assert!(relay.rest().authenticate().await.is_ok());
    }

    /// The lifetime is `exp - iat`, and anything unreadable is "unknown" rather than "zero".
    #[test]
    fn a_token_lifetime_is_read_from_its_own_claims() {
        use base64::Engine as _;
        let jwt = |claims: serde_json::Value| {
            format!(
                "e30.{}.sig",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string())
            )
        };
        assert_eq!(
            token_lifetime(&jwt(serde_json::json!({ "iat": 100, "exp": 400 }))),
            Some(Duration::from_secs(300))
        );
        assert_eq!(
            token_lifetime(&jwt(serde_json::json!({ "exp": 400 }))),
            None
        );
        assert_eq!(
            token_lifetime(&jwt(serde_json::json!({ "iat": 400, "exp": 400 }))),
            None
        );
        assert_eq!(token_lifetime("opaque"), None);
        assert_eq!(token_lifetime("a.!!!.c"), None);
    }

    /// The reported bug: a token minted at connect, and polls that keep running past its TTL. The
    /// proactive refresh replaces it before the relay would refuse it -- **no `401` is ever served**,
    /// which is what tells this apart from the reactive path below.
    #[tokio::test(start_paused = true)]
    async fn a_token_is_replaced_before_it_expires() {
        let relay = ExpiringRelay::new(300, false);
        let rest = relay.rest();
        rest.authenticate().await.expect("authenticates");

        for _ in 0..40 {
            // A poll every thirty seconds for twenty minutes: four token lifetimes.
            rest.owner().await.expect("the owner lookup keeps working");
            assert!(rest.shares().await.expect("shares keep working").is_some());
            tokio::time::advance(Duration::from_secs(30)).await;
        }
        assert_eq!(
            relay.unauthorized(),
            0,
            "no poll presented an expired token"
        );
        // One per four minutes, not one per poll.
        assert!(
            (5..=6).contains(&relay.verifies()),
            "re-minted {} times in twenty minutes",
            relay.verifies()
        );
    }

    /// A token whose lifetime cannot be read (or that the relay revoked early) is replaced on its
    /// first `401`, **exactly once**, and the next call uses the replacement without re-minting.
    #[tokio::test(start_paused = true)]
    async fn an_expired_token_is_reauthenticated_exactly_once_on_a_401() {
        let relay = ExpiringRelay::new(300, true);
        let rest = relay.rest();
        rest.authenticate().await.expect("authenticates");
        rest.owner().await.expect("fresh token works");
        assert_eq!(relay.verifies(), 1);

        tokio::time::advance(Duration::from_secs(301)).await;
        rest.owner()
            .await
            .expect("the owner lookup survives the expiry");
        assert_eq!(relay.unauthorized(), 1, "one refusal of the expired token");
        assert_eq!(relay.verifies(), 2, "re-authenticated exactly once");

        assert!(rest.shares().await.expect("shares work").is_some());
        assert!(rest.key_grants().await.expect("keys work").is_empty());
        assert_eq!(
            relay.verifies(),
            2,
            "the replacement is shared, not re-minted per route"
        );
        assert_eq!(relay.unauthorized(), 1);
    }

    /// Callers that find the token stale at the same moment share one mint.
    #[tokio::test(start_paused = true)]
    async fn concurrent_callers_share_one_reauthentication() {
        for opaque in [false, true] {
            let relay = ExpiringRelay::new(300, opaque);
            let rest = relay.rest();
            rest.authenticate().await.expect("authenticates");
            tokio::time::advance(Duration::from_secs(301)).await;
            let calls = (0..8).map(|_| {
                let rest = rest.clone();
                async move { rest.owner().await }
            });
            for result in futures_join_all(calls).await {
                result.expect("every caller succeeds");
            }
            assert_eq!(
                relay.verifies(),
                2,
                "one mint for eight callers (opaque={opaque})"
            );
        }
    }

    /// Concurrent callers refused at once share one re-authentication **even when the new token is
    /// byte-identical to the old one**, which is what two same-second mints of the Go relay are.
    #[tokio::test(start_paused = true)]
    async fn concurrent_refusals_share_one_reauthentication_when_tokens_repeat() {
        let relay = ExpiringRelay::new(300, false);
        relay.identical.store(true, Ordering::SeqCst);
        relay.refuse.store(true, Ordering::SeqCst);
        let rest = relay.rest();
        rest.authenticate().await.expect("authenticates");
        let calls = (0..8).map(|_| {
            let rest = rest.clone();
            async move { rest.owner().await }
        });
        for result in futures_join_all(calls).await {
            assert!(matches!(
                result,
                Err(RelayRestError::Status { status: 401, .. })
            ));
        }
        assert_eq!(
            relay.verifies(),
            2,
            "one re-authentication for eight refused callers"
        );
    }

    /// Only a route the relay does not have is "no sharing". A failure to read the list is an
    /// error, so a refresh that is not happening cannot pass for one that is.
    #[tokio::test(start_paused = true)]
    async fn only_a_missing_shares_route_is_no_sharing() {
        let relay = ExpiringRelay::new(300, false);
        let rest = relay.rest();
        for status in [404, 405, 501] {
            relay.shares_status.store(status, Ordering::SeqCst);
            assert_eq!(rest.shares().await, Ok(None), "{status}");
        }
        for status in [500, 502, 503, 429, 403] {
            relay.shares_status.store(status, Ordering::SeqCst);
            assert_eq!(
                rest.shares().await,
                Err(RelayRestError::Status {
                    route: "GET /machines/:id/shares",
                    status
                }),
                "{status}"
            );
        }
    }

    /// A `401` that a fresh token does not fix is returned after **one** re-authentication, on
    /// every route, and never spins. `/shares` reports it as an error rather than as "a relay
    /// without sharing", so the forwarder can surface it.
    #[tokio::test(start_paused = true)]
    async fn a_permanent_401_reauthenticates_once_per_call_and_fails() {
        let relay = ExpiringRelay::new(300, false);
        relay.refuse.store(true, Ordering::SeqCst);
        let rest = relay.rest();
        rest.authenticate().await.expect("authenticates");

        let err = rest.owner().await.expect_err("the owner lookup fails");
        assert_eq!(
            err,
            RelayRestError::Status {
                route: "GET /machines/:id/owner",
                status: 401
            }
        );
        assert_eq!(
            (relay.route_calls(), relay.verifies()),
            (2, 2),
            "one retry, one re-auth"
        );

        assert!(matches!(
            rest.shares().await,
            Err(RelayRestError::Status { status: 401, .. })
        ));
        assert!(matches!(
            rest.key_grants().await,
            Err(RelayRestError::Status { status: 401, .. })
        ));
        assert!(rest.ice_servers().await.is_empty());
        assert_eq!(
            (relay.route_calls(), relay.verifies()),
            (8, 5),
            "each of the four calls: two requests and one re-authentication, no more"
        );
    }

    /// Run every future as its own task and collect the results in order.
    async fn futures_join_all<F>(futures: impl Iterator<Item = F>) -> Vec<F::Output>
    where
        F: std::future::Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let handles: Vec<_> = futures.map(tokio::spawn).collect();
        let mut out = Vec::new();
        for handle in handles {
            out.push(handle.await.expect("task"));
        }
        out
    }

    #[derive(Debug)]
    struct NeverTransport;

    #[async_trait::async_trait]
    impl HttpTransport for NeverTransport {
        async fn send(
            &self,
            _request: HttpRequest,
        ) -> kax_archive::Result<kax_archive::HttpResponse> {
            unreachable!("this test performs no request")
        }
    }
}

pub(crate) fn websocket_origin(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("https://") {
        return format!("wss://{rest}");
    }
    if let Some(rest) = url.strip_prefix("http://") {
        return format!("ws://{rest}");
    }
    url.to_owned()
}

/// What `GET /machines/:id/relay-key` answered (issue #980).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayKeyAnswer {
    /// The relay holds this machine's keys under this key.
    Held {
        /// The relay grant key's ed25519 public half (b64).
        public_key: String,
        /// The grantee device id relay-held rows carry.
        device_id: String,
        /// The trusted workspace the relay holds them for.
        workspace_id: String,
    },
    /// The relay's explicit `{"held": false}`: the only answer that may **withdraw** a relay grantee.
    Absent,
    /// A 404: a relay too old to have the route, which therefore re-seals nothing. A client may read
    /// it as `Absent`; the daemon must not withdraw on it, because a proxy's 404 says nothing.
    NoRoute,
    /// Anything else -- a transport error, a refusal, a 5xx, a body that does not say. Nothing may be
    /// decided on it, including a trust-on-first-use pin.
    Unknown,
}
