//! Browser device grants for native desktop clients. Only the user-facing
//! verification URL and code leave Rust before approval.
use crate::device_auth::{key_proof, post_json, PURPOSE_DEVICE_START};
use crate::paths::{self, Account};
use kax_archive::HttpTransport;
use kax_protocol::generated::{DeviceAuthPollResponse, DeviceAuthStartResponse, DeviceInfo};
use std::path::Path;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use url::Url;

mod enrolment;
pub use enrolment::{
    account_recovery, acknowledge, delete_account, recover, reset_recovery_identity, rotate_code,
    sign_in_request, AccountFile,
};
pub mod registration;

fn check_origin(relay: &str) -> Result<(), String> {
    let url = Url::parse(relay).map_err(|_| "Invalid server origin.")?;
    if !matches!(url.scheme(), "http" | "https") || url.origin().ascii_serialization() != relay {
        return Err("Invalid server origin.".into());
    }
    Ok(())
}

pub struct Grant {
    relay: String,
    keys: kax_crypto::SigningKeyPairB64,
    request: DeviceAuthStartResponse,
    expires: OffsetDateTime,
}

pub struct Approved {
    account: Account,
    previous: Option<Account>,
    token: zeroize::Zeroizing<String>,
    temporary_refresh: Option<zeroize::Zeroizing<String>>,
}

pub enum LoginPoll {
    Pending,
    RateLimited,
    Denied,
    Expired,
    Approved(Box<Approved>),
}

// Same domain and high 20 bits as the phone's deviceKeyFingerprint.
fn fingerprint(public_key: &str) -> Result<String, String> {
    verification_digits("kax-device-auth-fp ", public_key)
}

fn verification_digits(domain: &str, public_key: &str) -> Result<String, String> {
    use sha2::{Digest, Sha512};
    let key = kax_crypto::b64_decode(public_key).map_err(|_| "Invalid device key.")?;
    let digest = Sha512::new()
        .chain_update(domain.as_bytes())
        .chain_update(key)
        .finalize();
    let bits = u32::from_be_bytes([0, digest[0], digest[1], digest[2]]) >> 4;
    Ok(format!("{:03}-{:03}", (bits / 1000) % 1000, bits % 1000))
}

impl Approved {
    /// # Errors
    /// Refuses a stale account write, including an identity changed by another
    /// desktop window while device registration was in flight.
    pub fn save(&self, dir: &Path) -> Result<String, String> {
        paths::save_checked_account(dir, &self.account, || {
            if membership(dir, &self.account.relay_url, &self.account.user_id)? != self.previous {
                return Err("Saved identity changed during sign-in.".into());
            }
            Ok(())
        })?;
        Ok(self.account.account_id.clone())
    }

    /// Run after the guarded save, outside the UI lock. On cancellation or
    /// failure the old token is still current; on success it is superseded.
    async fn retire_unused(&self, http: &dyn HttpTransport, saved: bool) {
        if let Some(temporary) = &self.temporary_refresh {
            let _ = crate::sign_out::revoke_refresh_token(
                http,
                &self.account.relay_url,
                Some(temporary),
            )
            .await;
        }
        let old = self
            .previous
            .as_ref()
            .and_then(|a| a.refresh_token.as_deref());
        let new = self.account.refresh_token.as_deref();
        if old != new {
            let unused = if saved { old } else { new };
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                crate::sign_out::revoke_refresh_token(http, &self.account.relay_url, unused),
            )
            .await;
        }
    }

    /// Complete a guarded local save before first-device provisioning. The
    /// device key must be durable before the relay can seal a root to it.
    /// # Errors
    /// Returns cancellation, storage and recovery setup errors.
    pub async fn finish(
        self,
        dir: &Path,
        http: &dyn HttpTransport,
        saved: Result<String, String>,
        password: Option<&str>,
    ) -> Result<String, String> {
        let result = match &saved {
            Ok(id) => {
                let code = if self.account.recovery_public_key.is_none() {
                    enrolment::provision(dir, http, &self.account, &self.token, password).await
                } else {
                    enrolment::pending_code(dir, http, &self.account, &self.token).await
                };
                code.and_then(|code| {
                    let verification = if self.account.recovery_public_key.is_some() && self.account.usk.is_none() {
                        Some(verification_digits(
                            &format!("kax-device-sas {} ", self.account.user_id),
                            &self.account.public_key,
                        )?)
                    } else {
                        None
                    };
                    Ok(serde_json::json!({"accountId":id,"recoveryCode":code,"verification":verification,
                        "displayName":self.account.display_name,"relayUrl":self.account.relay_url}).to_string())
                })
            }
            Err(error) => Err(error.clone()),
        };
        self.retire_unused(http, saved.is_ok()).await;
        result
    }
}

fn membership(dir: &Path, relay: &str, user: &str) -> Result<Option<Account>, String> {
    let rows = paths::read_accounts(dir);
    let mut known = rows
        .into_iter()
        .filter(|row| row.user_id == user && paths::same_relay_url(&row.relay_url, relay));
    let held = known.next();
    if known.next().is_some() {
        return Err("Ambiguous saved identity.".into());
    }
    for url in [
        relay.to_owned(),
        format!("{}/", relay.trim_end_matches('/')),
    ] {
        let id = paths::account_id_for(&url, user);
        if paths::account_path(dir, &id).exists()
            && held.as_ref().is_none_or(|row| row.account_id != id)
        {
            return Err("Saved account is unreadable.".into());
        }
    }
    Ok(held)
}

fn validate(relay: &str, request: &DeviceAuthStartResponse) -> Result<OffsetDateTime, String> {
    let url = Url::parse(&request.verification_url).map_err(|e| e.to_string())?;
    let codes: Vec<_> = url.query_pairs().collect();
    if url.origin().ascii_serialization() != relay
        || url.path() != "/device"
        || !url.username().is_empty()
        || url.password().is_some()
        || request.user_code.is_empty()
        || request.device_code.is_empty()
        || codes.len() != 1
        || codes[0].0 != "user_code"
        || url.fragment().is_some()
        || codes[0].1 != request.user_code
    {
        return Err("Invalid device verification URL.".into());
    }
    let now = OffsetDateTime::now_utc();
    let expires =
        OffsetDateTime::parse(&request.expires_at, &Rfc3339).map_err(|e| e.to_string())?;
    if expires <= now {
        return Err("Device login expired.".into());
    }
    Ok(expires.min(now + time::Duration::minutes(10)))
}

impl Grant {
    /// # Errors
    /// Refuses non-origin addresses, failed challenges and invalid grants.
    pub async fn start(http: &dyn HttpTransport, relay: String) -> Result<Self, String> {
        check_origin(&relay)?;
        let keys = kax_crypto::generate_signing_key_pair();
        let proof = key_proof(
            http,
            &relay,
            &keys.public_key,
            &keys.secret_key,
            PURPOSE_DEVICE_START,
        )
        .await?;
        let response = post_json(http,&format!("{relay}/auth/device/start"),None,
            &serde_json::json!({"deviceKind":"desktop","devicePublicKey":keys.public_key,"proof":proof})).await?;
        if !response.ok() {
            return Err("Device login refused.".into());
        }
        let request = serde_json::from_value(response.body).map_err(|_| "Invalid device grant.")?;
        let expires = validate(&relay, &request)?;
        Ok(Self {
            relay,
            keys,
            request,
            expires,
        })
    }

    /// # Errors
    /// Reject an invalid locally generated public key.
    pub fn public_request(&self) -> Result<String, String> {
        Ok(serde_json::json!({"userCode":self.request.user_code,
            "keyFingerprint": fingerprint(&self.keys.public_key)?,
            "expiresAt":self.expires.unix_timestamp()*1000,
            "verificationUrl":self.request.verification_url,"interval":self.request.interval.clamp(1,30)}).to_string())
    }

    /// # Errors
    /// Refuses expired, denied or malformed responses. No disk writes occur
    /// until the caller confirms this is still the current dialog.
    pub async fn poll(&self, http: &dyn HttpTransport, dir: &Path) -> Result<LoginPoll, String> {
        if OffsetDateTime::now_utc() >= self.expires {
            return Ok(LoginPoll::Expired);
        }
        let response = post_json(
            http,
            &format!("{}/auth/device/poll", self.relay),
            None,
            &serde_json::json!({"deviceCode":self.request.device_code}),
        )
        .await?;
        if response.status == 429 {
            return Ok(LoginPoll::RateLimited);
        }
        if !response.ok() {
            return Err("Device login poll refused.".into());
        }
        let grant = match serde_json::from_value(response.body)
            .map_err(|_| "Invalid device login response.")?
        {
            DeviceAuthPollResponse::DeviceAuthPollPending(_) => return Ok(LoginPoll::Pending),
            DeviceAuthPollResponse::DeviceAuthPollOk(grant) => grant,
            DeviceAuthPollResponse::DeviceAuthPollDenied(_) => return Ok(LoginPoll::Denied),
            DeviceAuthPollResponse::DeviceAuthPollExpired(_) => return Ok(LoginPoll::Expired),
        };
        let credentials = Credentials {
            relay: &self.relay,
            keys: &self.keys,
            method: Method::Device {
                expires: self.expires,
            },
        };
        credentials
            .complete(http, dir, &grant)
            .await
            .map(Box::new)
            .map(LoginPoll::Approved)
    }
}

/// Submit to exactly the verified origin via the non-redirecting transport.
/// # Errors
/// Refuses invalid origins, rejected passwords and failed device registration.
pub async fn password_login(
    http: &dyn HttpTransport,
    dir: &Path,
    relay: &str,
    email: &str,
    password: &str,
) -> Result<Approved, String> {
    check_origin(relay)?;
    let response = post_json(
        http,
        &format!("{relay}/auth/login"),
        None,
        &serde_json::json!({"email":email.trim(),"password":password}),
    )
    .await
    .map_err(|_| "Could not reach the server.")?;
    if !response.ok() {
        return Err(match response.status {
            401=>"That email or password was not recognised.",
            403 if response.body["error"]=="account suspended"=>"This account has been suspended by the relay's operator.",
            403 if response.body["error"]=="email not verified"=>"This account's email address has not been confirmed yet. Use the link the relay sent you, then sign in.",
            _=>"The server refused sign-in.",
        }.into());
    }
    let login: kax_protocol::generated::LoginResponse =
        serde_json::from_value(response.body).map_err(|_| "Invalid sign-in response.")?;
    let keys = kax_crypto::generate_signing_key_pair();
    let credentials = Credentials {
        relay,
        keys: &keys,
        method: Method::Password {
            display_name: &login.display_name,
            password,
        },
    };
    credentials
        .complete(
            http,
            dir,
            &kax_protocol::generated::DeviceAuthPollOk {
                user_id: login.user_id,
                token: login.token,
                refresh_token: login.refresh_token,
                status: "ok".to_owned(),
                device_id: None,
            },
        )
        .await
}

enum Method<'a> {
    Device {
        expires: OffsetDateTime,
    },
    Password {
        display_name: &'a str,
        password: &'a str,
    },
}

struct Credentials<'a> {
    relay: &'a str,
    keys: &'a kax_crypto::SigningKeyPairB64,
    method: Method<'a>,
}

impl Credentials<'_> {
    async fn complete(
        &self,
        http: &dyn HttpTransport,
        dir: &Path,
        grant: &kax_protocol::generated::DeviceAuthPollOk,
    ) -> Result<Approved, String> {
        let result = self.register(http, dir, grant).await;
        if result.is_err() {
            let _ =
                crate::sign_out::revoke_refresh_token(http, self.relay, Some(&grant.refresh_token))
                    .await;
        }
        result
    }

    async fn register(
        &self,
        http: &dyn HttpTransport,
        dir: &Path,
        grant: &kax_protocol::generated::DeviceAuthPollOk,
    ) -> Result<Approved, String> {
        if grant.user_id.is_empty()
            || grant.token.is_empty()
            || grant.refresh_token.is_empty()
            || matches!(self.method, Method::Device { expires } if OffsetDateTime::now_utc() >= expires)
        {
            return Err("Invalid or expired grant.".into());
        }
        let id = paths::account_id_for(self.relay, &grant.user_id);
        let previous = membership(dir, self.relay, &grant.user_id)?;
        let mut account = previous.clone().unwrap_or_else(|| Account {
            account_id: id,
            relay_url: self.relay.to_owned(),
            user_id: grant.user_id.clone(),
            display_name: grant.user_id.clone(),
            public_key: self.keys.public_key.clone(),
            secret_key: self.keys.secret_key.clone(),
            ..Account::default()
        });
        if account.user_id != grant.user_id
            || !paths::same_relay_url(&account.relay_url, self.relay)
            || account.secret_key.is_empty()
        {
            return Err("Saved identity does not match.".into());
        }
        // Use the existing device key on re-entry: archive grants are sealed to it.
        let proof = key_proof(
            http,
            self.relay,
            &account.public_key,
            &account.secret_key,
            "device-register",
        )
        .await?;
        let device = post_json(http,&format!("{}/auth/devices",self.relay),Some(&grant.token),
            &serde_json::json!({"kind":"desktop","name":"desktop","publicKey":account.public_key,"proof":proof})).await?;
        if !device.ok() {
            return Err("Device registration refused.".into());
        }
        let registered: DeviceInfo =
            serde_json::from_value(device.body).map_err(|_| "Invalid device response.")?;
        if registered.public_key != account.public_key
            || registered.revoked_at.is_some()
            || registered.device_id.is_empty()
        {
            return Err("Device identity mismatch.".into());
        }
        if let Method::Password { display_name, .. } = self.method {
            if !display_name.trim().is_empty() {
                account.display_name = display_name.trim().to_owned();
            }
        }
        let temporary = matches!(self.method, Method::Device { .. })
            && account.public_key != self.keys.public_key;
        if !temporary {
            if grant
                .device_id
                .as_ref()
                .is_some_and(|id| id != &registered.device_id)
            {
                return Err("Device identity mismatch.".into());
            }
            account.refresh_token = Some(grant.refresh_token.clone());
        }
        account.device_id = Some(registered.device_id);
        let password = match self.method {
            Method::Password { password, .. } => Some(password),
            Method::Device { .. } => None,
        };
        enrolment::restore(http, &mut account, &grant.token, password).await?;
        account.signed_out = false;
        account.deleted_at_relay = false;
        Ok(Approved {
            account,
            previous,
            token: zeroize::Zeroizing::new(grant.token.clone()),
            temporary_refresh: temporary
                .then(|| zeroize::Zeroizing::new(grant.refresh_token.clone())),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Relay;
    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(
            &self,
            req: kax_archive::HttpRequest,
        ) -> kax_archive::Result<kax_archive::HttpResponse> {
            if req.url == "https://site.invalid/auth/recovery/status" {
                return Ok(kax_archive::HttpResponse {status:200,body:serde_json::to_vec(&json!({
                    "provisioned":true,"devicesMissingWrap":[],"recoveryPublicKey":"ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ="
                })).unwrap()});
            }
            if req.url == "https://site.invalid/auth/recovery/root-wrap/password"
                || req.url == "https://site.invalid/auth/recovery/wrap/first"
            {
                return Ok(kax_archive::HttpResponse {
                    status: 404,
                    body: vec![],
                });
            }
            let body: serde_json::Value = serde_json::from_slice(&req.body.unwrap()).unwrap();
            let data = match req.url.strip_prefix("https://site.invalid/").unwrap() {
                "auth/login" => {
                    assert_eq!(body["email"], "member@example.org");
                    match body["password"].as_str().unwrap() {
                        "valid" => {
                            json!({"userId":"me","displayName":"Member","refreshToken":"refresh","token":"temporary"})
                        }
                        "returning" => {
                            json!({"userId":"me","displayName":"  ","refreshToken":"new","token":"temporary"})
                        }
                        reason => {
                            return Ok(kax_archive::HttpResponse {
                                status: if reason == "wrong" { 401 } else { 403 },
                                body: serde_json::to_vec(&json!({"error":reason})).unwrap(),
                            })
                        }
                    }
                }
                "auth/challenge" => {
                    json!({"challengeId":"abc","nonce":kax_crypto::b64_encode(&[7;32])})
                }
                "auth/device/start" => {
                    assert_eq!(body["deviceKind"], "desktop");
                    json!({"userCode":"ABC","deviceCode":"private","interval":2,
                        "expiresAt":"2099-02-01T00:00:00Z","verificationUrl":"https://site.invalid/device?user_code=ABC"})
                }
                "auth/device/poll" => json!({"status":"ok","token":"temporary","userId":"me",
                    "deviceId":"first","refreshToken":"refresh"}),
                "auth/devices" => {
                    json!({"deviceId":"first","kind":"desktop","publicKey":body["publicKey"],
                    "name":"desktop","revokedAt":null,"createdAt":"now","lastSeenAt":"now"})
                }
                "auth/logout" => json!({"ok":true}),
                "auth/devices/first/cert" => json!({}),
                other => panic!("unexpected route {other}"),
            };
            Ok(kax_archive::HttpResponse {
                status: 200,
                body: serde_json::to_vec(&data).unwrap(),
            })
        }
    }

    #[tokio::test]
    async fn password_errors_do_not_create_accounts_and_success_persists_the_display_name() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let login = |password| {
            password_login(
                &Relay,
                dir,
                "https://site.invalid",
                " member@example.org ",
                password,
            )
        };
        for (input, detail) in [
            ("wrong", "not recognised"),
            ("email not verified", "not been confirmed"),
            ("disabled", "refused"),
            ("account suspended", "suspended"),
        ] {
            assert!(login(input).await.err().unwrap().contains(detail));
        }
        assert!(paths::read_accounts(dir).is_empty());
        let account = login("valid").await.unwrap();
        let id = account.save(dir).unwrap();
        let saved = paths::resolve_named_account(dir, Some(&id), None).unwrap();
        assert_eq!(saved.display_name, "Member");
        assert_eq!(saved.refresh_token.as_deref(), Some("refresh"));
    }

    #[tokio::test]
    async fn new_machine_unlocks_a_tauri_password_wrap_and_certifies_the_local_key() {
        struct SecondMachine(std::sync::atomic::AtomicBool);
        #[async_trait::async_trait]
        impl HttpTransport for SecondMachine {
            async fn send(
                &self,
                request: kax_archive::HttpRequest,
            ) -> kax_archive::Result<kax_archive::HttpResponse> {
                let public = "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=";
                let data = match request.url.strip_prefix("https://site.invalid/").unwrap() {
                    "auth/login" => {
                        json!({"userId":"me","displayName":"Member","refreshToken":"refresh","token":"temporary"})
                    }
                    "auth/recovery/root-wrap/password" => {
                        json!({"kind":"password","recoveryPublicKey":public,
                        "wrap":json!({
                            "salt":"AAECAwQFBgcICQoLDA0ODw==",
                            "nonce":"EBESExQVFhcYGRobHB0eHyAhIiMkJSYn",
                            "ciphertext":"3Odza3vOYg837sjGYwwEeCOD/jM9UQdUJp789T2EuEFzyTkFA/iSXetw0SrJSlIHOVbr8B7Oy7gzEdqSjyT3tro9vDbDxWLIkOYIOYoptRsUa2ZTQg4M8UaKiuZJhoH68Q3cJXMYWs0="
                        }).to_string()})
                    }
                    "auth/devices/first/cert" => {
                        use kax_forwarder::device_cert::{verify_device_cert, CertVerdict};
                        assert_eq!(request.method, "PUT");
                        let body: serde_json::Value =
                            serde_json::from_slice(&request.body.unwrap()).unwrap();
                        let cert: kax_protocol::generated::DeviceCertBody =
                            serde_json::from_str(body["cert"].as_str().unwrap()).unwrap();
                        assert_eq!(
                            verify_device_cert(
                                public,
                                "me",
                                Some("first"),
                                &cert.device_public_key,
                                Some(&cert),
                                body["sig"].as_str()
                            ),
                            CertVerdict::Ok
                        );
                        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
                        json!({})
                    }
                    _ => return Relay.send(request).await,
                };
                Ok(kax_archive::HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&data).unwrap(),
                })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let http = SecondMachine(Default::default());
        let approved = password_login(
            &http,
            dir.path(),
            "https://site.invalid",
            "member@example.org",
            "test-密码-42",
        )
        .await
        .unwrap();
        assert!(approved.account.usk.is_some());
        assert_eq!(approved.account.usk, approved.account.recovery_secret_key);
        assert!(http.0.load(std::sync::atomic::Ordering::Relaxed));
        assert!(paths::read_accounts(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn password_reentry_keeps_the_saved_name_and_only_retires_the_unused_token() {
        #[derive(Default)]
        struct Log(std::sync::Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl HttpTransport for Log {
            async fn send(
                &self,
                req: kax_archive::HttpRequest,
            ) -> kax_archive::Result<kax_archive::HttpResponse> {
                if req.url.ends_with("/auth/logout") {
                    let body: serde_json::Value =
                        serde_json::from_slice(req.body.as_ref().unwrap()).unwrap();
                    self.0
                        .lock()
                        .unwrap()
                        .push(body["refreshToken"].as_str().unwrap().to_owned());
                }
                Relay.send(req).await
            }
        }
        let http = Log::default();
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let login = |password| {
            password_login(
                &http,
                dir,
                "https://site.invalid",
                "member@example.org",
                password,
            )
        };
        let id = login("valid").await.unwrap().save(dir).unwrap();
        let saved = || paths::resolve_named_account(dir, Some(&id), None).unwrap();
        let cancelled = login("returning").await.unwrap();
        assert_eq!(cancelled.account.display_name, "Member");
        cancelled.retire_unused(&http, false).await;
        assert_eq!(saved().refresh_token.as_deref(), Some("refresh"));
        assert_eq!(*http.0.lock().unwrap(), ["new"]);
        let approved = login("returning").await.unwrap();
        assert_eq!(*http.0.lock().unwrap(), ["new"]);
        approved.save(dir).unwrap();
        approved.retire_unused(&http, true).await;
        assert_eq!(saved().refresh_token.as_deref(), Some("new"));
        assert_eq!(*http.0.lock().unwrap(), ["new", "refresh"]);
    }

    #[tokio::test]
    async fn approval_waits_for_commit_reuses_keys_and_rejects_stale_records() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let relay = "https://site.invalid";
        let start = || Grant::start(&Relay, relay.to_owned());
        let first = start().await.unwrap();
        let public = first.public_request().unwrap();
        assert!(!public.contains("private"));
        assert!(!public.contains(&first.keys.secret_key));
        assert_eq!(
            fingerprint(&kax_crypto::b64_encode(&[0; 32])).unwrap(),
            "713-821"
        );
        let LoginPoll::Approved(approved) = first.poll(&Relay, dir).await.unwrap() else {
            panic!()
        };
        assert!(paths::read_accounts(dir).is_empty());
        let id = approved.save(dir).unwrap();
        let mut account = paths::resolve_named_account(dir, Some(&id), None).unwrap();
        let original = account.public_key.clone();
        account.usk = Some(
            kax_crypto::signing_key_pair_from_seed(&std::array::from_fn(|i| {
                u8::try_from(i + 1).unwrap()
            }))
            .secret_key,
        );
        paths::append_account(dir, &account).unwrap();
        let LoginPoll::Approved(stale) = start().await.unwrap().poll(&Relay, dir).await.unwrap()
        else {
            panic!()
        };
        paths::sign_out_account(dir, relay, "me").unwrap();
        assert!(stale.save(dir).is_err());
        let LoginPoll::Approved(next) = start().await.unwrap().poll(&Relay, dir).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(next.save(dir).unwrap(), id);
        let saved = paths::resolve_named_account(dir, Some(&id), None).unwrap();
        assert_eq!(saved.public_key, original);
        assert_eq!(saved.usk, account.usk);
        assert!(saved.refresh_token.is_none());
    }

    #[test]
    fn verification_is_bound_to_one_origin_and_one_matching_code() {
        let mut request = DeviceAuthStartResponse {
            device_code: "private".into(),
            user_code: "ABC".into(),
            verification_url: "https://site.invalid/device?user_code=ABC".into(),
            interval: 5,
            expires_at: "2099-02-01T00:00:00Z".into(),
        };
        let origin = "https://site.invalid";
        assert!(validate(origin, &request).is_ok());
        for url in [
            "https://other.invalid/device?user_code=ABC",
            "https://site.invalid/else?user_code=ABC",
            "https://site.invalid/device?user_code=OTHER",
            "https://site.invalid/device?user_code=ABC#other",
            "https://site.invalid/device?user_code=ABC&other=1",
            "https://site.invalid/device?user_code=ABC&user_code=other",
        ] {
            request.verification_url = url.into();
            assert!(validate(origin, &request).is_err());
        }
    }
}
