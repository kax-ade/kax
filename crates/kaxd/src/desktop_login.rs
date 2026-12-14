//! Browser device grants for native desktop clients. Only the user-facing
//! verification URL and code leave Rust before approval.
use crate::device_auth::{key_proof, post_json, PURPOSE_DEVICE_START};
use crate::paths::{self, Account};
use kax_archive::HttpTransport;
use kax_protocol::generated::{DeviceAuthPollResponse, DeviceAuthStartResponse, DeviceInfo};
use std::path::Path;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use url::Url;

pub struct Grant {
    relay: String,
    keys: kax_crypto::SigningKeyPairB64,
    request: DeviceAuthStartResponse,
    expires: OffsetDateTime,
}

pub struct Approved {
    account: Account,
    previous: Option<Account>,
}

impl Approved {
    /// # Errors
    /// Refuses a stale account write, including an identity changed by another
    /// desktop window while device registration was in flight.
    pub fn save(&self, dir: &Path) -> Result<String, String> {
        if membership(dir, &self.account.relay_url, &self.account.user_id)? != self.previous {
            return Err("Saved identity changed during sign-in.".into());
        }
        paths::append_account(dir, &self.account).map_err(|e| e.to_string())?;
        Ok(self.account.account_id.clone())
    }

    /// Discard a newly issued credential after cancellation or a failed save.
    /// A re-used device's previous credential belongs to an existing session.
    pub async fn discard(self, http: &dyn HttpTransport) {
        if self.previous.is_none() {
            let _ = crate::sign_out::revoke_refresh_token(
                http,
                &self.account.relay_url,
                self.account.refresh_token.as_deref(),
            )
            .await;
        }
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
        let url = Url::parse(&relay).map_err(|e| e.to_string())?;
        if !matches!(url.scheme(), "http" | "https") || url.origin().ascii_serialization() != relay
        {
            return Err("Invalid server origin.".into());
        }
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

    #[must_use]
    pub fn public_request(&self) -> String {
        serde_json::json!({"userCode":self.request.user_code,
            "verificationUrl":self.request.verification_url,"interval":self.request.interval.clamp(1,30)}).to_string()
    }

    /// # Errors
    /// Refuses expired, denied or malformed responses. No disk writes occur
    /// until the caller confirms this is still the current dialog.
    pub async fn poll(
        &self,
        http: &dyn HttpTransport,
        dir: &Path,
    ) -> Result<Option<Approved>, String> {
        if OffsetDateTime::now_utc() >= self.expires {
            return Err("Device login expired.".into());
        }
        let response = post_json(
            http,
            &format!("{}/auth/device/poll", self.relay),
            None,
            &serde_json::json!({"deviceCode":self.request.device_code}),
        )
        .await?;
        if !response.ok() {
            return Err("Device login poll refused.".into());
        }
        let grant = match serde_json::from_value(response.body)
            .map_err(|_| "Invalid device login response.")?
        {
            DeviceAuthPollResponse::DeviceAuthPollPending(_) => return Ok(None),
            DeviceAuthPollResponse::DeviceAuthPollOk(grant) => grant,
            _ => return Err("Device login expired or denied.".into()),
        };
        let result = self.register(http, dir, &grant).await;
        if result.is_err() {
            let _ = crate::sign_out::revoke_refresh_token(
                http,
                &self.relay,
                Some(&grant.refresh_token),
            )
            .await;
        }
        result.map(Some)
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
            || OffsetDateTime::now_utc() >= self.expires
        {
            return Err("Invalid or expired grant.".into());
        }
        let id = paths::account_id_for(&self.relay, &grant.user_id);
        let previous = membership(dir, &self.relay, &grant.user_id)?;
        let mut account = previous.clone().unwrap_or_else(|| Account {
            account_id: id,
            relay_url: self.relay.clone(),
            user_id: grant.user_id.clone(),
            display_name: grant.user_id.clone(),
            public_key: self.keys.public_key.clone(),
            secret_key: self.keys.secret_key.clone(),
            ..Account::default()
        });
        if account.user_id != grant.user_id
            || !paths::same_relay_url(&account.relay_url, &self.relay)
            || account.secret_key.is_empty()
        {
            return Err("Saved identity does not match.".into());
        }
        // Use the existing device key on re-entry: archive grants are sealed to it.
        let proof = key_proof(
            http,
            &self.relay,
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
        if account.public_key == self.keys.public_key {
            if grant
                .device_id
                .as_ref()
                .is_some_and(|id| id != &registered.device_id)
            {
                return Err("Device identity mismatch.".into());
            }
            account.refresh_token = Some(grant.refresh_token.clone());
        } else {
            // The browser grant belongs to the temporary device, never to
            // the existing archive key. Discard its credential on re-entry.
            let _ = crate::sign_out::revoke_refresh_token(
                http,
                &self.relay,
                Some(&grant.refresh_token),
            )
            .await;
        }
        account.device_id = Some(registered.device_id);
        account.signed_out = false;
        Ok(Approved { account, previous })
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
            let body: serde_json::Value = serde_json::from_slice(&req.body.unwrap()).unwrap();
            let data = match req.url.strip_prefix("https://site.invalid/").unwrap() {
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
                other => panic!("unexpected route {other}"),
            };
            Ok(kax_archive::HttpResponse {
                status: 200,
                body: serde_json::to_vec(&data).unwrap(),
            })
        }
    }

    #[tokio::test]
    async fn approval_waits_for_commit_reuses_keys_and_rejects_stale_records() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let relay = "https://site.invalid";
        let start = || Grant::start(&Relay, relay.to_owned());
        let first = start().await.unwrap();
        assert!(!first.public_request().contains("private"));
        let approved = first.poll(&Relay, dir).await.unwrap().unwrap();
        assert!(paths::read_accounts(dir).is_empty());
        let id = approved.save(dir).unwrap();
        let mut account = paths::resolve_named_account(dir, Some(&id), None).unwrap();
        let original = account.public_key.clone();
        account.usk = Some("existing-root".into());
        paths::append_account(dir, &account).unwrap();
        let stale = start()
            .await
            .unwrap()
            .poll(&Relay, dir)
            .await
            .unwrap()
            .unwrap();
        paths::sign_out_account(dir, relay, "me").unwrap();
        assert!(stale.save(dir).is_err());
        let next = start()
            .await
            .unwrap()
            .poll(&Relay, dir)
            .await
            .unwrap()
            .unwrap();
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
