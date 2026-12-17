//! Explicit recovery reset. The server revokes other devices and invalidates
//! the old archives; never resend an ambiguous POST automatically.
use super::{approvals, crypto, device_token, new_root, Account, HttpTransport, Receipt, Session};
use crate::paths;
use kax_protocol::generated::{RecoveryCodeWrapResponse, RecoveryStatusResponse};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

/// # Errors
/// Refuse stale devices, stale confirmation and uncertain writes. The
/// encrypted receipt can be reopened on the surviving device.
pub async fn reset_recovery_identity(
    dir: &Path,
    http: Arc<dyn HttpTransport>,
    id: &str,
    url: &str,
    user: &str,
    reviewed: &str,
) -> Result<String, String> {
    let account = approvals::membership(dir, id, url, user)?;
    let token = device_token(&account, http.clone()).await?;
    let session = Session {
        http: http.as_ref(),
        origin: url,
        token: &token,
    };
    reset(dir, &session, &account, reviewed)
        .await
        .map(|v| v.to_string())
}

async fn reset(
    dir: &Path,
    session: &Session<'_>,
    account: &Account,
    reviewed: &str,
) -> Result<Value, String> {
    let device = account
        .device_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .ok_or("Sign in again to confirm this device.")?;
    let _lock = Receipt::new(dir, account, reviewed).lock()?;
    let (root, code, mut body) = new_root(account).await?;
    let live = session
        .read::<RecoveryStatusResponse>("recovery/status")
        .await?
        .ok_or("Recovery status unavailable.")?;
    if !live.provisioned
        || reviewed.is_empty()
        || live.recovery_public_key.as_deref() != Some(reviewed)
        || !approvals::still_current(dir, account)
    {
        return Err("The account key changed. Reopen Account.".into());
    }
    body["confirmReset"] = json!(true);
    body["keepCurrentDeviceId"] = json!(device);
    let wrap = body["recoveryCodeWrap"]
        .as_str()
        .ok_or("Missing code wrap.")?
        .to_owned();
    let receipt = Receipt::new(dir, account, &root.public_key);
    let _new_lock = receipt.lock()?;
    receipt.stage(&code, &wrap)?;
    let result = session
        .request_if_match("POST", "recovery/reset", Some(body), None)
        .await;
    let report = match result {
        Ok(r) if r.ok() => serde_json::from_slice::<Value>(&r.body).ok().filter(|v| {
            v["ok"] == true
                && [
                    "revokedDevices",
                    "deregisteredMachines",
                    "tombstonedArchives",
                ]
                .iter()
                .all(|field| v[*field].is_u64())
        }),
        Ok(r) if (400..500).contains(&r.status) && r.status != 408 => {
            receipt.clear()?;
            return Err(format!("Reset refused ({}).", r.status));
        }
        _ => None,
    };
    if report.is_none() {
        let confirmed = session
            .read::<RecoveryCodeWrapResponse>("recovery/code-wrap")
            .await
            .ok()
            .flatten()
            .is_some_and(|r| {
                r.recovery_public_key == root.public_key && r.recovery_code_wrap == wrap
            });
        if !confirmed {
            return Err("Could not verify reset. Reopen Account before trying again.".into());
        }
    }
    let saved = Account {
        usk: Some(root.secret_key.clone()),
        recovery_secret_key: Some(root.secret_key.clone()),
        recovery_public_key: Some(root.public_key.clone()),
        ..account.clone()
    };
    paths::save_checked_account(dir, &saved, || {
        if approvals::membership(
            dir,
            &account.account_id,
            &account.relay_url,
            &account.user_id,
        )? == *account
        {
            Ok(())
        } else {
            Err("Saved membership changed.".into())
        }
    })
    .map_err(|_| "Reset completed. Reopen Account on this device to recover the new code.")?;
    Ok(json!({"code":code,"report":report}))
}

// A reset may commit after the response is lost. A receipt alone isn't
// enough: require the relay's exact current wrap and a verified secret.
pub(super) async fn resume(
    dir: &Path,
    session: &Session<'_>,
    account: &Account,
    public: &str,
) -> Result<bool, String> {
    let receipt = Receipt::new(dir, account, public);
    let _lock = receipt.lock()?;
    let Some((hash, code)) = receipt.read()? else {
        return Ok(false);
    };
    let Some(current) = session
        .read::<RecoveryCodeWrapResponse>("recovery/code-wrap")
        .await?
    else {
        return Ok(false);
    };
    if current.recovery_public_key != public
        || crypto::sha256_hex(current.recovery_code_wrap.as_bytes()) != hash
    {
        return Ok(false);
    }
    let wrap = super::parse_wrap(&current.recovery_code_wrap).ok_or("Invalid recovery backup.")?;
    let secret = tokio::task::spawn_blocking(move || crypto::open_with_recovery_code(&wrap, &code))
        .await
        .map_err(|_| "Cannot unlock reset backup.")?
        .filter(|s| crypto::signing_key_matches_public_key(s, public))
        .ok_or("Cannot verify reset backup.")?;
    let saved = Account {
        usk: Some(secret.clone()),
        recovery_secret_key: Some(secret),
        recovery_public_key: Some(public.to_owned()),
        ..account.clone()
    };
    paths::save_checked_account(dir, &saved, || {
        if approvals::membership(
            dir,
            &account.account_id,
            &account.relay_url,
            &account.user_id,
        )? == *account
        {
            Ok(())
        } else {
            Err("Account changed.".into())
        }
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};
    use std::sync::Mutex;
    struct Relay(Mutex<Value>);
    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
            let mut state = self.0.lock().unwrap();
            let body = match req.url.strip_prefix("https://test.invalid/auth/").unwrap() {
                "recovery/status" => {
                    json!({"provisioned":true,"devicesMissingWrap":[],"recoveryPublicKey":state["recoveryPublicKey"]})
                }
                "recovery/reset" => {
                    assert_eq!(req.method, "POST");
                    assert_eq!(state["recoveryPublicKey"], "old");
                    *state = serde_json::from_slice(&req.body.unwrap()).unwrap();
                    assert_eq!(state["confirmReset"], true);
                    assert_eq!(state["keepCurrentDeviceId"], "me");
                    assert_eq!(state["deviceWraps"][0]["deviceId"], "me");
                    return Ok(HttpResponse {
                        status: 408,
                        body: vec![],
                    });
                }
                "recovery/code-wrap" => {
                    json!({"recoveryPublicKey":state["recoveryPublicKey"],"recoveryCodeWrap":state["recoveryCodeWrap"]})
                }
                _ => panic!("unexpected request"),
            };
            Ok(HttpResponse {
                status: 200,
                body: body.to_string().into_bytes(),
            })
        }
    }
    #[tokio::test]
    async fn stale_reset_is_refused_and_a_lost_reply_can_recover_only_the_saved_code() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let device = crypto::generate_signing_key_pair();
        let account = Account {
            account_id: paths::account_id_for("https://test.invalid", "owner"),
            relay_url: "https://test.invalid".into(),
            user_id: "owner".into(),
            public_key: device.public_key,
            secret_key: device.secret_key,
            device_id: Some("me".into()),
            ..Account::default()
        };
        paths::append_account(dir, &account).unwrap();
        let http = Relay(Mutex::new(json!({"recoveryPublicKey":"old"})));
        let session = Session {
            http: &http,
            origin: &account.relay_url,
            token: "test",
        };
        assert!(reset(dir, &session, &account, "different").await.is_err());
        let outcome = reset(dir, &session, &account, "old").await.unwrap();
        assert!(outcome["report"].is_null());
        let saved = paths::read_accounts(dir).pop().unwrap();
        let public = saved.recovery_public_key.as_deref().unwrap();
        assert_ne!(public, "old");
        assert_eq!(
            super::super::pending_code(dir, &http, &saved, "test")
                .await
                .unwrap()
                .as_deref(),
            outcome["code"].as_str()
        );
        paths::append_account(dir, &account).unwrap();
        assert!(resume(dir, &session, &account, public).await.unwrap());
        assert_eq!(paths::read_accounts(dir).pop().unwrap().usk, saved.usk);
    }
}
