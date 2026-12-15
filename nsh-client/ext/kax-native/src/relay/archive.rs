//! Archive keys never cross the native boundary. A fork binds both the
//! inventory selection and the target pin displayed before submission.
use super::{Instance, RelayFleetClient};
use kax_crypto::{Sealed, box_open, box_seal, convert_public_key, convert_secret_key};
use kax_forwarder::relay_transport::{FileMachineKeyPins, MachineKeyPinStore};
use kax_protocol::generated::{
    ArchiveChunkEncodingSchema as Encoding, ArchiveContentsResponse as Contents,
    ArchiveForkRequest, ArchiveForkResponse, ArchiveModeSchema, ArchiveUnwrapMaterial as Wrap,
    FrameScope, KeyGrant,
};
use std::path::Path;
mod bundle;
mod reader;
pub(super) use bundle::pack;
pub(super) use reader::view;

pub(super) struct Identity {
    pins: FileMachineKeyPins,
    device: String,
    public: String,
    owner: Option<String>,
}

impl Identity {
    pub(super) fn new(dir: &Path, account: &kaxd::paths::Account) -> Self {
        Self {
            pins: FileMachineKeyPins::new(dir.join("known_machines.json"), &account.relay_url),
            device: account.secret_key.clone(),
            public: account.public_key.clone(),
            owner: account
                .usk
                .clone()
                .or_else(|| account.recovery_secret_key.clone()),
        }
    }

    pub(super) fn pin(&self, id: &str) -> Option<String> {
        self.pins.get(id).filter(|k| !k.is_empty())
    }

    fn grant(
        &self,
        contents: &Contents,
        relay: Option<&str>,
        req: &Fork,
        new_id: &str,
        user: &str,
    ) -> Result<KeyGrant, String> {
        let target = self
            .pin(&req.target_machine_id)
            .filter(|key| key == &req.target_key)
            .and_then(|key| convert_public_key(&key))
            .ok_or("Connect to the target machine to verify its key before forking.")?;
        let key = self.keys(contents,relay).into_values().next()
            .ok_or("No verified archive key for this account. Check the source machine and archive access.")?;
        self.seal(&key, &target, req, new_id, user)
    }

    fn keys(
        &self,
        contents: &Contents,
        relay: Option<&str>,
    ) -> std::collections::BTreeMap<u64, String> {
        let source = contents
            .archive
            .machine_id
            .as_deref()
            .and_then(|id| self.pin(id));
        // An owner wrap and a device grant can coexist. As in Tauri, choose
        // the earliest epoch for which this account can actually open a key.
        contents
            .unwraps
            .iter()
            .filter_map(|wrap| {
                let (epoch, sender, boxed, nonce, secret) = match wrap {
                    Wrap::ArchiveUnwrapGrant(w)
                        if source.as_ref() == Some(&w.sender_public_key)
                            || relay == Some(w.sender_public_key.as_str()) =>
                    {
                        (
                            w.key_id,
                            &w.sender_public_key,
                            &w.boxed,
                            &w.nonce,
                            &self.device,
                        )
                    }
                    Wrap::ArchiveUnwrapOwner(w)
                        if source.as_ref() == Some(&w.sender_public_key) =>
                    {
                        (
                            w.key_id,
                            &w.sender_public_key,
                            &w.boxed,
                            &w.nonce,
                            self.owner.as_ref()?,
                        )
                    }
                    _ => return None,
                };
                let opened = box_open(
                    &Sealed {
                        nonce: nonce.clone(),
                        ciphertext: boxed.clone(),
                    },
                    &convert_public_key(sender)?,
                    &convert_secret_key(secret).ok()?,
                )?;
                (epoch >= 0.
                    && epoch.fract() == 0.
                    && epoch <= 9_007_199_254_740_991.
                    && kax_crypto::b64_decode(&opened).ok()?.len() == 32)
                    .then_some((epoch as u64, opened))
            })
            .collect()
    }

    fn seal(
        &self,
        key: &str,
        target: &str,
        req: &Fork,
        new_id: &str,
        user: &str,
    ) -> Result<KeyGrant, String> {
        let sealed = box_seal(
            key,
            target,
            &convert_secret_key(&self.device).map_err(|_| "Invalid account key.")?,
        )
        .map_err(|_| "Could not seal archive key.")?;
        Ok(KeyGrant {
            scope: FrameScope::Session,
            machine_id: req.target_machine_id.clone(),
            session_id: Some(new_id.into()),
            grantee_user_id: user.into(),
            grantee_device_id: None,
            key_id: None,
            sender_public_key: self.public.clone(),
            boxed_key: sealed.ciphertext,
            nonce: sealed.nonce,
        })
    }
}

pub(super) fn segment(id: &str) -> Result<String, String> {
    if id.is_empty() || matches!(id, "." | "..") {
        return Err("Invalid archive identifier.".into());
    }
    Ok(url::form_urlencoded::byte_serialize(id.as_bytes())
        .collect::<String>()
        .replace('+', "%20"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fork {
    id: String,
    session_id: String,
    workspace_id: String,
    machine_id: Option<String>,
    target_machine_id: String,
    target_key: String,
    cwd: String,
}

fn pure_raw(contents: &Contents) -> bool {
    let chunks = if contents.chunks.is_empty() {
        contents.archive.archive_mode == Some(ArchiveModeSchema::Raw)
    } else {
        contents
            .chunks
            .iter()
            .all(|c| c.encoding == Some(Encoding::Raw))
    };
    chunks
        && contents
            .projection
            .as_ref()
            .is_none_or(|p| p.encoding == Some(Encoding::Raw))
}

pub(super) async fn fork(
    this: Instance<RelayFleetClient>,
    raw: &str,
    url: &str,
    user: &str,
) -> Result<String, String> {
    let req: Fork = serde_json::from_str(raw).map_err(|_| "Invalid fork request.")?;
    let identity = this
        .with(|c| {
            c.active
                .as_ref()
                .filter(|f| f.relay_url == url && f.user_id == user)
                .map(|f| f.archive.clone())
        })
        .ok_or("Relay disconnected.")?;
    let current = || {
        this.with(|c| {
            c.active
                .as_ref()
                .is_some_and(|f| std::sync::Arc::ptr_eq(&identity, &f.archive))
        })
    };
    let expected = Some((url, user));
    let base = format!("/archives/{}", segment(&req.session_id)?);
    let target = segment(&req.target_machine_id)?;
    let data = RelayFleetClient::account_request(
        this.clone(),
        "GET",
        format!("{base}/contents"),
        None,
        expected,
    )
    .await?;
    let contents: Contents =
        serde_json::from_str(&data).map_err(|_| "Invalid archive contents.")?;
    let a = &contents.archive;
    if !current() {
        return Err("Relay disconnected.".into());
    }
    if a.workspace_id != req.workspace_id
        || a.id != req.id
        || a.session_id != req.session_id
        || req.machine_id.is_some() && a.machine_id != req.machine_id
    {
        return Err("Archive changed. Refresh the list.".into());
    }
    let new_id = uuid::Uuid::new_v4().to_string();
    if !pure_raw(&contents) {
        let mut relay = None;
        if let Some(id) = a.machine_id.as_deref() {
            let route = format!("/machines/{}/relay-key", segment(id)?);
            if let Ok(body) =
                RelayFleetClient::account_request(this.clone(), "GET", route, None, expected).await
            {
                let reply: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                if reply["held"] == true {
                    relay = reply["publicKey"].as_str().map(str::to_owned);
                }
            }
        }
        let grant = identity.grant(&contents, relay.as_deref(), &req, &new_id, user)?;
        if !current() {
            return Err("Relay disconnected.".into());
        }
        RelayFleetClient::account_request(
            this.clone(),
            "POST",
            format!("/machines/{target}/key-grants"),
            Some(serde_json::json!(grant)),
            expected,
        )
        .await?;
    }
    if !current() {
        return Err("Relay disconnected.".into());
    }
    let body = ArchiveForkRequest {
        target_machine_id: req.target_machine_id,
        new_session_id: new_id.clone(),
        cwd: (!req.cwd.trim().is_empty()).then(|| req.cwd.trim().to_owned()),
    };
    let response = RelayFleetClient::account_request(
        this.clone(),
        "POST",
        format!("{base}/fork"),
        Some(serde_json::json!(body)),
        expected,
    )
    .await?;
    let reply: ArchiveForkResponse =
        serde_json::from_str(&response).map_err(|_| "Invalid archive fork response.")?;
    if reply.archive_id != req.id || reply.new_session_id != new_id {
        return Err("The relay did not confirm this fork.".into());
    }
    Ok(new_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_crypto::{generate_signing_key_pair, generate_symmetric_key};
    use serde_json::json;

    #[test]
    fn grants_only_to_the_selected_pin_and_rejects_unverified_sources() {
        let dir = tempfile::tempdir().unwrap();
        let device = generate_signing_key_pair();
        let source = generate_signing_key_pair();
        let target = generate_signing_key_pair();
        let secret = generate_symmetric_key();
        std::fs::write(
            dir.path().join("known_machines.json"),
            json!({
                "https://relay.invalid":{"a":source.public_key,"b":target.public_key}
            })
            .to_string(),
        )
        .unwrap();
        let identity = Identity::new(
            dir.path(),
            &kaxd::paths::Account {
                relay_url: "https://relay.invalid".into(),
                secret_key: device.secret_key.clone(),
                public_key: device.public_key.clone(),
                ..Default::default()
            },
        );
        let sealed = box_seal(
            &secret,
            &convert_public_key(&device.public_key).unwrap(),
            &convert_secret_key(&source.secret_key).unwrap(),
        )
        .unwrap();
        let mut contents:Contents=serde_json::from_value(json!({
            "archive":{"sessionId":"chat","workspaceId":"w","machineId":"a","ownerUserId":"u","id":"id","vendor":"codex",
                "ownerRecoveryPublicKey":null,"orgRecoveryPublicKey":null,"status":"complete","createdAt":1,"updatedAt":1,
                "chunkCount":1,"totalBytes":12,"archiveMode":"raw"},
            "urlTtlSeconds":60,"chunks":[{"encoding":"sealed","getUrl":"https://example.invalid","index":0,"keyId":0,"nonce":"","size":12}],
            "unwraps":[{"kind":"grant","keyId":0,"boxed":sealed.ciphertext,"nonce":sealed.nonce,"senderPublicKey":source.public_key}]
        })).unwrap();
        assert!(!pure_raw(&contents));
        let mut req = Fork {
            id: "id".into(),
            session_id: "chat".into(),
            workspace_id: "w".into(),
            machine_id: Some("a".into()),
            target_machine_id: "b".into(),
            target_key: target.public_key.clone(),
            cwd: String::new(),
        };
        let grant = identity.grant(&contents, None, &req, "new", "u").unwrap();
        assert_eq!(grant.session_id.as_deref(), Some("new"));
        let key = Sealed {
            nonce: grant.nonce,
            ciphertext: grant.boxed_key,
        };
        let sender = convert_public_key(&grant.sender_public_key).unwrap();
        assert_eq!(
            box_open(
                &key,
                &sender,
                &convert_secret_key(&target.secret_key).unwrap()
            ),
            Some(secret)
        );
        assert!(
            box_open(
                &key,
                &sender,
                &convert_secret_key(&source.secret_key).unwrap()
            )
            .is_none()
        );
        contents.archive.machine_id = Some("unknown".into());
        assert!(identity.grant(&contents, None, &req, "new", "u").is_err());
        contents.archive.machine_id = Some("a".into());
        req.target_key = source.public_key;
        assert!(identity.grant(&contents, None, &req, "new", "u").is_err());
        contents.chunks[0].encoding = Some(Encoding::Raw);
        assert!(pure_raw(&contents));
    }
}
