//! The relay's REST surface, as `forwarder.ts` uses it: challenge/verify, the owner lookup, the
//! share list, and ICE servers.
//!
//! # Why this is a separate object with an injected transport
//!
//! The TypeScript takes `fetchImpl?: typeof fetch` and its tests pass a `vi.fn`. Rust has no
//! ambient `fetch`, so the option becomes a requirement — and rather than inventing a second
//! injection point, this reuses [`cadre_archive::HttpTransport`], which exists for exactly this
//! reason and whose docs argue the case: a daemon with one HTTP client for archive traffic and
//! another for the uplink has two proxy configurations, two TLS trust stores and two sets of
//! timeouts, and the one that silently disagrees is whichever nobody is watching.
//!
//! # The credential is minted, not held
//!
//! [`RelayRest::authenticate`] runs a fresh challenge/verify **per call**, and
//! [`crate::forwarder::RelayForwarder`] hands it to `cadre-relay-client` as the `TokenSource`, which
//! re-invokes it on every connection attempt. That is not belt-and-braces: a reconnect after an
//! outage longer than the token TTL is precisely the case where the token from the first connect no
//! longer works, and the relay's refusal for an expired token is the same uniform `4401` as its
//! refusal for a principal that may not be here at all. A stored token would work until the first
//! long outage and then fail as an unexplained redial loop.
//!
//! # `/machines/:id/shares` answering anything but 2xx is not an error
//!
//! It is "this relay does not do sharing", and the TypeScript returns `null` for it so that the
//! machine keeps running with the owner as its only grantee. Reproduced exactly: [`RelayRest::shares`]
//! answers `Ok(None)`. Treating it as an error would take a daemon offline against an older relay.

use cadre_archive::{HttpRequest, HttpTransport};
use cadre_protocol::generated::{
    IceServer, IceServersResponse, KeyGrant, MachineOwnerResponse, MachineShareInfo,
};
use std::sync::Arc;

/// What a REST call can fail with.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RelayRestError {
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
#[derive(Clone)]
pub struct RelayRest {
    relay_url: String,
    machine_id: String,
    public_key: String,
    secret_key: String,
    http: Arc<dyn HttpTransport>,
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
        }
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
        if let Some(rest) = self.relay_url.strip_prefix("https://") {
            return format!("wss://{rest}");
        }
        if let Some(rest) = self.relay_url.strip_prefix("http://") {
            return format!("ws://{rest}");
        }
        self.relay_url.clone()
    }

    /// Challenge → sign → verify → JWT.
    ///
    /// # Errors
    ///
    /// [`RelayRestError`] for any leg. Every one is retryable from the caller's point of view: the
    /// relay being unreachable and the relay refusing a signature look the same to a redial policy,
    /// which is why `cadre-relay-client`'s `ReconnectPolicy::retry_unauthorized` exists and why the
    /// forwarder turns it on — this token source genuinely mints a new credential per call.
    pub async fn authenticate(&self) -> Result<String, RelayRestError> {
        const CHALLENGE: &str = "POST /auth/challenge";
        const VERIFY: &str = "POST /auth/verify";

        let challenge = self
            .send(
                CHALLENGE,
                "POST",
                &format!("{}/auth/challenge", self.relay_url),
                None,
                Some(serde_json::json!({ "publicKey": self.public_key })),
            )
            .await?;
        let challenge: ChallengeResponse = parse(CHALLENGE, &challenge)?;

        let signature = cadre_crypto::sign_detached(&challenge.nonce, &self.secret_key)
            .map_err(|err| RelayRestError::Signing(err.to_string()))?;

        let verified = self
            .send(
                VERIFY,
                "POST",
                &format!("{}/auth/verify", self.relay_url),
                None,
                Some(serde_json::json!({
                    "challengeId": challenge.challenge_id,
                    "signature": signature,
                })),
            )
            .await?;
        let verified: VerifyResponse = parse(VERIFY, &verified)?;
        Ok(verified.token)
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
    /// [`cadre_relay_client::possession_transcript`] folds a fixed domain prefix and **this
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
    pub fn prove_possession(
        &self,
        nonce: &str,
    ) -> Result<cadre_relay_client::Proof, RelayRestError> {
        let transcript = cadre_relay_client::possession_transcript(&self.machine_id, nonce);
        // `sign_detached` takes its message base64-encoded, as the whole `@cadre/crypto` surface
        // does; the relay signs and verifies the decoded bytes.
        let signature =
            cadre_crypto::sign_detached(&cadre_crypto::b64_encode(&transcript), &self.secret_key)
                .map_err(|err| RelayRestError::Signing(err.to_string()))?;
        Ok(cadre_relay_client::Proof {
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
    pub async fn owner(&self, token: &str) -> Result<MachineOwnerResponse, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/owner";
        let body = self
            .send(
                ROUTE,
                "GET",
                &format!("{}/machines/{}/owner", self.relay_url, self.machine_id),
                Some(token),
                None,
            )
            .await?;
        parse(ROUTE, &body)
    }

    /// `GET /machines/:id/shares`, filtered to this machine.
    ///
    /// `Ok(None)` means the relay refused the route — an older relay with no sharing — and the
    /// caller keeps running with the owner alone. See the module docs.
    ///
    /// # Errors
    ///
    /// [`RelayRestError::Transport`] only: a status refusal is `Ok(None)`, not an error.
    pub async fn shares(
        &self,
        token: &str,
    ) -> Result<Option<Vec<MachineShareInfo>>, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/shares";
        let url = format!("{}/machines/{}/shares", self.relay_url, self.machine_id);
        let response = self
            .http
            .send(HttpRequest {
                method: "GET",
                url,
                headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
                body: None,
            })
            .await
            .map_err(|err| RelayRestError::Transport {
                route: ROUTE,
                detail: err.to_string(),
            })?;
        if !response.ok() {
            return Ok(None);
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
    /// [`RelayRestError::Transport`] only, for the same reason: the relay answering at all, with
    /// anything, is not a failure of this call.
    pub async fn key_grants(&self, token: &str) -> Result<Vec<KeyGrant>, RelayRestError> {
        const ROUTE: &str = "GET /machines/:id/keys";
        let response = self
            .http
            .send(HttpRequest {
                method: "GET",
                url: format!("{}/machines/{}/keys", self.relay_url, self.machine_id),
                headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
                body: None,
            })
            .await
            .map_err(|err| RelayRestError::Transport {
                route: ROUTE,
                detail: err.to_string(),
            })?;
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

    /// `GET /ice-servers`, re-authenticating once on a `401`.
    ///
    /// An empty list on any failure, as the TypeScript does: host candidates only is a degraded
    /// path, and a WebRTC attempt that cannot gather is better than an uplink that fails to start
    /// because a TURN credential endpoint was down.
    pub async fn ice_servers(&self, token: &str) -> Vec<IceServer> {
        let url = format!("{}/ice-servers", self.relay_url);
        let get = |bearer: String| {
            let url = url.clone();
            let http = Arc::clone(&self.http);
            async move {
                http.send(HttpRequest {
                    method: "GET",
                    url,
                    headers: vec![("authorization".to_owned(), format!("Bearer {bearer}"))],
                    body: None,
                })
                .await
            }
        };
        let mut response = match get(token.to_owned()).await {
            Ok(response) => response,
            Err(_) => return Vec::new(),
        };
        if response.status == 401 {
            let Ok(fresh) = self.authenticate().await else {
                return Vec::new();
            };
            match get(fresh).await {
                Ok(retried) => response = retried,
                Err(_) => return Vec::new(),
            }
        }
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
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> Result<Vec<u8>, RelayRestError> {
        let mut headers = Vec::new();
        if body.is_some() {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
        }
        if let Some(token) = token {
            headers.push(("authorization".to_owned(), format!("Bearer {token}")));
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

    #[derive(Debug)]
    struct NeverTransport;

    #[async_trait::async_trait]
    impl HttpTransport for NeverTransport {
        async fn send(
            &self,
            _request: HttpRequest,
        ) -> cadre_archive::Result<cadre_archive::HttpResponse> {
            unreachable!("this test performs no request")
        }
    }
}
