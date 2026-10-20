//! The farm's bridge to other machines, as **this daemon's signed-in account**.
//!
//! The machinery is [`cadre_forwarder::peer`]: it is where the relay client lives, and its own live
//! test drives a real `RelayTransportClient` against the real Go relay. What is left here is the one
//! fact that crate cannot know — which account this daemon acts as — and the trait the router is
//! tested through.
//!
//! # The account is read per call, and the bridge per account
//!
//! `--state-dir` moves the daemon's runtime state but not `accounts/`, so the identity is read
//! through `config_dir` (see `paths::default_config_dir` and `daemon::start_daemon`). It is read
//! **again on every call** rather than captured at boot: a person can sign in or out while the
//! daemon runs, and the next call should speak as whoever is signed in then rather than until the
//! next restart. Each bridge is keyed by relay and user, so a sign-in to a different account cannot
//! reuse a client sealed to the old one.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use cadre_archive::HttpTransport;
use cadre_forwarder::peer::{PeerBridge, PeerIdentity};
use cadre_forwarder::FileMachineKeyPins;
use serde_json::Value;

use crate::paths::Account;

// Re-exported so the router names one module for its whole peer vocabulary, and so a caller of this
// daemon's bridge does not have to know the machinery lives in another crate.
pub use cadre_forwarder::peer::{PeerError, PeerRequest, DEFAULT_TIMEOUT};

/// A boxed future, matching `ServicePlugin`'s spelling.
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// What a router needs from the machine bridge. A trait so a router can be tested without a relay.
pub trait PeerCalls: Send + Sync {
    fn call<'a>(&'a self, request: PeerRequest) -> BoxFuture<'a, Result<Value, PeerError>>;

    /// The machines this account can see on its relay, as the roster a farm lists.
    fn machines<'a>(
        &'a self,
    ) -> BoxFuture<'a, Result<Vec<cadre_protocol::generated::MachineInfo>, PeerError>>;
}

/// Calls to other machines, as this daemon's own signed-in account.
pub struct PeerCaller {
    config_dir: std::path::PathBuf,
    http: Arc<dyn HttpTransport>,
    /// One bridge per (relay, user). Reusing one across a sign-in would speak as somebody else.
    bridges: Mutex<HashMap<String, Arc<PeerBridge>>>,
}

impl PeerCaller {
    #[must_use]
    pub fn new(config_dir: std::path::PathBuf, http: Arc<dyn HttpTransport>) -> Self {
        Self {
            config_dir,
            http,
            bridges: Mutex::new(HashMap::new()),
        }
    }

    /// The bridge for whoever is signed in now.
    fn bridge(&self) -> Result<Arc<PeerBridge>, PeerError> {
        let account = crate::paths::resolve_account(&self.config_dir, None).map_err(|refusal| {
            PeerError::Unreachable(format!(
                "Unreal Farm calls other machines as the account this machine is signed in as, and \
                 {refusal}"
            ))
        })?;
        Ok(self.bridge_for(&account))
    }

    fn bridge_for(&self, account: &Account) -> Arc<PeerBridge> {
        let key = format!("{}\u{1f}{}", account.relay_url, account.user_id);
        if let Some(bridge) = self
            .bridges
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
        {
            return Arc::clone(bridge);
        }
        let bridge = Arc::new(PeerBridge::new(
            PeerIdentity {
                relay_url: account.relay_url.clone(),
                user_id: account.user_id.clone(),
                public_key: account.public_key.clone(),
                secret_key: account.secret_key.clone(),
            },
            Arc::clone(&self.http),
            // The same `known_machines.json` the CLI and the desktop keep (#876): a machine's key is
            // trusted once per config directory, not once per process.
            Some(Arc::new(FileMachineKeyPins::new(
                self.config_dir.join("known_machines.json"),
                account.relay_url.clone(),
            ))),
        ));
        self.bridges
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key, Arc::clone(&bridge));
        bridge
    }
}

impl PeerCalls for PeerCaller {
    fn call<'a>(&'a self, request: PeerRequest) -> BoxFuture<'a, Result<Value, PeerError>> {
        Box::pin(async move { self.bridge()?.call(request).await })
    }

    fn machines<'a>(
        &'a self,
    ) -> BoxFuture<'a, Result<Vec<cadre_protocol::generated::MachineInfo>, PeerError>> {
        Box::pin(async move { self.bridge()?.machines().await })
    }
}
