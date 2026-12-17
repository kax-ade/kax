//! Native counterpart of the register tab and @kax/crypto/altcha.
use super::{check_origin, post_json, HttpTransport};
use kax_archive::HttpRequest;
use kax_protocol::generated::RegisterResponse;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

#[derive(serde::Deserialize)]
struct Challenge {
    algorithm: String,
    salt: String,
    challenge: String,
    signature: String,
    maxnumber: u32,
}

fn solve(input: &Challenge, cancel: &AtomicBool) -> Result<String, String> {
    if input.algorithm != "SHA-256"
        || input.maxnumber > 10_000_000
        || input.salt.len() > 1024
        || input.signature.len() > 1024
        || input.challenge.len() != 64
    {
        return Err("Unsupported verification check.".into());
    }
    let prefix = Sha256::new().chain_update(input.salt.as_bytes());
    for number in 0..=input.maxnumber {
        if number % 1000 == 0 && cancel.load(Ordering::Relaxed) {
            return Err("Cancelled.".into());
        }
        let digest = prefix.clone().chain_update(number.to_string()).finalize();
        if kax_crypto::hex_encode(&digest) == input.challenge {
            let solution = json!({"algorithm":input.algorithm,"challenge":input.challenge,
                "salt":input.salt,"signature":input.signature,"number":number});
            return Ok(kax_crypto::b64_encode(solution.to_string().as_bytes()));
        }
    }
    Err("Verification failed.".into())
}

/// Return a base64 solution with its expiry, or null on an opt-out relay.
/// # Errors
/// Network failure, invalid origin, malformed, unsupported or cancelled check.
pub async fn prepare(
    http: &dyn HttpTransport,
    relay: &str,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    check_origin(relay)?;
    let response = http
        .send(HttpRequest {
            url: format!("{relay}/auth/altcha/challenge"),
            method: "GET",
            headers: vec![("accept".into(), "application/json".into())],
            body: None,
        })
        .await
        .map_err(|_| "Could not load verification.")?;
    if matches!(response.status, 501 | 404) {
        return Ok("null".into());
    }
    if !response.ok() {
        return Err("Could not load verification.".into());
    }
    let input: Challenge =
        serde_json::from_slice(&response.body).map_err(|_| "Invalid verification check.")?;
    let expires = input.salt.split_once('?').and_then(|(_, query)| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == "expires")
            .and_then(|(_, value)| value.parse::<u64>().ok())
            .and_then(|seconds| seconds.checked_mul(1000))
    });
    let payload = tokio::task::spawn_blocking(move || solve(&input, &cancel))
        .await
        .map_err(|_| "Verification failed.")??;
    Ok(json!({"payload":payload,"expiresAt":expires}).to_string())
}

/// Registration never persists a membership. Only a subsequent successful
/// sign-in may do that, after the email check (if any).
/// # Errors
/// Rejects invalid inputs, failed requests and invalid registration replies.
pub async fn register(
    http: &dyn HttpTransport,
    relay: &str,
    email: &str,
    password: &str,
    display_name: &str,
    proof: &str,
) -> Result<String, String> {
    check_origin(relay)?;
    if email.trim().is_empty()
        || display_name.trim().is_empty()
        || password.encode_utf16().count() < 8
    {
        return Err("Check the registration details.".into());
    }
    let mut body =
        json!({"email":email.trim(),"displayName":display_name.trim(),"password":password});
    if !proof.is_empty() {
        body["altcha"] = json!(proof);
    }
    let response = post_json(http, &format!("{relay}/auth/register"), None, &body)
        .await
        .map_err(|_| "Could not reach the server.")?;
    if response.status == 409 {
        return Err(
            "That email address is already registered. Sign in instead, or use another address."
                .into(),
        );
    }
    if response.status == 400
        && matches!(
            response.error_detail().as_str(),
            "altcha expired" | "altcha invalid" | "altcha required"
        )
    {
        return Ok("stale".into());
    }
    if !response.ok() {
        let detail = response.error_detail();
        let detail = detail
            .chars()
            .filter(|c| !c.is_control())
            .take(240)
            .collect::<String>();
        return Err(format!(
            "Creating the account failed ({}): {detail}",
            response.status
        ));
    }
    let result: RegisterResponse =
        serde_json::from_value(response.body).map_err(|_| "Invalid registration response.")?;
    Ok(if result.email_verification_required {
        "verify"
    } else {
        "created"
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Relay(u16);
    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(
            &self,
            request: HttpRequest,
        ) -> kax_archive::Result<kax_archive::HttpResponse> {
            let data = match request.method {
                "GET" => {
                    assert_eq!(request.url, "https://site.invalid/auth/altcha/challenge");
                    json!({})
                }
                "POST" => {
                    assert_eq!(request.url, "https://site.invalid/auth/register");
                    let body: serde_json::Value =
                        serde_json::from_slice(&request.body.unwrap()).unwrap();
                    assert_eq!(body["email"], "member@example.org");
                    assert_eq!(body["displayName"], "Member");
                    assert_eq!(body["password"], " space  ");
                    if self.0 == 400 {
                        assert_eq!(body["altcha"], "proof");
                        json!({"error":"altcha expired"})
                    } else {
                        assert!(body.get("altcha").is_none());
                        json!({"userId":"me","emailVerificationRequired":true})
                    }
                }
                _ => panic!(),
            };
            Ok(kax_archive::HttpResponse {
                status: self.0,
                body: serde_json::to_vec(&data).unwrap(),
            })
        }
    }

    #[tokio::test]
    async fn opt_out_only_on_legacy_or_disabled_endpoints_and_handle_consumed_proofs() {
        let origin = "https://site.invalid";
        for status in [404, 501] {
            assert_eq!(
                prepare(&Relay(status), origin, Arc::default())
                    .await
                    .unwrap(),
                "null"
            );
        }
        assert!(prepare(&Relay(503), origin, Arc::default()).await.is_err());
        let submit = |http, proof| {
            register(
                http,
                origin,
                " member@example.org ",
                " space  ",
                " Member ",
                proof,
            )
        };
        assert_eq!(submit(&Relay(201), "").await.unwrap(), "verify");
        assert_eq!(submit(&Relay(400), "proof").await.unwrap(), "stale");
        assert!(submit(&Relay(409), "")
            .await
            .unwrap_err()
            .contains("already registered"));
    }
    #[test]
    fn matches_the_go_challenge_and_limits_work() {
        let mut input = Challenge {
            algorithm: "SHA-256".into(),
            salt: "2a2a2a2a2a2a2a2a2a2a2a2a?expires=1700000600&".into(),
            challenge: "65b6419289642272978875b1907f93ad13f1df41756e08f5999dbc880403c23c".into(),
            signature: "28cdbee1d06a5bd1ec235fe7be8e80fa24438d8bf261fdb83a01da1c9eabcc89".into(),
            maxnumber: 5000,
        };
        let cancel = AtomicBool::new(true);
        assert!(solve(&input, &cancel).is_err());
        cancel.store(false, Ordering::Relaxed);
        let payload = solve(&input, &cancel).unwrap();
        let body: serde_json::Value =
            serde_json::from_slice(&kax_crypto::b64_decode(&payload).unwrap()).unwrap();
        assert_eq!(body["signature"], input.signature);
        assert_eq!(
            body["challenge"],
            kax_crypto::sha256_hex(format!("{}{}", input.salt, body["number"]).as_bytes())
        );
        assert!(body.get("maxnumber").is_none());
        input.maxnumber = 10_000_001;
        assert!(solve(&input, &cancel).is_err());
    }
}
