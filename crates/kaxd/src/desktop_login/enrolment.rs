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
        let response = self
            .http
            .send(HttpRequest {
                method,
                url: format!("{}/auth/{path}", self.origin.trim_end_matches('/')),
                headers: vec![
                    ("authorization".into(), format!("Bearer {}", self.token)),
                    ("content-type".into(), "application/json".into()),
                ],
                body: body.map(|v| v.to_string().into_bytes()),
            })
            .await
            .map_err(|_| "Could not reach account recovery.")?;
        if !response.ok() && !(method == "GET" && response.status == 404) {
            return Err(format!("Account recovery failed ({}).", response.status));
        }
        Ok(response)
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
        let cert = DeviceCertBody {
            user_id: account.user_id.clone(),
            device_id: id.into(),
            device_public_key: account.public_key.clone(),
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
