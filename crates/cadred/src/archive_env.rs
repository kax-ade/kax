//! Per-account archive environment for `cadred` (#203 §E).
//!
//! Each session belongs to a relay binding (`binding_id`), and each binding carries an
//! `account_id` naming the owning human account under `<config_dir>/accounts/<accountId>.json`.
//! `CadredArchiveEnv` resolves `(machine_id, binding_id) -> (Binding, Account)` on disk so every
//! archive upload authenticates with **that account's** device keypair and stamps
//! `SessionArchive.ownerUserId` with **that account's** `user_id` — never a global `user.json`
//! scalar or whichever account signed in first.
//!
//! Signing out an account (`account.signed_out == true`, decision 5) immediately stops archive
//! uploads for that account while keeping its keys and machine binding intact.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use async_trait::async_trait;
use cadre_archive::client::TokenSource;
use cadre_archive::{
    ArchiveClient, ArchiveClientLike, ArchiveClientOptions, ArchiveError, HttpTransport,
    RelayGranteeSource, TrustedRecoveryKeys,
};
use cadre_daemon::archive::ArchiveEnvironment;
use cadre_forwarder::RelayRest;

use crate::bindings::BindingUplinks;
use crate::paths::{read_accounts, read_bindings, Account, Binding};

/// Per-account `TokenSource` backed by `RelayRest` challenge/verify against the owning account's
/// Ed25519 device keypair. Refuses to mint once the account is marked `signed_out` on disk.
struct AccountTokenSource {
    config_dir: PathBuf,
    account_id: String,
    rest: RelayRest,
}

#[async_trait]
impl TokenSource for AccountTokenSource {
    async fn token(&self) -> cadre_archive::Result<String> {
        let active = read_accounts(&self.config_dir)
            .into_iter()
            .find(|a| a.account_id == self.account_id && a.is_signed_in());
        if active.is_none() {
            return Err(ArchiveError::Transport(format!(
                "account {} is signed out or missing; archive upload refused",
                self.account_id
            )));
        }
        self.rest
            .authenticate()
            .await
            .map_err(|err| ArchiveError::Transport(err.to_string()))
    }
}

/// Fallback token source used only when `ArchiveEnvironment::client()` is called with no
/// resolved binding/account (should be unreachable because `owner_user_id_for` / `workspace_id_for`
/// gate archiver startup).
struct UnconfiguredTokenSource;

#[async_trait]
impl TokenSource for UnconfiguredTokenSource {
    async fn token(&self) -> cadre_archive::Result<String> {
        Err(ArchiveError::Transport(
            "no signed-in account resolved for archive upload".to_owned(),
        ))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ClientCacheKey {
    binding_id: String,
    relay_url: String,
    account_id: String,
    public_key: String,
}

/// Production [`ArchiveEnvironment`] for `cadred` (#203 §E).
pub struct CadredArchiveEnv {
    config_dir: PathBuf,
    http: Arc<dyn HttpTransport>,
    uplinks: Arc<OnceLock<Weak<BindingUplinks>>>,
    org_pins: Arc<crate::org_recovery_pins::OrgRecoveryPinStore>,
    clients: Mutex<HashMap<ClientCacheKey, Arc<dyn ArchiveClientLike>>>,
    fallback_client: Arc<dyn ArchiveClientLike>,
}

impl CadredArchiveEnv {
    #[must_use]
    pub fn new(
        config_dir: PathBuf,
        http: Arc<dyn HttpTransport>,
        uplinks: Arc<OnceLock<Weak<BindingUplinks>>>,
    ) -> Self {
        let org_pins = Arc::new(crate::org_recovery_pins::OrgRecoveryPinStore::open(
            config_dir.clone(),
        ));
        let fallback_client: Arc<dyn ArchiveClientLike> =
            Arc::new(ArchiveClient::new(ArchiveClientOptions {
                base_url: "http://127.0.0.1:0".to_owned(),
                token: String::new(),
                get_token: Arc::new(UnconfiguredTokenSource),
                transport: Arc::clone(&http),
            }));
        Self {
            config_dir,
            http,
            uplinks,
            org_pins,
            clients: Mutex::new(HashMap::new()),
            fallback_client,
        }
    }

    /// Resolve `(machine_id, binding_id)` to a live `(Binding, Account)` pair where the binding
    /// names a signed-in account. Returns `None` for unbound sessions, `--machine-only` bindings
    /// (empty `account_id`), missing accounts, or signed-out accounts (decision 5).
    fn resolve(&self, machine_id: &str, binding_id: Option<&str>) -> Option<(Binding, Account)> {
        let bindings = read_bindings(&self.config_dir);
        let binding = match binding_id.filter(|s| !s.is_empty()) {
            Some(id) => bindings.into_iter().find(|b| b.binding_id == id)?,
            None => {
                let mut matches = bindings.into_iter().filter(|b| b.machine_id == machine_id);
                let first = matches.next()?;
                if matches.next().is_some() {
                    // Ambiguous machine_id across multiple bindings without a binding_id.
                    return None;
                }
                first
            }
        };
        if binding.account_id.is_empty() {
            return None;
        }
        let account = read_accounts(&self.config_dir)
            .into_iter()
            .find(|a| a.account_id == binding.account_id && a.is_signed_in())?;
        Some((binding, account))
    }
}

#[async_trait]
impl ArchiveEnvironment for CadredArchiveEnv {
    fn client(&self) -> Arc<dyn ArchiveClientLike> {
        Arc::clone(&self.fallback_client)
    }

    fn client_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<Arc<dyn ArchiveClientLike>> {
        let (binding, account) = self.resolve(machine_id, binding_id)?;
        let key = ClientCacheKey {
            binding_id: binding.binding_id.clone(),
            relay_url: binding.relay_url.clone(),
            account_id: account.account_id.clone(),
            public_key: account.public_key.clone(),
        };
        let mut cache = self.clients.lock().expect("archive client cache poisoned");
        if let Some(existing) = cache.get(&key) {
            return Some(Arc::clone(existing));
        }
        let rest = RelayRest::new(
            binding.relay_url.clone(),
            account.user_id.clone(),
            account.public_key.clone(),
            account.secret_key.clone(),
            Arc::clone(&self.http),
        );
        let token_source: Arc<dyn TokenSource> = Arc::new(AccountTokenSource {
            config_dir: self.config_dir.clone(),
            account_id: account.account_id.clone(),
            rest,
        });
        let client: Arc<dyn ArchiveClientLike> =
            Arc::new(ArchiveClient::new(ArchiveClientOptions {
                base_url: binding.relay_url,
                token: String::new(),
                get_token: token_source,
                transport: Arc::clone(&self.http),
            }));
        cache.insert(key, Arc::clone(&client));
        Some(client)
    }

    async fn owner_user_id_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<String> {
        let (_, account) = self.resolve(machine_id, binding_id)?;
        Some(account.user_id)
    }

    async fn workspace_id_for(&self, machine_id: &str, binding_id: Option<&str>) -> Option<String> {
        let (binding, _) = self.resolve(machine_id, binding_id)?;
        (!binding.workspace_id.is_empty()).then_some(binding.workspace_id)
    }

    async fn trusted_recovery_keys_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> TrustedRecoveryKeys {
        let Some((binding, account)) = self.resolve(machine_id, binding_id) else {
            return TrustedRecoveryKeys::default();
        };
        let owner = (!binding.owner_recovery_public_key.is_empty())
            .then_some(binding.owner_recovery_public_key)
            .or_else(|| account.recovery_public_key.filter(|s| !s.is_empty()));
        let org = (!binding.workspace_id.is_empty())
            .then(|| self.org_pins.pinned_for(&binding.workspace_id))
            .flatten();
        TrustedRecoveryKeys { owner, org }
    }

    fn org_key_tofu_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<cadre_archive::OrgKeyTofuFn> {
        let (binding, _) = self.resolve(machine_id, binding_id)?;
        let expected_ws = binding.workspace_id;
        if expected_ws.is_empty() {
            return None;
        }
        let pins = Arc::clone(&self.org_pins);
        Some(Arc::new(move |workspace_id: &str, advertised: &str| {
            if workspace_id != expected_ws {
                return false;
            }
            matches!(
                pins.verify_or_pin(workspace_id, advertised),
                crate::org_recovery_pins::OrgPinVerdict::PinnedFirstUse
                    | crate::org_recovery_pins::OrgPinVerdict::Matched
            )
        }))
    }

    fn relay_grantee_for(
        &self,
        machine_id: &str,
        binding_id: Option<&str>,
    ) -> Option<RelayGranteeSource> {
        let (binding, _) = self.resolve(machine_id, binding_id)?;
        let uplinks = Arc::clone(&self.uplinks);
        let target_binding_id = binding.binding_id;
        Some(Arc::new(move || {
            uplinks
                .get()
                .and_then(Weak::upgrade)
                .and_then(|u| u.relay_archive_grantee(&target_binding_id))
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_archive::{HttpRequest, HttpResponse};
    use cadre_crypto::sign::generate_signing_key_pair;
    use cadre_protocol::generated::ArchiveCreateRequest;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-archive-env-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[derive(Default)]
    struct RecordedArchive {
        bearer: String,
        owner_user_id: String,
        workspace_id: String,
    }

    struct MockRelayHttp {
        pub_to_user: HashMap<String, String>,
        pending_pk: Mutex<Option<String>>,
        recorded: Mutex<Vec<RecordedArchive>>,
    }

    #[async_trait]
    impl HttpTransport for MockRelayHttp {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            if request.url.ends_with("/auth/challenge") {
                let body: serde_json::Value =
                    serde_json::from_slice(request.body.as_deref().unwrap_or(&[])).unwrap();
                *self.pending_pk.lock().unwrap() = body["publicKey"].as_str().map(str::to_owned);
                return Ok(HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&serde_json::json!({
                        "challengeId": "ch-1",
                        "nonce": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "expiresAt": "2099-01-01T00:00:00Z"
                    }))
                    .unwrap(),
                });
            }
            if request.url.ends_with("/auth/verify") {
                let body: serde_json::Value =
                    serde_json::from_slice(request.body.as_deref().unwrap_or(&[])).unwrap();
                let pk = body["publicKey"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| self.pending_pk.lock().unwrap().clone())
                    .expect("publicKey from challenge or verify");
                let sig = body["signature"].as_str().unwrap().to_owned();
                // Cryptographically verify that the signature matches the presented public key.
                assert!(
                    cadre_crypto::sign::verify_detached(
                        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        &sig,
                        &pk
                    ),
                    "invalid ed25519 signature for {pk}"
                );
                let user = self
                    .pub_to_user
                    .get(&pk)
                    .expect("unknown public key")
                    .clone();
                return Ok(HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&serde_json::json!({
                        "token": format!("jwt-for-{user}"),
                        "userId": user
                    }))
                    .unwrap(),
                });
            }
            if request.url.ends_with("/archives") && request.method == "POST" {
                let auth = request
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default();
                if auth == "Bearer " || auth.is_empty() {
                    return Ok(HttpResponse {
                        status: 401,
                        body: b"{\"error\":\"unauthorized\"}".to_vec(),
                    });
                }
                let req: ArchiveCreateRequest =
                    serde_json::from_slice(request.body.as_deref().unwrap_or(&[])).unwrap();
                self.recorded.lock().unwrap().push(RecordedArchive {
                    bearer: auth,
                    owner_user_id: req.owner_user_id.clone(),
                    workspace_id: req.workspace_id.clone(),
                });
                return Ok(HttpResponse {
                    status: 201,
                    body: serde_json::to_vec(&serde_json::json!({
                        "id": "arch-1",
                        "sessionId": req.session_id,
                        "workspaceId": req.workspace_id,
                        "ownerUserId": req.owner_user_id,
                        "machineId": req.machine_id,
                        "vendor": req.vendor,
                        "status": "active",
                        "chunkCount": 0,
                        "totalBytes": 0,
                        "orgRecoveryPublicKey": null,
                        "ownerRecoveryPublicKey": "rec-bob",
                        "createdAt": 1,
                        "updatedAt": 1
                    }))
                    .unwrap(),
                });
            }
            Ok(HttpResponse {
                status: 404,
                body: b"{}".to_vec(),
            })
        }
    }

    fn write_account(
        config_dir: &std::path::Path,
        relay_url: &str,
        user_id: &str,
        pk: &str,
        sk: &str,
        recovery_pk: &str,
    ) -> String {
        let acc_id = crate::paths::account_id_for(relay_url, user_id);
        let dir = config_dir.join("accounts");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{acc_id}.json")),
            serde_json::json!({
                "accountId": acc_id,
                "relayUrl": relay_url,
                "userId": user_id,
                "displayName": user_id,
                "publicKey": pk,
                "secretKey": sk,
                "recoveryPublicKey": recovery_pk,
            })
            .to_string(),
        )
        .unwrap();
        acc_id
    }

    fn write_binding(
        config_dir: &std::path::Path,
        binding_id: &str,
        relay_url: &str,
        machine_id: &str,
        workspace_id: &str,
        account_id: &str,
        owner_recovery_pk: &str,
    ) {
        let dir = config_dir.join("bindings");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{binding_id}.json")),
            serde_json::json!({
                "bindingId": binding_id,
                "relayUrl": relay_url,
                "machineId": machine_id,
                "workspaceId": workspace_id,
                "accountId": account_id,
                "ownerRecoveryPublicKey": owner_recovery_pk,
                "publicKey": "mach-pk",
                "secretKey": "mach-sk",
            })
            .to_string(),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn archive_upload_authenticates_as_sessions_owning_account_not_first_account() {
        let dir = temp_dir("two-accounts");
        let relay = "https://relay.example";
        let kp_alice = generate_signing_key_pair();
        let kp_bob = generate_signing_key_pair();

        // Alice signed in FIRST, Bob signed in SECOND on the same relay.
        let acc_alice = write_account(
            &dir,
            relay,
            "u-alice",
            &kp_alice.public_key,
            &kp_alice.secret_key,
            "rec-alice",
        );
        let acc_bob = write_account(
            &dir,
            relay,
            "u-bob",
            &kp_bob.public_key,
            &kp_bob.secret_key,
            "rec-bob",
        );
        write_binding(
            &dir,
            "b-alice",
            relay,
            "m-alice",
            "ws-alice",
            &acc_alice,
            "rec-alice",
        );
        write_binding(&dir, "b-bob", relay, "m-bob", "ws-bob", &acc_bob, "rec-bob");

        let mut map = HashMap::new();
        map.insert(kp_alice.public_key.clone(), "u-alice".to_owned());
        map.insert(kp_bob.public_key.clone(), "u-bob".to_owned());
        let http = Arc::new(MockRelayHttp {
            pub_to_user: map,
            pending_pk: Mutex::new(None),
            recorded: Mutex::new(Vec::new()),
        });

        let env = CadredArchiveEnv::new(
            dir.clone(),
            Arc::clone(&http) as Arc<dyn HttpTransport>,
            Arc::new(OnceLock::new()),
        );

        // Session belongs to Bob's binding -> ownerUserId, workspaceId, recovery key, and auth
        // token MUST all be Bob's, not Alice's.
        let owner = env
            .owner_user_id_for("m-bob", Some("b-bob"))
            .await
            .expect("owner for Bob");
        let ws = env
            .workspace_id_for("m-bob", Some("b-bob"))
            .await
            .expect("workspace for Bob");
        let rec = env.trusted_recovery_keys_for("m-bob", Some("b-bob")).await;
        assert_eq!(owner, "u-bob");
        assert_eq!(ws, "ws-bob");
        assert_eq!(rec.owner.as_deref(), Some("rec-bob"));

        let client = env
            .client_for("m-bob", Some("b-bob"))
            .expect("client for Bob");
        let info = client
            .create_archive(ArchiveCreateRequest {
                session_id: "sess-bob-1".to_owned(),
                workspace_id: ws,
                owner_user_id: owner,
                machine_id: Some("m-bob".to_owned()),
                vendor: cadre_protocol::generated::ArchiveVendorSchema::Claude,
                parent_session_id: None,
            })
            .await
            .expect("create_archive");
        assert_eq!(info.owner_user_id, "u-bob");

        {
            let recorded = http.recorded.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            assert_eq!(recorded[0].bearer, "Bearer jwt-for-u-bob");
            assert_eq!(recorded[0].owner_user_id, "u-bob");
            assert_eq!(recorded[0].workspace_id, "ws-bob");
        }

        // Signing out Bob immediately stops Bob's archive resolution while Alice stays active.
        crate::paths::sign_out_account(&dir, relay, "u-bob").unwrap();
        assert_eq!(env.owner_user_id_for("m-bob", Some("b-bob")).await, None);
        assert_eq!(env.workspace_id_for("m-bob", Some("b-bob")).await, None);
        assert!(env.client_for("m-bob", Some("b-bob")).is_none());
        assert_eq!(
            env.owner_user_id_for("m-alice", Some("b-alice"))
                .await
                .as_deref(),
            Some("u-alice")
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
