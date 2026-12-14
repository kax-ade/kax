//! Approving a pending sign-in grants access, independently of account-key recovery.
use super::{approvals::membership, device_token, Account, HttpTransport, Session};
use crate::device_auth::post_json;
use kax_protocol::generated::DeviceAuthInspectResponse;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

#[derive(serde::Deserialize)]
struct Action {
    code: String,
    decision: Option<Decision>,
    review: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Approve,
    Deny,
}

/// Inspect or decide a sign-in request using this membership's own token.
///
/// # Errors
/// Refuses changed requests, stale accounts and invalid actions.
pub async fn sign_in_request(
    dir: &Path,
    http: Arc<dyn HttpTransport>,
    id: &str,
    url: &str,
    user: &str,
    raw: &str,
) -> Result<String, String> {
    let action: Action = serde_json::from_str(raw).map_err(|_| "Invalid sign-in action.")?;
    let account = membership(dir, id, url, user)?;
    let token = device_token(&account, http.clone()).await?;
    let session = Session {
        origin: url,
        token: &token,
        http: http.as_ref(),
    };
    let result = handle(&session, &account, &action, || {
        membership(dir, id, url, user).is_ok_and(|a| a.public_key == account.public_key)
    })
    .await?;
    Ok(result.to_string())
}

async fn send(
    session: &Session<'_>,
    endpoint: &str,
    code: &str,
) -> Result<crate::device_auth::JsonResponse, String> {
    let url = format!(
        "{}/auth/device/{endpoint}",
        session.origin.trim_end_matches('/')
    );
    post_json(
        session.http,
        &url,
        Some(session.token),
        &json!({"userCode":code}),
    )
    .await
    .map_err(|_| "Could not reach the server.".into())
}

async fn handle(
    session: &Session<'_>,
    account: &Account,
    action: &Action,
    current: impl FnOnce() -> bool,
) -> Result<Value, String> {
    let code = &action.code;
    if !(4..=32).contains(&code.len())
        || !code
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return Ok(json!({"status":400}));
    }
    let response = send(session, "inspect", code).await?;
    if !response.ok() {
        return Ok(json!({"status":response.status}));
    }
    let details: DeviceAuthInspectResponse =
        serde_json::from_value(response.body).map_err(|_| "Invalid sign-in request.")?;
    let tag = kax_crypto::sha256_hex(
        json!([
            account.account_id,
            session.origin,
            account.user_id,
            account.public_key,
            code,
            details
        ])
        .to_string()
        .as_bytes(),
    );
    let digits = details
        .device_public_key
        .as_deref()
        .map(super::super::fingerprint)
        .transpose()?;
    if let Some(decision) = &action.decision {
        if !current() {
            return Ok(json!({"status":401}));
        }
        if action.review.as_ref() != Some(&tag) {
            return Ok(json!({"status":409}));
        }
        let endpoint = match decision {
            Decision::Approve => "approve",
            Decision::Deny => "deny",
        };
        let result = send(session, endpoint, code).await?;
        return Ok(json!({"status":result.status}));
    }
    Ok(json!({"status":response.status,"review":tag,"digits":digits,"details":details}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};
    use std::sync::Mutex;
    struct Relay {
        key: String,
        decisions: Mutex<Vec<String>>,
    }
    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
            let action = req
                .url
                .strip_prefix("https://test.invalid/auth/device/")
                .unwrap();
            assert_eq!(req.method, "POST");
            assert_eq!(
                serde_json::from_slice::<Value>(&req.body.unwrap()).unwrap(),
                json!({"userCode":"ABCD1234"})
            );
            let body = if action == "inspect" {
                json!({"deviceKind":"desktop","devicePublicKey":self.key,"requestedFrom":null,"userAgent":"test",
                 "createdAt":"2026-12-14T12:00:00Z","expiresAt":"2026-12-14T12:10:00Z"})
            } else {
                self.decisions.lock().unwrap().push(action.to_owned());
                Value::Null
            };
            Ok(HttpResponse {
                status: 200,
                body: serde_json::to_vec(&body).unwrap(),
            })
        }
    }
    impl Relay {
        async fn process(&self, action: &Action, current: bool) -> Value {
            handle(
                &Session {
                    origin: "https://test.invalid",
                    token: "token",
                    http: self,
                },
                &Account::default(),
                action,
                || current,
            )
            .await
            .unwrap()
        }
    }
    #[tokio::test]
    async fn rechecks_the_reviewed_request_and_membership_before_either_decision() {
        let key = kax_crypto::generate_signing_key_pair().public_key;
        let mut relay = Relay {
            key: key.clone(),
            decisions: Mutex::default(),
        };
        let mut action = Action {
            code: "ABCD1234".into(),
            review: None,
            decision: None,
        };
        let viewed = relay.process(&action, true).await;
        assert_eq!(
            viewed["digits"],
            crate::desktop_login::fingerprint(&key).unwrap()
        );
        action.review = Some(viewed["review"].as_str().unwrap().to_owned());
        action.decision = Some(Decision::Approve);
        assert_eq!(relay.process(&action, false).await["status"], 401);
        relay.key = kax_crypto::generate_signing_key_pair().public_key;
        assert_eq!(relay.process(&action, true).await["status"], 409);
        action.decision = Some(Decision::Deny);
        assert_eq!(relay.process(&action, true).await["status"], 409);
        assert!(relay.decisions.lock().unwrap().is_empty());
        relay.key = key;
        assert_eq!(relay.process(&action, true).await["status"], 200);
        assert_eq!(*relay.decisions.lock().unwrap(), vec!["deny"]);
    }
}
