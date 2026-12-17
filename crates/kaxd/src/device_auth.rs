//! Proof of possession shared by the CLI and desktop enrollment clients.
use kax_archive::{HttpRequest, HttpTransport};

/// One JSON exchange, in the shape `fetch` reports it: the status, and whatever body arrived.
///
/// A body that is not JSON becomes `{}` — `res.json().catch(() => ({}))`, which is what makes
/// `body.error ?? "unknown error"` the answer for a relay that returns an HTML error page.
pub struct JsonResponse {
    pub status: u16,
    pub body: serde_json::Value,
}

impl JsonResponse {
    /// `res.ok`.
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// `body.error ?? "unknown error"`.
    pub fn error_detail(&self) -> String {
        self.body
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown error")
            .to_string()
    }
}

/// # Errors
/// Returns a transport or serialization error.
pub async fn post_json(
    http: &dyn HttpTransport,
    url: &str,
    authorization: Option<&str>,
    body: &serde_json::Value,
) -> Result<JsonResponse, String> {
    let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
    if let Some(token) = authorization {
        headers.push(("authorization".to_string(), format!("Bearer {token}")));
    }
    let response = http
        .send(HttpRequest {
            method: "POST",
            url: url.to_string(),
            headers,
            body: Some(serde_json::to_vec(body).map_err(|err| err.to_string())?),
        })
        .await
        // A `fetch` that rejects surfaces the transport's own words, which is what the CLI's outer
        // `catch` prints after `error: `.
        .map_err(|err| err.to_string())?;
    Ok(JsonResponse {
        status: response.status,
        body: serde_json::from_slice(&response.body)
            .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new())),
    })
}

/// The domain prefix of a key-binding proof (#995 §2). One literal per language, each pinned by a
/// test against the same vector: `services/api/internal/challenge` (`KeyBindingPrefix`) and
/// `packages/transport/src/relay-client.ts` (`KEY_BINDING_PREFIX`).
pub const KEY_BINDING_PREFIX: &str = "kax-key-binding:v1:";

/// The route a key is bound on: `POST /auth/device/start`.
pub const PURPOSE_DEVICE_START: &str = "device-start";
/// The route a key is bound on: `POST /enroll/machine`.
pub const PURPOSE_ENROLL_MACHINE: &str = "enroll-machine";

/// `kax-key-binding:v1:<purpose>:<publicKey>:<nonce>`, `nonce` exactly as the relay returned it.
#[must_use]
pub fn key_binding_transcript(purpose: &str, public_key: &str, nonce: &str) -> String {
    format!("{KEY_BINDING_PREFIX}{purpose}:{public_key}:{nonce}")
}

/// Proof that this CLI holds the key it binds (#871, #995 §2): a challenge the relay issued for
/// the key, signed over [`key_binding_transcript`] for `purpose` so it can never serve as a
/// sign-in signature. The relay consumes the challenge, so the proof is single-use.
///
/// # Errors
/// Returns an error for an invalid challenge, failed signature or transport error.
pub async fn key_proof(
    http: &dyn HttpTransport,
    relay_url: &str,
    public_key: &str,
    secret_key: &str,
    purpose: &str,
) -> Result<serde_json::Value, String> {
    let challenge = post_json(
        http,
        &format!("{relay_url}/auth/challenge"),
        None,
        &serde_json::json!({ "publicKey": public_key }),
    )
    .await?;
    if !challenge.ok() {
        return Err(format!(
            "key proof challenge failed ({}): {}",
            challenge.status,
            challenge.error_detail()
        ));
    }
    let field = |name: &str| {
        challenge
            .body
            .get(name)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let (challenge_id, nonce) = (field("challengeId"), field("nonce"));
    if !kax_crypto::is_challenge_nonce(&nonce) {
        return Err("key proof challenge failed: the relay issued a malformed nonce".to_string());
    }
    let message =
        kax_crypto::b64_encode(key_binding_transcript(purpose, public_key, &nonce).as_bytes());
    let signature = kax_crypto::sign_detached(&message, secret_key)
        .map_err(|err| format!("key proof challenge failed: {err}"))?;
    Ok(serde_json::json!({ "challengeId": challenge_id, "signature": signature }))
}
