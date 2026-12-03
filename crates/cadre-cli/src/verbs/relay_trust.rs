use std::collections::HashMap;
use std::path::Path;

use cadre_forwarder::RelayTransportClientOptions;

const FILE_NAME: &str = "trusted_relays.json";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RelayGrantPin {
    workspace_id: String,
    public_key: String,
}

impl RelayGrantPin {
    pub(super) fn load(relay_url: &str) -> Option<Self> {
        let path = cadred::paths::default_config_dir().join(FILE_NAME);
        match Self::read(&path, relay_url) {
            Ok(pin) => pin,
            Err(error) => {
                eprintln!(
                    "warning: relay grant trust is disabled: {}: {error}",
                    path.display()
                );
                None
            }
        }
    }

    fn read(path: &Path, relay_url: &str) -> Result<Option<Self>, String> {
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        let mut pins: HashMap<String, Self> = serde_json::from_reader(file)
            .map_err(|_| "invalid relay trust configuration".to_owned())?;
        let relay_url = relay_url.strip_suffix('/').unwrap_or(relay_url);
        let Some(pin) = pins.remove(relay_url) else {
            return Ok(None);
        };
        if pin.workspace_id.is_empty() || pin.workspace_id.trim() != pin.workspace_id {
            return Err("invalid workspace ID".into());
        }
        cadre_crypto::convert_public_key(&pin.public_key)
            .ok_or_else(|| "invalid relay Ed25519 public key".to_owned())?;
        Ok(Some(pin))
    }

    pub(super) fn apply(
        pin: Option<&Self>,
        mut options: RelayTransportClientOptions,
    ) -> RelayTransportClientOptions {
        if let Some(pin) = pin {
            options.trusted_relay_workspace_id = Some(pin.workspace_id.clone());
            options.trusted_relay_public_key = Some(pin.public_key.clone());
        }
        options
    }

    pub(super) fn configure(options: RelayTransportClientOptions) -> RelayTransportClientOptions {
        let pin = Self::load(&options.relay_url);
        Self::apply(pin.as_ref(), options)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_the_named_relay_url() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let key = cadre_crypto::generate_signing_key_pair().public_key;
        let entry = serde_json::json!({
            "https://relay.example": { "workspaceId": "ws-1", "publicKey": key }
        });
        std::fs::write(&path, entry.to_string()).unwrap();

        let pin = RelayGrantPin::read(&path, "https://relay.example/")
            .unwrap()
            .unwrap();
        assert_eq!(pin.workspace_id, "ws-1");
        assert_eq!(pin.public_key, key);
        let options = RelayGrantPin::apply(
            Some(&pin),
            RelayTransportClientOptions::new(
                "https://relay.example/",
                "machine-id",
                cadre_forwarder::RelayIdentity {
                    user_id: "user-id".into(),
                    public_key: String::new(),
                    secret_key: String::new(),
                },
                std::sync::Arc::new(cadred::http::DaemonHttpTransport::default()),
            ),
        );
        assert_eq!(options.trusted_relay_workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(
            options.trusted_relay_public_key.as_deref(),
            Some(key.as_str())
        );
        for other in [
            "http://relay.example",
            "https://relay.example:8000",
            "https://other.example",
        ] {
            assert!(RelayGrantPin::read(&path, other).unwrap().is_none());
        }
    }

    #[test]
    fn missing_or_invalid_configuration_does_not_enable_relay_trust() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        assert!(RelayGrantPin::read(&path, "https://relay.example")
            .unwrap()
            .is_none());
        let key = cadre_crypto::generate_signing_key_pair().public_key;
        for pin in [
            serde_json::json!({ "workspaceId": "ws-1", "publicKey": "invalid" }),
            serde_json::json!({ "workspaceId": "", "publicKey": key }),
            serde_json::json!({ "workspaceId": " ws-1 ", "publicKey": key }),
            serde_json::json!({ "workspaceId": "ws-1", "publicKey": key, "unknown": true }),
        ] {
            let entry = serde_json::json!({ "https://relay.example": pin });
            std::fs::write(&path, entry.to_string()).unwrap();
            assert!(RelayGrantPin::read(&path, "https://relay.example").is_err());
        }
    }
}
