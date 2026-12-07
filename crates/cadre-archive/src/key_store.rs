//! The manager-owned registry of per-session symmetric keys (K_s) and their key epochs.
//!
//! Port of `archive/key-store.ts`. Two maps rather than one map of pairs, because they are
//! populated at different times and the *gap between them is load-bearing*: the key exists as
//! soon as a session starts, the epoch only once the relay has told the archiver which epoch it
//! holds. [`SessionKeyStore::has_key_id`] is how the forwarder knows to hold a grant back until
//! then — publishing at the default 0 would stamp a grant claiming the new key belongs to epoch
//! 0, which the *old* key sealed, and leave the claimed epoch with no grant at all.
//!
//! # No persistence, deliberately
//!
//! K_s is never written to disk. That is the reason [`crate::archiver::SessionArchiver`] claims
//! a fresh epoch on every resume: a restarted daemon cannot recover the key its predecessor
//! sealed with, so reusing that epoch would overwrite the only wrap that opens those chunks.
//! Adding persistence here would look like an optimisation and would quietly remove the reason
//! for that rotation — if it is ever added, the resume path has to be revisited in the same
//! change.
//!
//! # Interior mutability
//!
//! The TypeScript hands the same object to the manager, the forwarder and every archiver by
//! reference and mutates it from all three. The Rust equivalent is `Arc<SessionKeyStore>` with
//! the maps behind a `Mutex`, so every method takes `&self`. `std::sync::Mutex` rather than
//! `tokio`'s: no critical section here contains an await, and a lock that cannot be held across
//! one is a lock that cannot deadlock the archiver.

use std::collections::HashMap;
use std::sync::Mutex;

use cadre_crypto::generate_symmetric_key;

use crate::error::{ArchiveError, Result};

/// Per-session symmetric keys and the archive key epoch each belongs to.
#[derive(Debug, Default)]
pub struct SessionKeyStore {
    keys: Mutex<HashMap<String, String>>,
    /// Archive key epoch each live key belongs to; absent means epoch 0.
    epochs: Mutex<HashMap<String, i64>>,
}

impl SessionKeyStore {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The epoch the current key belongs to, defaulting to 0.
    ///
    /// Grants are stamped with it so a grantee accumulates one grant per epoch instead of
    /// having the previous one overwritten — the grant table is keyed by
    /// `(archive, keyId, grantee)` exactly like the recovery wraps are.
    #[must_use]
    pub fn key_id_of(&self, session_id: &str) -> i64 {
        self.epochs
            .lock()
            .expect("SessionKeyStore epochs mutex poisoned")
            .get(session_id)
            .copied()
            .unwrap_or(0)
    }

    /// Whether the epoch for this session is known yet.
    #[must_use]
    pub fn has_key_id(&self, session_id: &str) -> bool {
        self.epochs
            .lock()
            .expect("SessionKeyStore epochs mutex poisoned")
            .contains_key(session_id)
    }

    /// Record the epoch the session's current key belongs to.
    pub fn set_key_id(&self, session_id: &str, key_id: i64) {
        self.epochs
            .lock()
            .expect("SessionKeyStore epochs mutex poisoned")
            .insert(session_id.to_owned(), key_id);
    }

    /// The session's key, if it has one.
    #[must_use]
    pub fn get(&self, session_id: &str) -> Option<String> {
        self.keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned")
            .get(session_id)
            .cloned()
    }

    /// The session's key, minting one on first call.
    pub fn ensure(&self, session_id: &str) -> String {
        let mut keys = self
            .keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned");
        keys.entry(session_id.to_owned())
            .or_insert_with(generate_symmetric_key)
            .clone()
    }

    /// Adopt a key minted elsewhere.
    ///
    /// Idempotent for an equal value and an error for a different one. That asymmetry is the
    /// point: silently replacing a key here would orphan every chunk already sealed with the
    /// old one, so the only sanctioned replacement is [`Self::rotate`], which is called from
    /// the path that publishes a wrap for the new key first.
    ///
    /// # Errors
    /// If the session already has a *different* key.
    pub fn set(&self, session_id: &str, key: &str) -> Result<()> {
        let mut keys = self
            .keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned");
        if let Some(existing) = keys.get(session_id) {
            if existing != key {
                return Err(ArchiveError::message(format!(
                    "session key for {session_id} already set to a different value"
                )));
            }
        }
        keys.insert(session_id.to_owned(), key.to_owned());
        Ok(())
    }

    /// Replace the key, optionally moving the session to a new epoch.
    ///
    /// `key_id` is `None` only on the paths that rotate the key without the relay having
    /// assigned an epoch; leaving the recorded epoch alone is right there, because an epoch
    /// that no longer matches its key is worse than one that is merely stale.
    pub fn rotate(&self, session_id: &str, key: &str, key_id: Option<i64>) {
        self.keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned")
            .insert(session_id.to_owned(), key.to_owned());
        if let Some(key_id) = key_id {
            self.set_key_id(session_id, key_id);
        }
    }

    /// Mint a fresh symmetric key for `session_id`, install it without moving the epoch, and
    /// return the new key. Used on revocation for sessions that have no active archiver (#870).
    #[must_use]
    pub fn rotate_fresh(&self, session_id: &str) -> String {
        let fresh = generate_symmetric_key();
        self.rotate(session_id, &fresh, None);
        fresh
    }

    /// Forget a session entirely.
    pub fn drop_session(&self, session_id: &str) {
        self.keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned")
            .remove(session_id);
        self.epochs
            .lock()
            .expect("SessionKeyStore epochs mutex poisoned")
            .remove(session_id);
    }

    /// A snapshot of `(sessionId, key)` pairs.
    ///
    /// Unordered, as `Map.entries()` is not — the TypeScript's insertion order is an
    /// implementation detail its only caller (grant republication) does not rely on.
    #[must_use]
    pub fn entries(&self) -> Vec<(String, String)> {
        self.keys
            .lock()
            .expect("SessionKeyStore keys mutex poisoned")
            .iter()
            .map(|(id, key)| (id.clone(), key.clone()))
            .collect()
    }
}
