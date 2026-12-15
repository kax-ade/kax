//! Restore a provisioned account before the desktop commits the membership.
//! Private key material never crosses the native bridge.
use super::{Account, HttpTransport};
use kax_archive::{HttpRequest, HttpResponse};
use kax_crypto::{self as crypto, RecoveryCodeWrap, Sealed};
use kax_forwarder::device_cert::canonical_cert_json;
use kax_protocol::generated::{
    DeviceCertBody, RecoveryStatusResponse, RecoveryWrapResponse, RootWrapKindSchema,
    RootWrapResponse,
};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

mod approvals;
mod deletion;
pub use approvals::account_recovery;
pub use deletion::delete_account;
mod export;
pub use export::AccountFile;
mod reset;
pub use reset::reset_recovery_identity;
mod rotation;
pub use rotation::rotate_code;
mod sign_in;
pub use sign_in::sign_in_request;

async fn device_token(
    account: &Account,
    http: std::sync::Arc<dyn HttpTransport>,
) -> Result<String, String> {
    kax_forwarder::rest::RelayRest::new(
        account.relay_url.clone(),
        account.user_id.clone(),
        account.public_key.clone(),
        account.secret_key.clone(),
        http,
    )
    .authenticate()
    .await
    .map_err(|_| "Could not verify this device.".into())
}

struct Session<'a> {
    origin: &'a str,
    token: &'a str,
    http: &'a dyn HttpTransport,
}

impl Session<'_> {
    async fn request(
        &self,
        method: &'static str,
        path: &str,
        body: Option<Value>,
    ) -> Result<HttpResponse, String> {
        let response = self.request_if_match(method, path, body, None).await?;
        if !(response.ok() || (method == "GET" && response.status == 404)) {
            return Err(format!("Account recovery failed ({}).", response.status));
        }
        Ok(response)
    }

    async fn request_if_match(
        &self,
        method: &'static str,
        path: &str,
        body: Option<Value>,
        version: Option<String>,
    ) -> Result<HttpResponse, String> {
        let mut headers = vec![
            ("authorization".into(), format!("Bearer {}", self.token)),
            ("content-type".into(), "application/json".into()),
        ];
        if let Some(version) = version {
            headers.push(("if-match".into(), format!("\"{version}\"")));
        }
        self.http
            .send(HttpRequest {
                method,
                url: format!("{}/auth/{path}", self.origin.trim_end_matches('/')),
                headers,
                body: body.map(|v| v.to_string().into_bytes()),
            })
            .await
            .map_err(|_| "Could not reach account recovery.".into())
    }

    async fn read<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<Option<T>, String> {
        let response = self.request("GET", path, None).await?;
        if response.status == 404 {
            return Ok(None);
        }
        serde_json::from_slice(&response.body)
            .map(Some)
            .map_err(|_| "Invalid recovery response.".into())
    }

    async fn unlock(&self, public: &str, password: &str) -> Result<Option<String>, String> {
        let Some(stored) = self
            .read::<RootWrapResponse>("recovery/root-wrap/password")
            .await?
        else {
            return Ok(None);
        };
        if stored.kind != RootWrapKindSchema::Password || stored.recovery_public_key != public {
            return Err("The account recovery key changed during sign-in.".into());
        }
        let Some(wrap) = parse_wrap(&stored.wrap) else {
            return Ok(None);
        };
        let password = zeroize::Zeroizing::new(password.to_owned());
        let opened =
            tokio::task::spawn_blocking(move || crypto::open_root_with_password(&wrap, &password))
                .await
                .map_err(|_| "Could not open the account key.")?;
        Ok(opened.filter(|secret| crypto::signing_key_matches_public_key(secret, public)))
    }

    async fn approved(
        &self,
        account: &Account,
        id: &str,
        public: &str,
    ) -> Result<Option<String>, String> {
        let Some(wrap) = self
            .read::<RecoveryWrapResponse>(&format!("recovery/wrap/{id}"))
            .await?
        else {
            return Ok(None);
        };
        if wrap.recovery_public_key != public {
            return Err("Device approval belongs to another account key.".into());
        }
        let sender =
            crypto::convert_public_key(&wrap.sender_public_key).ok_or("Invalid sender key.")?;
        let key =
            crypto::convert_secret_key(&account.secret_key).map_err(|_| "Invalid device key.")?;
        Ok(crypto::box_open(
            &Sealed {
                nonce: wrap.nonce,
                ciphertext: wrap.boxed,
            },
            &sender,
            &key,
        )
        .filter(|secret| crypto::signing_key_matches_public_key(secret, public)))
    }

    async fn certify(
        &self,
        account: &Account,
        id: &str,
        public: &str,
        root: &str,
    ) -> Result<(), String> {
        self.certify_key(account, id, &account.public_key, public, root)
            .await
    }

    async fn certify_key(
        &self,
        account: &Account,
        id: &str,
        device_key: &str,
        public: &str,
        root: &str,
    ) -> Result<(), String> {
        let cert = DeviceCertBody {
            user_id: account.user_id.clone(),
            device_id: id.into(),
            device_public_key: device_key.into(),
            upk: public.into(),
            issued_at: OffsetDateTime::now_utc()
                .format(&Rfc3339)
                .map_err(|_| "Invalid time.")?,
        };
        let cert = canonical_cert_json(&cert);
        let sig = crypto::sign_detached(&crypto::b64_encode(cert.as_bytes()), root)
            .map_err(|_| "Invalid signing key.")?;
        self.request(
            "PUT",
            &format!("devices/{id}/cert"),
            Some(json!({"cert":cert,"sig":sig})),
        )
        .await?;
        Ok(())
    }
}

fn parse_wrap(raw: &str) -> Option<RecoveryCodeWrap> {
    let value: Value = serde_json::from_str(raw).ok()?;
    Some(RecoveryCodeWrap {
        salt: value["salt"].as_str()?.into(),
        nonce: value["nonce"].as_str()?.into(),
        ciphertext: value["ciphertext"].as_str()?.into(),
    })
}

fn encode_wrap(wrap: &RecoveryCodeWrap) -> String {
    json!({"salt":wrap.salt,"nonce":wrap.nonce,"ciphertext":wrap.ciphertext}).to_string()
}

async fn password_backup(session: &Session<'_>, root: &str, password: &str) -> Result<(), String> {
    let password = zeroize::Zeroizing::new(password.to_owned());
    let root = zeroize::Zeroizing::new(root.to_owned());
    let wrap =
        tokio::task::spawn_blocking(move || crypto::seal_root_with_password(&root, &password))
            .await
            .map_err(|_| "Password backup failed.")?
            .map_err(|_| "Password backup failed.")?;
    session
        .request(
            "PUT",
            "recovery/root-wrap/password",
            Some(json!({"wrap":encode_wrap(&wrap)})),
        )
        .await?;
    Ok(())
}

// A window can close after the relay commits but before the person sees
// their code. Seal it to the saved device first. Bind the receipt to this
// account and key generation, then check the current wrap before replay.
struct Receipt {
    path: std::path::PathBuf,
    key: zeroize::Zeroizing<String>,
}
impl Receipt {
    fn new(dir: &std::path::Path, account: &Account, public: &str) -> Self {
        let scope = format!("kax-recovery-receipt:v1:{}:{public}", account.account_id);
        let mut key = zeroize::Zeroizing::new([0u8; 32]);
        crypto::hkdf_sha256(
            b"kax-recovery-receipt",
            account.secret_key.as_bytes(),
            scope.as_bytes(),
            key.as_mut_slice(),
        );
        Self {
            path: super::paths::accounts_dir(dir)
                .join(format!("{}.pending", crypto::sha256_hex(scope.as_bytes()))),
            key: zeroize::Zeroizing::new(crypto::b64_encode(key.as_slice())),
        }
    }
    fn stage(&self, code: &str, wrap: &str) -> Result<(), String> {
        let text =
            zeroize::Zeroizing::new(format!("{}:{code}", crypto::sha256_hex(wrap.as_bytes())));
        let sealed = crypto::secretbox_seal(&text, &self.key)
            .map_err(|_| "Could not protect recovery code.")?;
        super::paths::publish_json(
            &self.path,
            &json!({"nonce":sealed.nonce,"ciphertext":sealed.ciphertext}),
            true,
        )
        .map_err(|e| e.to_string())
    }
    fn read(&self) -> Result<Option<(String, String)>, String> {
        let raw = match std::fs::read(&self.path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let value: Value = serde_json::from_slice(&raw).map_err(|_| "Invalid recovery receipt.")?;
        let sealed = Sealed {
            nonce: value["nonce"].as_str().unwrap_or_default().into(),
            ciphertext: value["ciphertext"].as_str().unwrap_or_default().into(),
        };
        let Some(text) = crypto::secretbox_open(&sealed, &self.key) else {
            return Ok(None);
        };
        Ok(text
            .split_once(':')
            .map(|(hash, code)| (hash.to_owned(), code.to_owned())))
    }
    fn clear(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

/// # Errors
/// Refuse to clear an unrelated account or newer receipt.
pub fn acknowledge(dir: &std::path::Path, id: &str, code: &str) -> Result<(), String> {
    let account = super::paths::read_accounts(dir)
        .into_iter()
        .find(|a| a.account_id == id && !a.signed_out)
        .ok_or("Account unavailable.")?;
    let public = account
        .recovery_public_key
        .as_deref()
        .ok_or("Missing account key.")?;
    let receipt = Receipt::new(dir, &account, public);
    let _lock = receipt.lock()?;
    if let Some((_, pending)) = receipt.read()? {
        if pending != code {
            return Err("Recovery code changed.".into());
        }
        receipt.clear()?;
    }
    Ok(())
}

pub(super) async fn pending_code(
    dir: &std::path::Path,
    http: &dyn HttpTransport,
    account: &Account,
    token: &str,
) -> Result<Option<String>, String> {
    let Some(public) = account.recovery_public_key.as_deref() else {
        return Ok(None);
    };
    let receipt = Receipt::new(dir, account, public);
    let Some((hash, code)) = receipt.read()? else {
        return Ok(None);
    };
    let session = Session {
        origin: &account.relay_url,
        http,
        token,
    };
    let current = session
        .read::<kax_protocol::generated::RecoveryCodeWrapResponse>("recovery/code-wrap")
        .await?
        .ok_or("Recovery code unavailable.")?;
    if current.recovery_public_key != public
        || crypto::sha256_hex(current.recovery_code_wrap.as_bytes()) != hash
    {
        return Ok(None);
    }
    Ok(Some(code))
}

async fn new_root(account: &Account) -> Result<(crypto::SigningKeyPairB64, String, Value), String> {
    let id = account.device_id.as_deref().ok_or("Missing device id.")?;
    let root = crypto::generate_signing_key_pair();
    let recipient = crypto::convert_public_key(&account.public_key).ok_or("Invalid device key.")?;
    let sender =
        crypto::convert_secret_key(&root.secret_key).map_err(|_| "Invalid signing key.")?;
    let device = crypto::box_seal(&root.secret_key, &recipient, &sender)
        .map_err(|_| "Could not seal device key.")?;
    let secret = zeroize::Zeroizing::new(root.secret_key.clone());
    let (code, wrap) = tokio::task::spawn_blocking(move || {
        let code = crypto::generate_recovery_code();
        crypto::seal_with_recovery_code(&secret, &code).map(|wrap| (code, wrap))
    })
    .await
    .map_err(|_| "Recovery setup failed.")?
    .map_err(|_| "Recovery setup failed.")?;
    let body = json!({
        "recoveryPublicKey":root.public_key,"recoveryCodeWrap":encode_wrap(&wrap),
        "deviceWraps":[{"deviceId":id,"senderPublicKey":root.public_key,"boxed":device.ciphertext,"nonce":device.nonce}]
    });
    Ok((root, code, body))
}

/// The device identity is already saved, so even an interrupted response
/// leaves a retrievable device wrap. Don't wait for a UI acknowledgment
/// before saving the new root locally.
pub(super) async fn provision(
    dir: &std::path::Path,
    http: &dyn HttpTransport,
    account: &Account,
    token: &str,
    password: Option<&str>,
) -> Result<Option<String>, String> {
    let id = account.device_id.as_deref().ok_or("Missing device id.")?;
    let session = Session {
        http,
        origin: &account.relay_url,
        token,
    };
    let (root, code, body) = new_root(account).await?;
    let unchanged = || {
        if super::membership(dir, &account.relay_url, &account.user_id)?.as_ref() != Some(account) {
            return Err("Saved identity changed during recovery setup.".to_owned());
        }
        Ok(())
    };
    unchanged()?;
    let receipt = Receipt::new(dir, account, &root.public_key);
    receipt.stage(
        &code,
        body["recoveryCodeWrap"]
            .as_str()
            .ok_or("Missing code wrap.")?,
    )?;
    session
        .request("POST", "recovery/provision", Some(body))
        .await?;
    let mut saved = account.clone();
    saved.usk = Some(root.secret_key.clone());
    saved.recovery_secret_key = Some(root.secret_key.clone());
    saved.recovery_public_key = Some(root.public_key.clone());
    super::paths::save_checked_account(dir, &saved, unchanged)?;
    let backed_up = if let Some(password) = password {
        password_backup(&session, &root.secret_key, password)
            .await
            .is_ok()
    } else {
        false
    };
    let _ = session
        .certify(&saved, id, &root.public_key, &root.secret_key)
        .await;
    if backed_up {
        receipt.clear()?;
        Ok(None)
    } else {
        Ok(Some(code))
    }
}

/// Recover a persisted device. Reauthenticate for every attempt so a
/// previously failed poll or expired login token never strands the dialog.
/// # Errors
/// Returns transport errors and rejects a changed account. A wrong code
/// or key returns false, as does an approval that has not arrived yet.
pub async fn recover(
    dir: &std::path::Path,
    http: std::sync::Arc<dyn HttpTransport>,
    id: &str,
    method: &str,
    input: String,
    current: impl Fn() -> bool,
) -> Result<bool, String> {
    let account = super::paths::resolve_named_account(dir, Some(id), None)
        .map_err(|_| "Account unavailable.")?;
    if account.signed_out || account.account_id != id {
        return Err("Account unavailable.".into());
    }
    if let (Some(public), Some(secret)) = (&account.recovery_public_key, &account.usk) {
        // A background approval may have completed just before manual entry.
        if crypto::signing_key_matches_public_key(secret, public) {
            return Ok(current());
        }
    }
    let token = match device_token(&account, http.clone()).await {
        Ok(token) => token,
        Err(_) if method == "key" => String::new(),
        Err(_) => return Err("Could not verify this device.".into()),
    };
    let session = Session {
        origin: &account.relay_url,
        token: &token,
        http: http.as_ref(),
    };
    unlock_device(dir, &session, &account, method, input, current).await
}

async fn unlock_device(
    dir: &std::path::Path,
    session: &Session<'_>,
    account: &Account,
    method: &str,
    input: String,
    current: impl Fn() -> bool,
) -> Result<bool, String> {
    let id = account.device_id.as_deref().ok_or("Missing device id.")?;
    if id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err("Invalid device id.".into());
    }
    let public = account
        .recovery_public_key
        .as_deref()
        .ok_or("Missing account recovery key.")?;
    let secret = match method {
        "approval" => session.approved(account, id, public).await?,
        "code" => {
            let response = session
                .read::<kax_protocol::generated::RecoveryCodeWrapResponse>("recovery/code-wrap")
                .await?
                .ok_or("Recovery code unavailable.")?;
            if response.recovery_public_key != public {
                return Err("The recovery key changed. Sign in again.".into());
            }
            let wrap = parse_wrap(&response.recovery_code_wrap)
                .ok_or("Cannot read the recovery code backup.")?;
            let code = zeroize::Zeroizing::new(input);
            tokio::task::spawn_blocking(move || crypto::open_with_recovery_code(&wrap, &code))
                .await
                .map_err(|_| "Could not open recovery backup.")?
        }
        "key" => Some(input),
        _ => return Err("Unknown recovery method.".into()),
    };
    let Some(secret) = secret.filter(|key| crypto::signing_key_matches_public_key(key, public))
    else {
        return Ok(false);
    };
    let mut saved = account.clone();
    saved.usk = Some(secret.clone());
    saved.recovery_secret_key = Some(secret.clone());
    super::paths::save_checked_account(dir, &saved, || {
        if !current()
            || super::membership(dir, &account.relay_url, &account.user_id)?.as_ref()
                != Some(account)
        {
            return Err("Account changed during recovery.".to_owned());
        }
        Ok(())
    })?;
    // As in Tauri, an offline device still keeps its verified root; the
    // next sign-in retries certification.
    if !session.token.is_empty() {
        let _ = session.certify(&saved, id, public, &secret).await;
    }
    Ok(true)
}

pub(super) async fn restore(
    http: &dyn HttpTransport,
    account: &mut Account,
    token: &str,
    password: Option<&str>,
) -> Result<(), String> {
    let id = account.device_id.as_deref().ok_or("Missing device id.")?;
    if id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err("Invalid device id.".into());
    }
    let session = Session {
        http,
        origin: &account.relay_url,
        token,
    };
    let status = session
        .read::<RecoveryStatusResponse>("recovery/status")
        .await?
        .ok_or("Recovery status unavailable.")?;
    let has_root = account.usk.is_some() || account.recovery_secret_key.is_some();
    if !status.provisioned {
        if has_root {
            return Err(
                "This device holds an account key but the server has no recovery record.".into(),
            );
        }
        account.recovery_public_key = None;
        return Ok(());
    }
    let public = status
        .recovery_public_key
        .ok_or("Missing account recovery key.")?;
    let mut root = [account.usk.as_ref(), account.recovery_secret_key.as_ref()]
        .into_iter()
        .flatten()
        .find(|secret| crypto::signing_key_matches_public_key(secret, &public))
        .cloned();
    if root.is_none() && has_root {
        // Never replace a saved root just because the server supplies
        // another matching pair. Recovery after rotation must be explicit.
        return Err("The saved account key does not match this server.".into());
    }
    if root.is_none() {
        if let Some(password) = password {
            root = session.unlock(&public, password).await?;
        }
        if root.is_none() {
            root = session.approved(account, id, &public).await?;
        }
    }
    if let Some(secret) = root {
        // Certificates are best effort, as in enrolDevice: retry on the next login.
        let _ = session.certify(account, id, &public, &secret).await;
        account.usk = Some(secret.clone());
        account.recovery_secret_key = Some(secret);
    }
    account.recovery_public_key = Some(public);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Reply {
        public: Option<String>,
        approval: Option<Value>,
    }
    #[async_trait::async_trait]
    impl HttpTransport for Reply {
        async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
            assert!(req
                .headers
                .iter()
                .any(|(key, val)| key == "authorization" && val == "Bearer temporary"));
            let data = match req.url.strip_prefix("https://test.invalid/auth/").unwrap() {
                "recovery/status" => {
                    json!({"provisioned":self.public.is_some(),"recoveryPublicKey":self.public,
                    "devicesMissingWrap":[],"secureTierChosen":true,"rootWrapKinds":[]})
                }
                "recovery/wrap/new" => self.approval.clone().unwrap(),
                "devices/new/cert" => {
                    return Ok(HttpResponse {
                        status: 503,
                        body: vec![],
                    })
                }
                _ => panic!("unexpected request"),
            };
            Ok(HttpResponse {
                status: 200,
                body: serde_json::to_vec(&data).unwrap(),
            })
        }
    }

    fn fixture() -> Account {
        let device = crypto::generate_signing_key_pair();
        Account {
            relay_url: "https://test.invalid".into(),
            user_id: "me".into(),
            device_id: Some("new".into()),
            public_key: device.public_key,
            secret_key: device.secret_key,
            ..Account::default()
        }
    }

    #[tokio::test]
    async fn provisioning_persists_before_ack_and_preserves_a_code_when_password_backup_fails() {
        use super::super::paths;
        struct First<'a> {
            dir: &'a std::path::Path,
            backup: bool,
            wrap: std::sync::Mutex<String>,
        }
        #[async_trait::async_trait]
        impl HttpTransport for First<'_> {
            async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
                let local = paths::read_accounts(self.dir).pop().unwrap();
                if req.url.ends_with("/recovery/code-wrap") {
                    return Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&json!({
                            "recoveryPublicKey":local.recovery_public_key,
                            "recoveryCodeWrap":*self.wrap.lock().unwrap()
                        }))
                        .unwrap(),
                    });
                }
                let body: Value = serde_json::from_slice(&req.body.unwrap()).unwrap();
                let status = match req.url.strip_prefix("https://test.invalid/auth/").unwrap() {
                    "recovery/provision" => {
                        assert!(local.usk.is_none());
                        assert_eq!(body["deviceWraps"][0]["deviceId"], "new");
                        *self.wrap.lock().unwrap() =
                            body["recoveryCodeWrap"].as_str().unwrap().to_string();
                        200
                    }
                    "recovery/root-wrap/password" => {
                        assert!(local.usk.is_some());
                        assert!(body.get("chooseNormalTier").is_none());
                        if self.backup {
                            200
                        } else {
                            503
                        }
                    }
                    "devices/new/cert" => 200,
                    _ => panic!(),
                };
                Ok(HttpResponse {
                    status,
                    body: vec![],
                })
            }
        }
        for backup in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let mut account = fixture();
            account.account_id = paths::account_id_for(&account.relay_url, &account.user_id);
            paths::append_account(dir.path(), &account).unwrap();
            let http = First {
                dir: dir.path(),
                backup,
                wrap: Default::default(),
            };
            let code = provision(dir.path(), &http, &account, "token", Some("test-pass"))
                .await
                .unwrap();
            let local = paths::read_accounts(dir.path()).pop().unwrap();
            assert!(local.usk.is_some());
            assert_eq!(code.is_none(), backup);
            assert_eq!(
                pending_code(dir.path(), &http, &local, "token")
                    .await
                    .unwrap(),
                code
            );
            if let Some(code) = code {
                let wrap = parse_wrap(&http.wrap.lock().unwrap()).unwrap();
                assert_eq!(crypto::open_with_recovery_code(&wrap, &code), local.usk);
                assert!(acknowledge(dir.path(), &local.account_id, "wrong").is_err());
                let receipt = Receipt::new(
                    dir.path(),
                    &local,
                    local.recovery_public_key.as_ref().unwrap(),
                );
                assert!(!std::fs::read_to_string(&receipt.path)
                    .unwrap()
                    .contains(&code));
                *http.wrap.lock().unwrap() = "replacement".into();
                assert!(pending_code(dir.path(), &http, &local, "token")
                    .await
                    .unwrap()
                    .is_none());
                acknowledge(dir.path(), &local.account_id, &code).unwrap();
                assert!(!receipt.path.exists());
            }
        }
    }

    #[tokio::test]
    async fn recovery_accepts_only_the_bound_root_and_a_live_unchanged_membership() {
        use super::super::paths;
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let root = crypto::generate_signing_key_pair();
        let mut account = fixture();
        account.account_id = paths::account_id_for(&account.relay_url, &account.user_id);
        account.recovery_public_key = Some(root.public_key.clone());
        paths::append_account(dir, &account).unwrap();
        let http = Reply {
            public: Some(root.public_key.clone()),
            approval: None,
        };
        let session = Session {
            http: &http,
            origin: &account.relay_url,
            token: "temporary",
        };
        let wrong = crypto::generate_signing_key_pair().secret_key;
        assert!(
            !unlock_device(dir, &session, &account, "key", wrong, || true)
                .await
                .unwrap()
        );
        assert!(unlock_device(
            dir,
            &session,
            &account,
            "key",
            root.secret_key.clone(),
            || false
        )
        .await
        .is_err());
        let mut changed = account.clone();
        changed.display_name = "changed elsewhere".into();
        paths::append_account(dir, &changed).unwrap();
        assert!(unlock_device(
            dir,
            &session,
            &account,
            "key",
            root.secret_key.clone(),
            || true
        )
        .await
        .is_err());
        assert_eq!(paths::read_accounts(dir), vec![changed.clone()]);
        assert!(unlock_device(
            dir,
            &session,
            &changed,
            "key",
            root.secret_key.clone(),
            || true
        )
        .await
        .unwrap());
        assert_eq!(
            paths::read_accounts(dir).pop().unwrap().usk,
            Some(root.secret_key)
        );
    }

    #[tokio::test]
    async fn missing_remote_recovery_does_not_overwrite_a_local_root() {
        let mut account = fixture();
        let root = crypto::generate_signing_key_pair();
        account.usk = Some(root.secret_key.clone());
        let response = Reply {
            public: None,
            approval: None,
        };
        assert!(restore(&response, &mut account, "temporary", None)
            .await
            .is_err());
        assert_eq!(account.usk.as_ref(), Some(&root.secret_key));
    }

    #[tokio::test]
    async fn a_saved_key_mismatch_stops_before_any_replacement_wrap_is_read() {
        let mut account = fixture();
        let old = crypto::generate_signing_key_pair();
        let correct = crypto::generate_signing_key_pair();
        account.usk = Some(old.secret_key.clone());
        let response = Reply {
            public: Some(correct.public_key.clone()),
            approval: None,
        };
        assert!(
            restore(&response, &mut account, "temporary", Some("password"))
                .await
                .is_err()
        );
        assert_eq!(account.usk, Some(old.secret_key));
        account.recovery_secret_key = Some(correct.secret_key.clone());
        restore(&response, &mut account, "temporary", None)
            .await
            .unwrap();
        assert_eq!(account.usk, Some(correct.secret_key));
    }

    #[tokio::test]
    async fn accepts_only_approvals_for_the_account_root_even_when_certification_is_offline() {
        let mut account = fixture();
        let root = crypto::generate_signing_key_pair();
        let sender = crypto::generate_signing_key_pair();
        let sealed = crypto::box_seal(
            &root.secret_key,
            &crypto::convert_public_key(&account.public_key).unwrap(),
            &crypto::convert_secret_key(&sender.secret_key).unwrap(),
        )
        .unwrap();
        let mut response = Reply {
            public: Some(crypto::generate_signing_key_pair().public_key),
            approval: Some(json!({
                "boxed":sealed.ciphertext,"nonce":sealed.nonce,"senderPublicKey":sender.public_key,"recoveryPublicKey":root.public_key
            })),
        };
        assert!(restore(&response, &mut account, "temporary", None)
            .await
            .is_err());
        assert!(account.usk.is_none());
        response.public = Some(root.public_key.clone());
        restore(&response, &mut account, "temporary", None)
            .await
            .unwrap();
        assert_eq!(account.usk.as_ref(), Some(&root.secret_key));
    }
}
