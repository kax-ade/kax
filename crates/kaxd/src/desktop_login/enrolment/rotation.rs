//! Rotate only the recovery code. An interrupted response can be reconciled
//! from the device-encrypted receipt and the relay's current wrap.
use super::{
    approvals::membership, crypto, device_token, encode_wrap, Account, HttpTransport, Receipt,
    Session,
};
use kax_protocol::generated::RecoveryCodeWrapResponse;
use serde_json::json;
use std::{path::Path, sync::Arc};

impl Receipt {
    pub(super) fn lock(&self) -> Result<std::fs::File, String> {
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.with_extension("rotation"))
            .map_err(|e| e.to_string())?;
        lock.try_lock()
            .map_err(|_| "A recovery update is already in progress.")?;
        Ok(lock)
    }
}

/// Resume the current unsaved code, or replace only the code wrapping the existing root.
///
/// # Errors
/// Reject changes of membership, device or recovery identity, and fail closed if
/// the server cannot confirm which key is being wrapped.
pub async fn rotate_code(
    dir: &Path,
    http: Arc<dyn HttpTransport>,
    id: &str,
    url: &str,
    user: &str,
    public: &str,
    resume: bool,
) -> Result<String, String> {
    let account = membership(dir, id, url, user)?;
    if public.is_empty() || account.recovery_public_key.as_deref() != Some(public) {
        return Err("The account key changed. Reopen Account.".into());
    }
    let receipt = Receipt::new(dir, &account, public);
    let _lock = receipt.lock()?;
    let token = device_token(&account, http.clone()).await?;
    let session = Session {
        http: http.as_ref(),
        origin: url,
        token: &token,
    };
    rotate(&session, &account, public, &receipt, resume, || {
        super::approvals::still_current(dir, &account)
    })
    .await
}

async fn rotate(
    session: &Session<'_>,
    account: &Account,
    public: &str,
    receipt: &Receipt,
    resume: bool,
    current: impl Fn() -> bool,
) -> Result<String, String> {
    let root = crate::recovery_export::recovery_key_of(account)?;
    if root.public_key != public || account.recovery_public_key.as_deref() != Some(public) {
        return Err("This device does not hold the current account key.".into());
    }
    let live = session
        .read::<RecoveryCodeWrapResponse>("recovery/code-wrap")
        .await?
        .ok_or("There is no recovery code to replace.")?;
    if live.recovery_public_key != public || !current() {
        return Err("The account key changed. Reopen Account.".into());
    }
    if let Some((hash, code)) = receipt.read()? {
        if hash == crypto::sha256_hex(live.recovery_code_wrap.as_bytes()) {
            return Ok(code);
        }
    }
    if resume {
        return Err("The recovery code changed. Reopen Account.".into());
    }
    let (code, wrap) = tokio::task::spawn_blocking(move || {
        let code = crypto::generate_recovery_code();
        crypto::seal_with_recovery_code(&root.secret_key, &code)
            .map(|wrap| (code, encode_wrap(&wrap)))
    })
    .await
    .map_err(|_| "Could not generate a code.")?
    .map_err(|_| "Could not protect the account key.")?;
    if !current() {
        return Err("The account changed. Reopen Account.".into());
    }
    // A distinct endpoint ensures older relays can't silently ignore If-Match.
    let version = crypto::sha256_hex(format!("{public}\0{}", live.recovery_code_wrap).as_bytes());
    receipt.stage(&code, &wrap)?;
    let result = session
        .request_if_match(
            "PUT",
            "recovery/code-wrap/conditional",
            Some(json!({"recoveryCodeWrap":wrap})),
            Some(version),
        )
        .await;
    if let Ok(rejected) = &result {
        if (400..500).contains(&rejected.status) {
            receipt.clear()?;
            return Err(match rejected.status {
                412 => "The recovery code changed on another device. Reopen Account.".into(),
                404 | 405 => "This server needs an update to regenerate recovery codes.".into(),
                status => format!("Account recovery failed ({status})."),
            });
        }
    }
    if !current() {
        return Err("The signed-in account changed.".into());
    }
    let confirmed = session
        .read::<RecoveryCodeWrapResponse>("recovery/code-wrap")
        .await
        .map_err(|_| "Could not verify the change. Reopen Account to check for an unsaved code.")?;
    if confirmed.is_some_and(|r| r.recovery_public_key == public && r.recovery_code_wrap == wrap)
        && current()
    {
        return Ok(code);
    }
    result?;
    Err("Could not verify the new code. Reopen Account to check for an unsaved code.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};
    use std::sync::Mutex;

    struct Relay {
        public: String,
        wrap: Mutex<String>,
        writes: Mutex<usize>,
    }
    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
            if req.method == "PUT" {
                assert_eq!(
                    req.url,
                    "https://test.invalid/auth/recovery/code-wrap/conditional"
                );
                let version = crypto::sha256_hex(format!("{}\0old", self.public).as_bytes());
                assert!(req
                    .headers
                    .contains(&("if-match".into(), format!("\"{version}\""))));
                let body: serde_json::Value = serde_json::from_slice(&req.body.unwrap()).unwrap();
                assert_eq!(body.as_object().unwrap().len(), 1);
                *self.wrap.lock().unwrap() = body["recoveryCodeWrap"].as_str().unwrap().into();
                *self.writes.lock().unwrap() += 1;
                // Relay committed, but the response failed.
                return Ok(HttpResponse {
                    status: 502,
                    body: vec![],
                });
            }
            assert_eq!(req.url, "https://test.invalid/auth/recovery/code-wrap");
            Ok(HttpResponse{status:200,body:json!({"recoveryPublicKey":self.public,"recoveryCodeWrap":*self.wrap.lock().unwrap()}).to_string().into_bytes()})
        }
    }

    #[tokio::test]
    async fn replacement_preserves_root_and_reconciles_a_lost_response_without_rotating_twice() {
        let root = crypto::generate_signing_key_pair();
        let dir = tempfile::tempdir().unwrap();
        let relay = Relay {
            public: root.public_key.clone(),
            wrap: Mutex::new("old".into()),
            writes: Mutex::new(0),
        };
        let account = Account {
            usk: Some(root.secret_key.clone()),
            recovery_public_key: Some(root.public_key.clone()),
            secret_key: crypto::generate_signing_key_pair().secret_key,
            ..Account::default()
        };
        let session = Session {
            origin: "https://test.invalid",
            http: &relay,
            token: "temporary",
        };
        std::fs::create_dir_all(crate::paths::accounts_dir(dir.path())).unwrap();
        let receipt = Receipt::new(dir.path(), &account, &root.public_key);
        let _lock = receipt.lock().unwrap();
        assert!(receipt.lock().is_err());
        assert!(
            rotate(&session, &account, "wrong", &receipt, false, || true)
                .await
                .is_err()
        );
        assert!(
            rotate(&session, &account, &root.public_key, &receipt, true, || {
                true
            })
            .await
            .is_err()
        );
        assert!(rotate(
            &session,
            &account,
            &root.public_key,
            &receipt,
            false,
            || false
        )
        .await
        .is_err());
        let code = rotate(
            &session,
            &account,
            &root.public_key,
            &receipt,
            false,
            || true,
        )
        .await
        .unwrap();
        let wrap = super::super::parse_wrap(&relay.wrap.lock().unwrap()).unwrap();
        assert_eq!(
            crypto::open_with_recovery_code(&wrap, &code),
            Some(root.secret_key)
        );
        let retry = rotate(
            &session,
            &account,
            &root.public_key,
            &receipt,
            false,
            || true,
        )
        .await
        .unwrap();
        assert_eq!(retry, code);
        assert_eq!(*relay.writes.lock().unwrap(), 1);
    }
}
