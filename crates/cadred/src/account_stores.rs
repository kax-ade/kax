//! Physical per-account storage roots (`accounts/<accountId>/{cadre.db,transcripts,state.json}`)
//! and unattributed local bucket (`accounts/_local/...`) (#203 §B).
//!
//! Rather than instantiating N copies of `SessionManager` (which is wired into ~14 machine-wide
//! subsystems in `daemon.rs`), these routing facades sit behind the existing store traits
//! (`ProjectStore`, `ConversationStore`, `LiveSessionStore`, `SessionMetaStore`,
//! `MirrorTitleStore`, `MirrorEntryStore`, `TurnAttributionStore`) and `Deps::vault_resolver`.
//! Every account's conversations, transcripts, and projects physically live under its own root on
//! disk, routed by the folder's owning account in [`crate::attribution::ProjectOwners`].

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use cadre_daemon_support::conversation::store::NewConversation;
use cadre_daemon_support::conversation::{
    ArtifactRecord, BindingRecord, BoundConversation, ConversationError, ConversationRecord,
    ConversationStore, LiveSessionRecord, LiveSessionStore, SqliteConversationStore,
    TranscriptVault,
};
use cadre_daemon_support::mirror_entry::{
    MirrorEntryRecord, MirrorEntryStore, MirrorEntryStoreError,
};
use cadre_daemon_support::mirror_title::{
    MirrorTitleRecord, MirrorTitleStore, MirrorTitleStoreError,
};
use cadre_daemon_support::projects::{JsonProjectStore, ProjectStore, StoreError};
use cadre_daemon_support::session_meta::{
    SessionMetaRecord, SessionMetaStore, SessionMetaStoreError,
};
use cadre_daemon_support::turn_attribution::{
    TurnAttributionRecord, TurnAttributionStore, TurnAttributionStoreError,
};
use cadre_protocol::generated::{BindingSpec, ProjectInfo, Vendor};

use crate::attribution::{BindingAccounts, ProjectOwners};

/// Unattributed local bucket name (decision 8: folders/sessions with no owning account).
pub const LOCAL_BUCKET: &str = "_local";

/// `<state_dir>/accounts/<bucket>` for a validated bucket name.
#[must_use]
pub fn account_data_dir_by_bucket(state_dir: &Path, bucket: &str) -> PathBuf {
    let clean = if bucket.is_empty()
        || bucket == "."
        || bucket == ".."
        || bucket.contains('/')
        || bucket.contains('\\')
    {
        LOCAL_BUCKET
    } else {
        bucket
    };
    state_dir.join("accounts").join(clean)
}

/// `<state_dir>/accounts/<accountId>` or `<state_dir>/accounts/_local`.
#[must_use]
pub fn account_data_dir(state_dir: &Path, account_id: Option<&str>) -> PathBuf {
    account_data_dir_by_bucket(state_dir, account_id.unwrap_or(LOCAL_BUCKET))
}

#[must_use]
pub fn account_db_path(state_dir: &Path, account_id: Option<&str>) -> PathBuf {
    account_data_dir(state_dir, account_id).join("cadre.db")
}

#[must_use]
pub fn account_transcripts_dir(state_dir: &Path, account_id: Option<&str>) -> PathBuf {
    account_data_dir(state_dir, account_id).join("transcripts")
}

#[must_use]
pub fn account_state_path(state_dir: &Path, account_id: Option<&str>) -> PathBuf {
    account_data_dir(state_dir, account_id).join("state.json")
}

fn bucket_for_cwd(owners: &ProjectOwners, bindings: &BindingAccounts, cwd: Option<&str>) -> String {
    let Some(cwd) = cwd.filter(|s| !s.is_empty()) else {
        return LOCAL_BUCKET.to_owned();
    };
    let enrolled = (bindings)();
    owners
        .account_of(cwd, &enrolled)
        .filter(|acc| !acc.is_empty())
        .unwrap_or_else(|| LOCAL_BUCKET.to_owned())
}

fn discover_buckets_with_file(state_dir: &Path, filename: &str) -> Vec<String> {
    let accounts_root = state_dir.join("accounts");
    let Ok(entries) = std::fs::read_dir(&accounts_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.path().join(filename).exists() {
                out.push(name);
            }
        }
    }
    out.sort();
    out
}

// =========================================================================
// RoutingProjectStore -> accounts/<bucket>/state.json
// =========================================================================

/// Persists each account's projects under `accounts/<accountId>/state.json` and unattributed
/// local projects under `accounts/_local/state.json` (#203 §B).
pub struct RoutingProjectStore {
    state_dir: PathBuf,
    owners: Arc<ProjectOwners>,
    bindings: BindingAccounts,
    /// Buckets that previously held at least one project, so removing a bucket's last project
    /// writes an empty list back to its `state.json` instead of leaving stale projects on disk.
    known_buckets: Mutex<BTreeSet<String>>,
}

impl RoutingProjectStore {
    #[must_use]
    pub fn new(state_dir: PathBuf, owners: Arc<ProjectOwners>, bindings: BindingAccounts) -> Self {
        Self {
            state_dir,
            owners,
            bindings,
            known_buckets: Mutex::new(BTreeSet::new()),
        }
    }
}

#[async_trait::async_trait]
impl ProjectStore for RoutingProjectStore {
    async fn load(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        let buckets = discover_buckets_with_file(&self.state_dir, "state.json");
        let mut all = Vec::new();
        let mut seen_ids = BTreeSet::new();
        for bucket in &buckets {
            let store = JsonProjectStore::new(
                account_data_dir_by_bucket(&self.state_dir, bucket).join("state.json"),
            );
            for project in store.load().await? {
                if seen_ids.insert(project.project_id.clone()) {
                    all.push(project);
                }
            }
        }
        {
            let mut known = self.known_buckets.lock().expect("known_buckets poisoned");
            for bucket in buckets {
                known.insert(bucket);
            }
        }
        Ok(all)
    }

    async fn save(&self, projects: &[ProjectInfo]) -> Result<(), StoreError> {
        let mut grouped: BTreeMap<String, Vec<ProjectInfo>> = BTreeMap::new();
        for project in projects {
            let bucket = bucket_for_cwd(&self.owners, &self.bindings, Some(&project.path));
            grouped.entry(bucket).or_default().push(project.clone());
        }

        let buckets_to_write: BTreeSet<String> = {
            let mut known = self.known_buckets.lock().expect("known_buckets poisoned");
            for bucket in grouped.keys() {
                known.insert(bucket.clone());
            }
            for bucket in discover_buckets_with_file(&self.state_dir, "state.json") {
                known.insert(bucket);
            }
            known.clone()
        };

        for bucket in buckets_to_write {
            let slice = grouped.get(&bucket).map(Vec::as_slice).unwrap_or(&[]);
            let path = account_data_dir_by_bucket(&self.state_dir, &bucket).join("state.json");
            if slice.is_empty() && !path.exists() {
                continue;
            }
            JsonProjectStore::new(path).save(slice).await?;
        }
        Ok(())
    }
}

// =========================================================================
// RoutingTranscriptVault -> accounts/<bucket>/transcripts/
// =========================================================================

/// Caches one [`TranscriptVault`] per account bucket under `accounts/<bucket>/transcripts/`.
pub struct RoutingTranscriptVault {
    state_dir: PathBuf,
    owners: Arc<ProjectOwners>,
    bindings: BindingAccounts,
    vaults: Mutex<HashMap<String, Arc<TranscriptVault>>>,
}

impl RoutingTranscriptVault {
    #[must_use]
    pub fn new(state_dir: PathBuf, owners: Arc<ProjectOwners>, bindings: BindingAccounts) -> Self {
        Self {
            state_dir,
            owners,
            bindings,
            vaults: Mutex::new(HashMap::new()),
        }
    }

    #[must_use]
    pub fn vault_for_cwd(&self, cwd: &str) -> Arc<TranscriptVault> {
        let bucket = bucket_for_cwd(&self.owners, &self.bindings, Some(cwd));
        self.vault_for_bucket(&bucket)
    }

    #[must_use]
    pub fn vault_for_bucket(&self, bucket: &str) -> Arc<TranscriptVault> {
        let mut guard = self.vaults.lock().expect("vaults poisoned");
        Arc::clone(guard.entry(bucket.to_owned()).or_insert_with(|| {
            Arc::new(TranscriptVault::new(
                account_data_dir_by_bucket(&self.state_dir, bucket).join("transcripts"),
            ))
        }))
    }

    /// Build the closure `Deps::vault_resolver` expects.
    #[must_use]
    pub fn resolver(self: &Arc<Self>) -> Arc<dyn Fn(&str) -> Arc<TranscriptVault> + Send + Sync> {
        let this = Arc::clone(self);
        Arc::new(move |cwd: &str| this.vault_for_cwd(cwd))
    }
}

// =========================================================================
// RoutingConversationStore -> accounts/<bucket>/cadre.db
// =========================================================================

/// Routes all five SQLite facets (`ConversationStore` + `LiveSessionStore`, `SessionMetaStore`,
/// `MirrorTitleStore`, `MirrorEntryStore`, `TurnAttributionStore`) into per-account SQLite files
/// under `accounts/<accountId>/cadre.db` (and `accounts/_local/cadre.db` for unattributed local
/// sessions) (#203 §B).
pub struct RoutingConversationStore {
    state_dir: PathBuf,
    owners: Arc<ProjectOwners>,
    bindings: BindingAccounts,
    stores: Mutex<HashMap<String, Arc<SqliteConversationStore>>>,
    conversation_buckets: RwLock<HashMap<String, String>>,
    native_buckets: RwLock<HashMap<String, String>>,
}

impl RoutingConversationStore {
    #[must_use]
    pub fn new(state_dir: PathBuf, owners: Arc<ProjectOwners>, bindings: BindingAccounts) -> Self {
        Self {
            state_dir,
            owners,
            bindings,
            stores: Mutex::new(HashMap::new()),
            conversation_buckets: RwLock::new(HashMap::new()),
            native_buckets: RwLock::new(HashMap::new()),
        }
    }

    /// The default bucket's `SqliteConversationStore` (for one-shot legacy migrations such as
    /// `fold_legacy_done_file`). Uses the single enrolled account when unambiguous, otherwise
    /// `accounts/_local/cadre.db`.
    #[must_use]
    pub fn default_bucket_store(&self) -> Arc<SqliteConversationStore> {
        let enrolled = (self.bindings)();
        let mut unique: BTreeSet<&str> = BTreeSet::new();
        for (_, acc) in &enrolled {
            if !acc.is_empty() {
                unique.insert(acc.as_str());
            }
        }
        let bucket = if unique.len() == 1 {
            (*unique.iter().next().unwrap()).to_owned()
        } else {
            LOCAL_BUCKET.to_owned()
        };
        self.store_for_bucket(&bucket)
    }

    fn store_for_bucket(&self, bucket: &str) -> Arc<SqliteConversationStore> {
        let mut guard = self.stores.lock().expect("conversation stores poisoned");
        Arc::clone(guard.entry(bucket.to_owned()).or_insert_with(|| {
            Arc::new(SqliteConversationStore::new(
                account_data_dir_by_bucket(&self.state_dir, bucket).join("cadre.db"),
            ))
        }))
    }

    fn all_existing_stores(&self) -> Vec<(String, Arc<SqliteConversationStore>)> {
        let mut names: BTreeSet<String> = discover_buckets_with_file(&self.state_dir, "cadre.db")
            .into_iter()
            .collect();
        {
            let guard = self.stores.lock().expect("conversation stores poisoned");
            for key in guard.keys() {
                names.insert(key.clone());
            }
        }
        names
            .into_iter()
            .map(|name| {
                let store = self.store_for_bucket(&name);
                (name, store)
            })
            .collect()
    }

    fn remember_conversation(&self, id: &str, bucket: &str) {
        self.conversation_buckets
            .write()
            .expect("conversation_buckets poisoned")
            .insert(id.to_owned(), bucket.to_owned());
    }

    fn remember_native(&self, native_id: &str, bucket: &str) {
        self.native_buckets
            .write()
            .expect("native_buckets poisoned")
            .insert(native_id.to_owned(), bucket.to_owned());
    }

    fn cached_conversation_bucket(&self, id: &str) -> Option<String> {
        self.conversation_buckets
            .read()
            .expect("conversation_buckets poisoned")
            .get(id)
            .cloned()
    }

    fn cached_native_bucket(&self, native_id: &str) -> Option<String> {
        self.native_buckets
            .read()
            .expect("native_buckets poisoned")
            .get(native_id)
            .cloned()
    }

    async fn resolve_conversation_bucket(
        &self,
        id: &str,
    ) -> Result<Option<String>, ConversationError> {
        if let Some(bucket) = self.cached_conversation_bucket(id) {
            return Ok(Some(bucket));
        }
        for (bucket, store) in self.all_existing_stores() {
            if store.get_conversation(id).await?.is_some() {
                self.remember_conversation(id, &bucket);
                return Ok(Some(bucket));
            }
        }
        Ok(None)
    }
}

#[async_trait::async_trait]
impl ConversationStore for RoutingConversationStore {
    async fn create_conversation(&self, record: NewConversation) -> Result<(), ConversationError> {
        let bucket = bucket_for_cwd(&self.owners, &self.bindings, record.cwd.as_deref());
        let id = record.id.clone();
        self.store_for_bucket(&bucket)
            .create_conversation(record)
            .await?;
        self.remember_conversation(&id, &bucket);
        Ok(())
    }

    async fn get_conversation(
        &self,
        id: &str,
    ) -> Result<Option<ConversationRecord>, ConversationError> {
        if let Some(bucket) = self.cached_conversation_bucket(id) {
            return self.store_for_bucket(&bucket).get_conversation(id).await;
        }
        for (bucket, store) in self.all_existing_stores() {
            if let Some(rec) = store.get_conversation(id).await? {
                self.remember_conversation(id, &bucket);
                return Ok(Some(rec));
            }
        }
        Ok(None)
    }

    async fn record_artifact(&self, artifact: ArtifactRecord) -> Result<(), ConversationError> {
        let bucket = self
            .resolve_conversation_bucket(&artifact.conversation_id)
            .await?
            .unwrap_or_else(|| LOCAL_BUCKET.to_owned());
        let native_id = artifact.native_session_id.clone();
        self.store_for_bucket(&bucket)
            .record_artifact(artifact)
            .await?;
        self.remember_native(&native_id, &bucket);
        Ok(())
    }

    async fn artifacts_for(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<ArtifactRecord>, ConversationError> {
        let Some(bucket) = self.resolve_conversation_bucket(conversation_id).await? else {
            return Ok(Vec::new());
        };
        self.store_for_bucket(&bucket)
            .artifacts_for(conversation_id)
            .await
    }

    async fn conversation_for_native_id(
        &self,
        native_session_id: &str,
    ) -> Result<Option<String>, ConversationError> {
        if let Some(bucket) = self.cached_native_bucket(native_session_id) {
            if let Some(conv_id) = self
                .store_for_bucket(&bucket)
                .conversation_for_native_id(native_session_id)
                .await?
            {
                self.remember_conversation(&conv_id, &bucket);
                return Ok(Some(conv_id));
            }
        }
        for (bucket, store) in self.all_existing_stores() {
            if let Some(conv_id) = store.conversation_for_native_id(native_session_id).await? {
                self.remember_native(native_session_id, &bucket);
                self.remember_conversation(&conv_id, &bucket);
                return Ok(Some(conv_id));
            }
        }
        Ok(None)
    }

    async fn open_binding(
        &self,
        conversation_id: &str,
        binding: BindingSpec,
        at: &str,
    ) -> Result<(), ConversationError> {
        let bucket = match self.resolve_conversation_bucket(conversation_id).await? {
            Some(bucket) => bucket,
            None => LOCAL_BUCKET.to_owned(),
        };
        self.store_for_bucket(&bucket)
            .open_binding(conversation_id, binding, at)
            .await
    }

    async fn close_binding(
        &self,
        conversation_id: &str,
        at: &str,
    ) -> Result<(), ConversationError> {
        if let Some(bucket) = self.resolve_conversation_bucket(conversation_id).await? {
            self.store_for_bucket(&bucket)
                .close_binding(conversation_id, at)
                .await?;
        }
        Ok(())
    }

    async fn live_binding(
        &self,
        conversation_id: &str,
    ) -> Result<Option<BindingSpec>, ConversationError> {
        let Some(bucket) = self.resolve_conversation_bucket(conversation_id).await? else {
            return Ok(None);
        };
        self.store_for_bucket(&bucket)
            .live_binding(conversation_id)
            .await
    }

    async fn binding_history(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<BindingRecord>, ConversationError> {
        let Some(bucket) = self.resolve_conversation_bucket(conversation_id).await? else {
            return Ok(Vec::new());
        };
        self.store_for_bucket(&bucket)
            .binding_history(conversation_id)
            .await
    }

    async fn close(&self) -> Result<(), ConversationError> {
        let stores: Vec<Arc<SqliteConversationStore>> = {
            let guard = self.stores.lock().expect("conversation stores poisoned");
            guard.values().cloned().collect()
        };
        for store in stores {
            store.close().await?;
        }
        Ok(())
    }

    async fn conversations_bound_to(
        &self,
        vendor: Vendor,
    ) -> Result<Vec<BoundConversation>, ConversationError> {
        let mut all = Vec::new();
        for (bucket, store) in self.all_existing_stores() {
            for row in store.conversations_bound_to(vendor).await? {
                self.remember_conversation(&row.id, &bucket);
                all.push(row);
            }
        }
        Ok(all)
    }

    fn as_live_sessions(&self) -> Option<&dyn LiveSessionStore> {
        Some(self)
    }
}

#[async_trait::async_trait]
impl LiveSessionStore for RoutingConversationStore {
    async fn record_live_session(
        &self,
        record: LiveSessionRecord,
    ) -> Result<(), ConversationError> {
        let bucket = bucket_for_cwd(&self.owners, &self.bindings, Some(&record.cwd));
        let native_id = record.native_session_id.clone();
        self.store_for_bucket(&bucket)
            .record_live_session(record)
            .await?;
        self.remember_native(&native_id, &bucket);
        Ok(())
    }

    async fn clear_live_session(&self, native_session_id: &str) -> Result<(), ConversationError> {
        if let Some(bucket) = self.cached_native_bucket(native_session_id) {
            return self
                .store_for_bucket(&bucket)
                .clear_live_session(native_session_id)
                .await;
        }
        for (_, store) in self.all_existing_stores() {
            store.clear_live_session(native_session_id).await?;
        }
        Ok(())
    }

    async fn live_sessions(&self) -> Result<Vec<LiveSessionRecord>, ConversationError> {
        let mut all = Vec::new();
        for (bucket, store) in self.all_existing_stores() {
            for row in store.live_sessions().await? {
                self.remember_native(&row.native_session_id, &bucket);
                all.push(row);
            }
        }
        Ok(all)
    }
}

#[async_trait::async_trait]
impl SessionMetaStore for RoutingConversationStore {
    async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
        let mut all = Vec::new();
        let mut seen = BTreeSet::new();
        for (bucket, store) in self.all_existing_stores() {
            for rec in SessionMetaStore::load(store.as_ref()).await? {
                if seen.insert(rec.session_id.clone()) {
                    self.remember_conversation(&rec.session_id, &bucket);
                    all.push(rec);
                }
            }
        }
        Ok(all)
    }

    async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
        let mut grouped: BTreeMap<String, Vec<SessionMetaRecord>> = BTreeMap::new();
        for rec in records {
            let bucket = self
                .cached_conversation_bucket(&rec.session_id)
                .or_else(|| self.cached_native_bucket(&rec.session_id))
                .unwrap_or_else(|| LOCAL_BUCKET.to_owned());
            grouped.entry(bucket).or_default().push(rec.clone());
        }
        let mut target_buckets: BTreeSet<String> = grouped.keys().cloned().collect();
        for (bucket, _) in self.all_existing_stores() {
            target_buckets.insert(bucket);
        }
        for bucket in target_buckets {
            let slice = grouped.get(&bucket).map(Vec::as_slice).unwrap_or(&[]);
            SessionMetaStore::save(self.store_for_bucket(&bucket).as_ref(), slice).await?;
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl MirrorTitleStore for RoutingConversationStore {
    async fn load(&self) -> Result<Vec<MirrorTitleRecord>, MirrorTitleStoreError> {
        let mut all = Vec::new();
        for (bucket, store) in self.all_existing_stores() {
            for rec in MirrorTitleStore::load(store.as_ref()).await? {
                self.remember_conversation(&rec.session_id, &bucket);
                all.push(rec);
            }
        }
        Ok(all)
    }

    async fn put(
        &self,
        record: &MirrorTitleRecord,
        cap: usize,
    ) -> Result<(), MirrorTitleStoreError> {
        let bucket = match record.cwd.as_deref() {
            Some(cwd) if !cwd.is_empty() => bucket_for_cwd(&self.owners, &self.bindings, Some(cwd)),
            _ => self
                .cached_conversation_bucket(&record.session_id)
                .unwrap_or_else(|| LOCAL_BUCKET.to_owned()),
        };
        self.remember_conversation(&record.session_id, &bucket);
        MirrorTitleStore::put(self.store_for_bucket(&bucket).as_ref(), record, cap).await
    }

    async fn delete(&self, session_ids: &[String]) -> Result<(), MirrorTitleStoreError> {
        for (_, store) in self.all_existing_stores() {
            MirrorTitleStore::delete(store.as_ref(), session_ids).await?;
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl MirrorEntryStore for RoutingConversationStore {
    async fn load(&self) -> Result<Vec<MirrorEntryRecord>, MirrorEntryStoreError> {
        let mut all = Vec::new();
        for (bucket, store) in self.all_existing_stores() {
            for rec in MirrorEntryStore::load(store.as_ref()).await? {
                if let Some(id) = &rec.session_id {
                    self.remember_conversation(id, &bucket);
                }
                all.push(rec);
            }
        }
        Ok(all)
    }

    async fn put(
        &self,
        record: &MirrorEntryRecord,
        cap: usize,
    ) -> Result<(), MirrorEntryStoreError> {
        let bucket = bucket_for_cwd(&self.owners, &self.bindings, record.cwd.as_deref());
        if let Some(id) = &record.session_id {
            self.remember_conversation(id, &bucket);
        }
        MirrorEntryStore::put(self.store_for_bucket(&bucket).as_ref(), record, cap).await
    }

    async fn delete(&self, paths: &[String]) -> Result<(), MirrorEntryStoreError> {
        for (_, store) in self.all_existing_stores() {
            MirrorEntryStore::delete(store.as_ref(), paths).await?;
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl TurnAttributionStore for RoutingConversationStore {
    async fn load(&self) -> Result<Vec<TurnAttributionRecord>, TurnAttributionStoreError> {
        let mut all = Vec::new();
        for (bucket, store) in self.all_existing_stores() {
            for rec in TurnAttributionStore::load(store.as_ref()).await? {
                self.remember_native(&rec.native_session_id, &bucket);
                all.push(rec);
            }
        }
        Ok(all)
    }

    async fn put(
        &self,
        record: &TurnAttributionRecord,
        cap: usize,
    ) -> Result<(), TurnAttributionStoreError> {
        let bucket = self
            .cached_native_bucket(&record.native_session_id)
            .or_else(|| self.cached_conversation_bucket(&record.native_session_id))
            .unwrap_or_else(|| LOCAL_BUCKET.to_owned());
        TurnAttributionStore::put(self.store_for_bucket(&bucket).as_ref(), record, cap).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{VcsCapabilities, VcsDescriptor, VcsHealth};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-acct-stores-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn project(id: &str, path: &str) -> ProjectInfo {
        ProjectInfo {
            project_id: id.to_owned(),
            machine_id: "m-1".to_owned(),
            name: id.to_owned(),
            path: path.to_owned(),
            vcs: VcsDescriptor {
                kind: "none".to_owned(),
                capabilities: VcsCapabilities {
                    ahead_behind: false,
                    branches: false,
                    file_status: false,
                    isolation: cadre_protocol::generated::VcsIsolation::None,
                    merge: false,
                    needs_connection: false,
                    stage: false,
                },
                ref_kind: "none".to_owned(),
                config: None,
            },
            default_ref: None,
            health: VcsHealth::Ok,
            parent_project_id: None,
        }
    }

    #[tokio::test]
    async fn projects_conversations_and_transcripts_physically_partition_per_account() {
        let dir = temp_dir("partition");
        let alice_repo = dir.join("repos/alice");
        let bob_repo = dir.join("repos/bob");
        let local_repo = dir.join("repos/local");
        std::fs::create_dir_all(&alice_repo).unwrap();
        std::fs::create_dir_all(&bob_repo).unwrap();
        std::fs::create_dir_all(&local_repo).unwrap();

        let owners = Arc::new(ProjectOwners::load(&dir));
        owners.record(&alice_repo.to_string_lossy(), "b-alice");
        owners.record(&bob_repo.to_string_lossy(), "b-bob");
        let bindings: BindingAccounts = Arc::new(|| {
            vec![
                ("b-alice".to_owned(), "acc-alice".to_owned()),
                ("b-bob".to_owned(), "acc-bob".to_owned()),
            ]
        });

        // 1. Projects partition into accounts/<id>/state.json and accounts/_local/state.json.
        let project_store =
            RoutingProjectStore::new(dir.clone(), Arc::clone(&owners), Arc::clone(&bindings));
        project_store
            .save(&[
                project("p-alice", &alice_repo.to_string_lossy()),
                project("p-bob", &bob_repo.to_string_lossy()),
                project("p-local", &local_repo.to_string_lossy()),
            ])
            .await
            .unwrap();

        let alice_projects = JsonProjectStore::new(account_state_path(&dir, Some("acc-alice")))
            .load()
            .await
            .unwrap();
        let bob_projects = JsonProjectStore::new(account_state_path(&dir, Some("acc-bob")))
            .load()
            .await
            .unwrap();
        let local_projects = JsonProjectStore::new(account_state_path(&dir, None))
            .load()
            .await
            .unwrap();
        assert_eq!(alice_projects.len(), 1);
        assert_eq!(alice_projects[0].project_id, "p-alice");
        assert_eq!(bob_projects.len(), 1);
        assert_eq!(bob_projects[0].project_id, "p-bob");
        assert_eq!(local_projects.len(), 1);
        assert_eq!(local_projects[0].project_id, "p-local");

        // 2. Conversations partition into physically separate SQLite databases.
        let conv_store =
            RoutingConversationStore::new(dir.clone(), Arc::clone(&owners), Arc::clone(&bindings));
        conv_store
            .create_conversation(NewConversation {
                id: "conv-alice".to_owned(),
                project_id: Some("p-alice".to_owned()),
                title: Some("Alice chat".to_owned()),
                cwd: Some(alice_repo.to_string_lossy().into_owned()),
                at: "2026-10-26T00:00:00Z".to_owned(),
            })
            .await
            .unwrap();
        conv_store
            .create_conversation(NewConversation {
                id: "conv-bob".to_owned(),
                project_id: Some("p-bob".to_owned()),
                title: Some("Bob chat".to_owned()),
                cwd: Some(bob_repo.to_string_lossy().into_owned()),
                at: "2026-10-26T00:00:01Z".to_owned(),
            })
            .await
            .unwrap();

        let alice_db = SqliteConversationStore::new(account_db_path(&dir, Some("acc-alice")));
        let bob_db = SqliteConversationStore::new(account_db_path(&dir, Some("acc-bob")));
        assert!(alice_db
            .get_conversation("conv-alice")
            .await
            .unwrap()
            .is_some());
        assert!(
            alice_db
                .get_conversation("conv-bob")
                .await
                .unwrap()
                .is_none(),
            "Bob's conversation must never be written into Alice's cadre.db"
        );
        assert!(bob_db.get_conversation("conv-bob").await.unwrap().is_some());
        assert!(
            bob_db
                .get_conversation("conv-alice")
                .await
                .unwrap()
                .is_none(),
            "Alice's conversation must never be written into Bob's cadre.db"
        );

        // 3. Transcript vaults physically separate copies under accounts/<id>/transcripts/.
        let vaults = Arc::new(RoutingTranscriptVault::new(
            dir.clone(),
            Arc::clone(&owners),
            Arc::clone(&bindings),
        ));
        let src_a = dir.join("vendor-a.jsonl");
        let src_b = dir.join("vendor-b.jsonl");
        std::fs::write(&src_a, b"{\"msg\":\"alice\"}\n").unwrap();
        std::fs::write(&src_b, b"{\"msg\":\"bob\"}\n").unwrap();

        vaults
            .vault_for_cwd(&alice_repo.to_string_lossy())
            .capture(Vendor::Claude, "nat-a", &src_a)
            .await
            .unwrap();
        vaults
            .vault_for_cwd(&bob_repo.to_string_lossy())
            .capture(Vendor::Claude, "nat-b", &src_b)
            .await
            .unwrap();

        assert!(account_transcripts_dir(&dir, Some("acc-alice"))
            .join("claude/nat-a.jsonl")
            .exists());
        assert!(!account_transcripts_dir(&dir, Some("acc-alice"))
            .join("claude/nat-b.jsonl")
            .exists());
        assert!(account_transcripts_dir(&dir, Some("acc-bob"))
            .join("claude/nat-b.jsonl")
            .exists());
        assert!(!account_transcripts_dir(&dir, Some("acc-bob"))
            .join("claude/nat-a.jsonl")
            .exists());

        let _ = std::fs::remove_dir_all(dir);
    }
}
