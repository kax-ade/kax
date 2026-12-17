//! Authorise exactly the machine whose locally derived digits were compared.
use super::{crypto, Account, HttpTransport, RecoveryStatusResponse, Session};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    device_id: String,
    public_key: String,
    revoked_at: Option<String>,
    name: Option<String>,
    kind: Option<String>,
}

pub(super) fn membership(dir: &Path, id: &str, url: &str, user: &str) -> Result<Account, String> {
    crate::paths::resolve_named_account(dir, Some(id), None)
        .ok()
        .filter(|a| !a.signed_out && a.account_id == id && a.user_id == user && a.relay_url == url)
        .ok_or_else(|| "The saved membership changed.".into())
}

pub(super) fn still_current(dir: &Path, account: &Account) -> bool {
    membership(
        dir,
        &account.account_id,
        &account.relay_url,
        &account.user_id,
    )
    .is_ok_and(|a| {
        a.public_key == account.public_key
            && a.device_id == account.device_id
            && a.recovery_public_key == account.recovery_public_key
            && a.usk == account.usk
            && a.recovery_secret_key == account.recovery_secret_key
    })
}

/// Read recovery status and pending machines, or approve a previously reviewed machine.
///
/// # Errors
/// A stale or unavailable membership, unreachable relay or changed device prevents approval.
pub async fn account_recovery(
    dir: &Path,
    http: Arc<dyn HttpTransport>,
    id: &str,
    url: &str,
    user: &str,
    review: Option<&str>,
) -> Result<String, String> {
    let mut account = membership(dir, id, url, user)?;
    let token = super::device_token(&account, http.clone()).await?;
    let session = Session {
        origin: url,
        token: &token,
        http: http.as_ref(),
    };
    let mut result = inspect(&session, &account, review, || still_current(dir, &account)).await?;
    if review.is_none() && matches!(result["state"].as_str(), Some("missing" | "different")) {
        if let Some(public) = result["publicKey"].as_str().filter(|s| !s.is_empty()) {
            match super::reset::resume(dir, &session, &account, public).await {
                Ok(true) => {
                    account = membership(dir, id, url, user)?;
                    result =
                        inspect(&session, &account, None, || still_current(dir, &account)).await?;
                }
                Ok(false) => {}
                Err(_) => result["codeUnavailable"] = json!(true),
            }
        }
    }
    if review.is_none() && result["state"] == "configured" {
        if let Some(public) = account
            .recovery_public_key
            .as_deref()
            .filter(|key| !key.is_empty())
        {
            if result["publicKey"] == public {
                match super::pending_code(dir, http.as_ref(), &account, &token).await {
                    Ok(pending) => {
                        result["canRotate"] = json!(true);
                        result["unsaved"] = json!(pending.is_some());
                    }
                    Err(_) => result["codeUnavailable"] = json!(true),
                }
            }
        }
    }
    Ok(result.to_string())
}

async fn inspect(
    session: &Session<'_>,
    account: &Account,
    review: Option<&str>,
    current: impl Fn() -> bool,
) -> Result<Value, String> {
    let status = session
        .read::<RecoveryStatusResponse>("recovery/status")
        .await?
        .ok_or("Recovery status unavailable.")?;
    let secure = status.provisioned
        && status.secure_tier_chosen == Some(true)
        && status.secure == Some(true);
    let public = status.recovery_public_key.as_deref().unwrap_or_default();
    let root = account
        .usk
        .as_deref()
        .filter(|key| !key.is_empty())
        .or(account.recovery_secret_key.as_deref())
        .filter(|key| !key.is_empty());
    let state = if !status.provisioned {
        "unset"
    } else if root.is_none() {
        "missing"
    } else if account
        .recovery_public_key
        .as_deref()
        .is_some_and(|key| key != public)
        || !crypto::signing_key_matches_public_key(root.unwrap_or_default(), public)
    {
        "different"
    } else {
        "configured"
    };
    if state != "configured" {
        if review.is_some() {
            return Err("This machine cannot approve devices for this account key.".into());
        }
        return Ok(json!({"state":state,"secure":secure,"devices":[],"publicKey":public}));
    }
    let devices = session
        .read::<Vec<Device>>("devices")
        .await?
        .ok_or("Device listing unavailable.")?;
    let mut waiting = Vec::new();
    let mut target = None;
    let mut ids = std::collections::HashMap::new();
    for d in &devices {
        *ids.entry(&d.device_id).or_insert(0usize) += 1;
    }
    for d in &devices {
        let id = &d.device_id;
        if !status.devices_missing_wrap.contains(id) {
            continue;
        }
        if ids[id] != 1
            || d.revoked_at.is_some()
            || account.device_id.as_ref() == Some(id)
            || d.public_key == account.public_key
        {
            continue;
        }
        if id.is_empty()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || crypto::convert_public_key(&d.public_key).is_none()
        {
            continue;
        }
        // Six digits are for human comparison only. Never reselect by those digits or ID alone.
        let binding = json!([
            account.account_id,
            account.relay_url,
            account.user_id,
            account.public_key,
            public,
            id,
            d.public_key
        ]);
        let tag = crypto::sha256_hex(binding.to_string().as_bytes());
        if let Some(expected) = review {
            if tag == expected {
                target = Some(d);
            }
        } else {
            let digits = super::super::verification_digits(
                &format!("kax-device-sas {} ", account.user_id),
                &d.public_key,
            )?;
            let name = d
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(d.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()));
            waiting.push(json!({"id":id,"name":name,"digits":digits,"review":tag}));
        }
    }
    if review.is_none() {
        return Ok(json!({"state":state,"secure":secure,"devices":waiting,"publicKey":public}));
    }
    let device =
        target.ok_or("The waiting machine changed. Refresh and compare its code again.")?;
    if !current() {
        return Err("The saved membership changed.".into());
    }
    approve(
        session,
        account,
        public,
        root.ok_or("Missing account key.")?,
        device,
    )
    .await?;
    Ok(Value::Null)
}

async fn approve(
    session: &Session<'_>,
    account: &Account,
    public: &str,
    root: &str,
    device: &Device,
) -> Result<(), String> {
    let recipient = crypto::convert_public_key(&device.public_key).ok_or("Invalid machine key.")?;
    let sender =
        crypto::convert_secret_key(&account.secret_key).map_err(|_| "Invalid local key.")?;
    let sealed = crypto::box_seal(root, &recipient, &sender)
        .map_err(|_| "Could not seal the account key.")?;
    session.request("POST","recovery/wrap",Some(json!({
        "deviceId":device.device_id,"senderPublicKey":account.public_key,"boxed":sealed.ciphertext,"nonce":sealed.nonce
    }))).await?;
    // As on sign-in, certification is best effort, only after successful delivery.
    let _ = session
        .certify_key(account, &device.device_id, &device.public_key, public, root)
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};
    use std::sync::Mutex;
    struct Relay {
        root: String,
        key: String,
        writes: Mutex<Vec<Value>>,
    }

    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
            let body = match req.url.strip_prefix("https://test.invalid/auth/").unwrap() {
                "recovery/status" => json!({"provisioned":true,"recoveryPublicKey":self.root,
                    "devicesMissingWrap":["me","next","removed","bad","duplicate"],"secure":true}),
                "devices" => json!([
                    {"deviceId":"me","publicKey":self.key},
                    {"deviceId":"bad","publicKey":"invalid"},
                    {"deviceId":"duplicate","publicKey":self.key},
                    {"deviceId":"duplicate","publicKey":self.key},
                    {"deviceId":"next","publicKey":self.key,"name":"  ","kind":"desktop"},
                    {"deviceId":"removed","publicKey":self.key,"revokedAt":"2026-01-01"},
                    {"deviceId":"already","publicKey":self.key}
                ]),
                "recovery/wrap" | "devices/next/cert" => {
                    let payload = serde_json::from_slice(&req.body.unwrap()).unwrap();
                    self.writes.lock().unwrap().push(payload);
                    Value::Null
                }
                _ => panic!("unexpected request"),
            };
            Ok(HttpResponse {
                status: 200,
                body: serde_json::to_vec(&body).unwrap(),
            })
        }
    }
    impl Relay {
        fn session(&self) -> Session<'_> {
            Session {
                origin: "https://test.invalid",
                token: "temporary",
                http: self,
            }
        }
    }
    #[tokio::test]
    async fn approves_only_the_reviewed_key_and_certifies_the_recipient_after_delivery() {
        let own = crypto::generate_signing_key_pair();
        let target = crypto::generate_signing_key_pair();
        let root = crypto::generate_signing_key_pair();
        let mut relay = Relay {
            root: root.public_key.clone(),
            key: target.public_key.clone(),
            writes: Mutex::default(),
        };
        let mut account = Account {
            user_id: "alex".into(),
            device_id: Some("me".into()),
            public_key: own.public_key,
            secret_key: own.secret_key,
            usk: Some(String::new()),
            recovery_secret_key: Some(root.secret_key.clone()),
            ..Account::default()
        };
        let list = inspect(&relay.session(), &account, None, || true)
            .await
            .unwrap();
        assert_eq!(list["devices"].as_array().unwrap().len(), 1);
        assert_eq!(list["secure"], false);
        let row = &list["devices"][0];
        assert_eq!(row["name"], "desktop");
        assert_eq!(
            row["digits"],
            crate::desktop_login::verification_digits("kax-device-sas alex ", &target.public_key)
                .unwrap()
        );
        let review = row["review"].as_str();
        assert!(review.is_some());
        relay.key = crypto::generate_signing_key_pair().public_key;
        assert!(inspect(&relay.session(), &account, review, || true)
            .await
            .is_err());
        relay.key = target.public_key.clone();
        assert!(inspect(&relay.session(), &account, review, || false)
            .await
            .is_err());
        account.user_id = "bob".into();
        assert!(inspect(&relay.session(), &account, review, || true)
            .await
            .is_err());
        account.user_id = "alex".into();
        assert!(relay.writes.lock().unwrap().is_empty());
        inspect(&relay.session(), &account, review, || true)
            .await
            .unwrap();
        let writes = relay.writes.lock().unwrap();
        assert_eq!(writes.len(), 2);
        let wrap = &writes[0];
        assert_eq!(wrap["deviceId"], "next");
        let opened = crypto::box_open(
            &crypto::Sealed {
                nonce: wrap["nonce"].as_str().unwrap().into(),
                ciphertext: wrap["boxed"].as_str().unwrap().into(),
            },
            &crypto::convert_public_key(wrap["senderPublicKey"].as_str().unwrap()).unwrap(),
            &crypto::convert_secret_key(&target.secret_key).unwrap(),
        );
        assert_eq!(opened, Some(root.secret_key));
        let cert: Value = serde_json::from_str(writes[1]["cert"].as_str().unwrap()).unwrap();
        assert_eq!(cert["devicePublicKey"], target.public_key);
    }
}
