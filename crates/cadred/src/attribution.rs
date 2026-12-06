//! Which relay binding / account owns each registered folder (#203 §C, §D).
//!
//! One daemon can be enrolled by several accounts, one binding each. Until this module, every
//! mirrored conversation inside a registered folder was stamped with `bindings.first()` -- the first
//! binding *by file name* -- and every local spawn with the first binding the daemon ever had. With
//! two accounts that files a session a human started in account B's folder under account A, and
//! the relay then shows it to A's workspace.
//!
//! # The path-ownership index (§C) and attribution rule (§D)
//!
//! 1. **Canonical directory identity.** Paths are resolved through [`canonical_path`] (symlink,
//!    junction, and Windows 8.3 resolution via `std::fs::canonicalize` on the longest existing
//!    ancestor, `\\?\` prefix stripping, separator normalisation, `.`/`..` resolution, and
//!    case-folding on Windows). Two spellings of the same physical directory compare equal.
//! 2. **Machine-global cross-account ownership.** `<state dir>/project-owners.json` lives at the
//!    machine state root (never inside an account root, so accounts see each other's claims) and
//!    records `(canonicalPath -> bindingId, accountId, relayUrl, workspaceId)`.
//!    - Re-adding a directory owned by the **same account** succeeds and returns the existing
//!      project (and preserves migration 00008's rule that one account may file the same folder in
//!      multiple workspaces).
//!    - Claiming a directory owned by a **different account** is refused with a
//!      [`PathOwnershipConflict`] naming the current owner.
//! 3. **Session attribution (§D).** A session whose cwd is inside a recorded folder (innermost wins)
//!    belongs to that folder's binding, provided the binding is still enrolled. An unrecorded folder
//!    takes the unambiguous single-account default (decision 7) or stays local when enrolled
//!    bindings span several accounts (decision 8).

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};

use crate::host::DefaultBinding;

/// `<state dir>/project-owners.json`.
#[must_use]
pub fn project_owners_path(state_dir: &Path) -> PathBuf {
    state_dir.join("project-owners.json")
}

/// One recorded folder claim in `<state dir>/project-owners.json` (#203 §C, §D).
///
/// Backward-compatible with pre-§C entries that carried only `{path, bindingId}`: the newer
/// canonical path and account/relay/workspace metadata fields default to `None` when absent.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PathOwnership {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_path: Option<String>,
    pub binding_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

/// Refusal raised when a second account attempts to claim a directory already owned by another
/// account on this machine (#203 §C).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathOwnershipConflict {
    pub existing_path: String,
    pub owner_binding_id: String,
    pub owner_account_id: Option<String>,
    pub owner_relay_url: Option<String>,
    pub owner_workspace_id: Option<String>,
}

impl std::fmt::Display for PathOwnershipConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let who = match (&self.owner_account_id, &self.owner_relay_url) {
            (Some(acc), Some(relay)) if !acc.is_empty() && !relay.is_empty() => {
                format!(
                    "account {acc} on {relay} (binding {})",
                    self.owner_binding_id
                )
            }
            (Some(acc), _) if !acc.is_empty() => {
                format!("account {acc} (binding {})", self.owner_binding_id)
            }
            _ => format!("binding {}", self.owner_binding_id),
        };
        write!(
            f,
            "folder '{}' is already claimed by {who}; one physical directory cannot belong to two accounts",
            self.existing_path
        )
    }
}

impl std::error::Error for PathOwnershipConflict {}

#[derive(Debug, Default, Deserialize, Serialize)]
struct OwnersFile {
    #[serde(default)]
    owners: Vec<PathOwnership>,
}

/// Machine-global path-ownership index (`<state dir>/project-owners.json`). See module docs.
#[derive(Debug)]
pub struct ProjectOwners {
    path: PathBuf,
    owners: RwLock<Vec<PathOwnership>>,
    /// Serialises check-then-add-then-record sequences across concurrent `project.add` commands
    /// so two accounts racing on the same directory cannot both pass `check_claim` (#203 §C).
    claim_lock: tokio::sync::Mutex<()>,
}

impl ProjectOwners {
    /// Read the index. A missing file is an empty index; an unreadable one is logged and treated as
    /// empty, which leaves every folder unrecorded -- rule 2, the cautious answer.
    #[must_use]
    pub fn load(state_dir: &Path) -> Self {
        let path = project_owners_path(state_dir);
        let owners = match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<OwnersFile>(&raw) {
                Ok(file) => file.owners,
                Err(err) => {
                    eprintln!(
                        "[cadre] {} is invalid ({err}) -- ignoring it",
                        path.display()
                    );
                    Vec::new()
                }
            },
            Err(_) => Vec::new(),
        };
        Self {
            path,
            owners: RwLock::new(owners),
            claim_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// Record that `binding_id` added the folder at `path`, replacing any earlier owner of the same
    /// folder. A write failure is logged: the in-memory answer still holds for this process.
    pub fn record(&self, path: &str, binding_id: &str) {
        self.record_claim(PathOwnership {
            path: path.to_owned(),
            canonical_path: Some(canonical_path(path)),
            binding_id: binding_id.to_owned(),
            account_id: None,
            relay_url: None,
            workspace_id: None,
        });
    }

    /// Acquire the async claim lock guarding a `check_claim -> project.add -> record_claim`
    /// transaction so concurrent `project.add` commands from two accounts cannot race (#203 §C).
    pub async fn lock_claims(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.claim_lock.lock().await
    }

    /// Record a full ownership claim (`canonicalPath -> bindingId, accountId, relayUrl, workspaceId`).
    pub fn record_claim(&self, mut claim: PathOwnership) {
        if claim.canonical_path.is_none() {
            claim.canonical_path = Some(canonical_path(&claim.path));
        }
        let mut owners = self.owners.write().expect("project owners poisoned");
        owners.retain(|owner| !same_folder(owner.effective_path(), claim.effective_path()));
        owners.push(claim);
        self.persist(&owners);
    }

    /// Check whether `caller_binding_id` (belonging to `caller_account_id`) may claim `path`
    /// (#203 §C).
    ///
    /// Returns `Ok(())` when `path` is unclaimed or already owned by the **same account**
    /// (respecting migration 00008's rule that one account may file a folder in multiple
    /// workspaces). Returns `Err(PathOwnershipConflict)` naming the current owner when a
    /// **different account** already holds the same physical directory.
    pub fn check_claim(
        &self,
        path: &str,
        caller_binding_id: &str,
        caller_account_id: Option<&str>,
        bindings: &[(String, String)],
    ) -> Result<(), PathOwnershipConflict> {
        let target_key = key(path);
        if target_key.is_empty() {
            return Ok(());
        }
        let caller_identity =
            resolved_account_identity(caller_binding_id, caller_account_id, bindings);
        let owners = self.owners.read().expect("project owners poisoned");
        for owner in owners.iter() {
            if key(owner.effective_path()) != target_key {
                continue;
            }
            let owner_identity =
                resolved_account_identity(&owner.binding_id, owner.account_id.as_deref(), bindings);
            if owner_identity == caller_identity {
                return Ok(());
            }
            let resolved_owner_acc =
                owner
                    .account_id
                    .clone()
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        bindings
                            .iter()
                            .find(|(b, _)| b == &owner.binding_id)
                            .map(|(_, a)| a.clone())
                            .filter(|s| !s.is_empty())
                    });
            return Err(PathOwnershipConflict {
                existing_path: owner.path.clone(),
                owner_binding_id: owner.binding_id.clone(),
                owner_account_id: resolved_owner_acc,
                owner_relay_url: owner.relay_url.clone(),
                owner_workspace_id: owner.workspace_id.clone(),
            });
        }
        Ok(())
    }

    /// Forget the owner of the folder at `path`, if it had one.
    pub fn forget(&self, path: &str) {
        let mut owners = self.owners.write().expect("project owners poisoned");
        let before = owners.len();
        owners.retain(|owner| !same_folder(owner.effective_path(), path));
        if owners.len() != before {
            self.persist(&owners);
        }
    }

    /// The full recorded ownership entry for the innermost recorded folder containing `cwd`.
    #[must_use]
    pub fn entry_for(&self, cwd: &str) -> Option<PathOwnership> {
        let cwd = key(cwd);
        self.owners
            .read()
            .expect("project owners poisoned")
            .iter()
            .filter(|owner| {
                let root = key(owner.effective_path());
                !root.is_empty() && cwd.starts_with(&root)
            })
            .max_by_key(|owner| key(owner.effective_path()).len())
            .cloned()
    }

    /// The binding that added the innermost recorded folder containing `cwd`.
    #[must_use]
    pub fn owner_of(&self, cwd: &str) -> Option<String> {
        self.entry_for(cwd).map(|owner| owner.binding_id)
    }

    /// The account ID owning the innermost recorded folder containing `cwd`, if recorded or
    /// resolvable through `bindings`.
    #[must_use]
    pub fn account_of(&self, cwd: &str, bindings: &[(String, String)]) -> Option<String> {
        let entry = self.entry_for(cwd)?;
        entry.account_id.filter(|s| !s.is_empty()).or_else(|| {
            bindings
                .iter()
                .find(|(b, _)| b == &entry.binding_id)
                .map(|(_, a)| a.clone())
                .filter(|s| !s.is_empty())
        })
    }

    /// Whether `path` belongs to `caller_binding_id` (or the same account) — used to scope
    /// `project.list` over a relay binding (#203 §B/§C).
    #[must_use]
    pub fn visible_to_binding(
        &self,
        path: &str,
        caller_binding_id: &str,
        caller_account_id: Option<&str>,
        bindings: &[(String, String)],
    ) -> bool {
        let Some(entry) = self.entry_for(path) else {
            // Unrecorded legacy folders stay visible only when every enrolled binding belongs to
            // a single account (decision 7); with multiple accounts they stay local (decision 8).
            let caller_id =
                resolved_account_identity(caller_binding_id, caller_account_id, bindings);
            return !bindings.is_empty()
                && bindings.iter().all(|(b, a)| {
                    resolved_account_identity(b, Some(a.as_str()), bindings) == caller_id
                });
        };
        resolved_account_identity(&entry.binding_id, entry.account_id.as_deref(), bindings)
            == resolved_account_identity(caller_binding_id, caller_account_id, bindings)
    }

    /// Whether the index file exists yet -- the marker for [`migrate_legacy_owners`].
    #[must_use]
    pub fn is_on_disk(&self) -> bool {
        self.path.exists()
    }

    /// Write the index as it stands, so [`Self::is_on_disk`] answers `true` from now on.
    pub fn save(&self) {
        let owners = self.owners.read().expect("project owners poisoned").clone();
        self.persist(&owners);
    }

    fn persist(&self, owners: &[PathOwnership]) {
        let body = match serde_json::to_string_pretty(&OwnersFile {
            owners: owners.to_vec(),
        }) {
            Ok(body) => body,
            Err(err) => {
                eprintln!("[cadre] project owners could not be serialised ({err})");
                return;
            }
        };
        let tmp = self
            .path
            .with_extension(format!("json.{}.tmp", std::process::id()));
        let written = std::fs::write(&tmp, body).and_then(|()| std::fs::rename(&tmp, &self.path));
        if let Err(err) = written {
            let _ = std::fs::remove_file(&tmp);
            eprintln!(
                "[cadre] {} could not be written ({err}) -- the owner holds until the daemon restarts",
                self.path.display()
            );
        }
    }
}

impl PathOwnership {
    fn effective_path(&self) -> &str {
        self.canonical_path.as_deref().unwrap_or(&self.path)
    }
}

fn resolved_account_identity(
    binding_id: &str,
    account_id: Option<&str>,
    bindings: &[(String, String)],
) -> String {
    if let Some(acc) = account_id.filter(|s| !s.is_empty()) {
        return format!("account:{acc}");
    }
    if let Some((_, acc)) = bindings
        .iter()
        .find(|(b, a)| b == binding_id && !a.is_empty())
    {
        return format!("account:{acc}");
    }
    format!("binding:{binding_id}")
}

/// Strip Windows extended-length verbatim prefixes (`\\?\` and `\\?\UNC\`) so canonicalized
/// Windows paths compare identically to normal drive/UNC paths.
fn strip_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        return format!("//{rest}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_owned();
    }
    raw.to_owned()
}

/// Resolve a directory path to its canonical physical identity (#203 §C):
/// - Calls `std::fs::canonicalize` on `path` (or its longest existing ancestor, re-appending
///   remaining components) so symlinks, junctions, Windows 8.3 short names, and case-insensitive
///   volume casing (macOS APFS/HFS+, Windows NTFS) resolve to the real on-disk directory.
/// - Strips Windows `\\?\` verbatim prefixes and normalises slashes + trailing separators.
#[must_use]
pub fn canonical_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let p = Path::new(trimmed);
    let resolved = if let Ok(canon) = std::fs::canonicalize(p) {
        canon
    } else {
        // Walk up to the longest existing ancestor so symlinks in parent dirs (e.g. macOS
        // `/var -> /private/var`) still resolve even for paths not yet created on disk.
        //
        // Use `components().next_back()` rather than `file_name()`: `Path::file_name()` returns
        // `None` for `..`, which silently dropped parent-dir segments whenever an ancestor existed
        // (such as `C:/` on Windows or `/tmp` on Unix).
        let mut cur = p;
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        let mut base: Option<PathBuf> = None;
        while let Some(parent) = cur.parent() {
            match cur.components().next_back() {
                Some(std::path::Component::Normal(name)) => tail.push(name.to_os_string()),
                Some(std::path::Component::ParentDir) => {
                    tail.push(std::ffi::OsString::from(".."));
                }
                _ => {}
            }
            if !parent.as_os_str().is_empty() {
                if let Ok(canon) = std::fs::canonicalize(parent) {
                    base = Some(canon);
                    break;
                }
            }
            cur = parent;
        }
        match base {
            Some(mut b) => {
                for seg in tail.into_iter().rev() {
                    b.push(seg);
                }
                b
            }
            None => p.to_path_buf(),
        }
    };
    let clean = strip_verbatim_prefix(&resolved.to_string_lossy()).replace('\\', "/");
    if clean.len() > 1 && !(clean.len() == 3 && clean.as_bytes()[1] == b':' && clean.ends_with('/'))
    {
        clean.trim_end_matches('/').to_owned()
    } else {
        clean
    }
}

/// A folder as owner matching compares it: canonicalized via [`canonical_path`] (resolving
/// symlinks, junctions, 8.3 names, and on-disk casing), then split into components with `.`
/// dropped and `..` resolved, case-folded on Windows.
pub(crate) fn key(path: &str) -> Vec<String> {
    let canon = canonical_path(path);
    let mut parts: Vec<String> = Vec::new();
    // A drive (`C:`) is a root: `..` stops there rather than erasing it, as the OS resolves it.
    let mut floor = 0;
    for part in canon.replace('\\', "/").split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.len() > floor {
                    parts.pop();
                }
            }
            part if parts.is_empty() && part.len() == 2 && part.ends_with(':') => {
                parts.push(part.to_lowercase());
                floor = 1;
            }
            part if cfg!(windows) => parts.push(part.to_lowercase()),
            part => parts.push(part.to_owned()),
        }
    }
    parts
}

fn same_folder(a: &str, b: &str) -> bool {
    key(a) == key(b)
}

/// `(binding_id, account_id)` for every binding this machine is enrolled with.
pub type BindingAccounts = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// The bindings on disk, as `BindingUplinks::reconcile` reads them.
///
/// **From disk, not from the live uplink map**, because mirror discovery's boot sweep runs before
/// the uplinks reconcile: asking the map then would see no bindings and leave every conversation
/// the sweep adopts unpublished for the life of the daemon -- discovery decides a binding once.
///
/// Memoized against the exact `(filename, len, modified)` fingerprint of `bindings/*.json` so a
/// mirror sweep adopting hundreds of transcripts does not open and JSON-parse every binding file
/// per session, while any create, delete, or edit invalidates immediately.
#[must_use]
pub fn bindings_on_disk(config_dir: PathBuf) -> BindingAccounts {
    type BindingsStamp = Vec<(
        std::ffi::OsString,
        Option<(u64, Option<std::time::SystemTime>)>,
    )>;
    struct CachedBindings {
        stamp: BindingsStamp,
        accounts: Vec<(String, String)>,
    }

    let cache = std::sync::Mutex::new(None::<CachedBindings>);
    Arc::new(move || {
        // Racy-mtime guard (the same rule git uses for its index): only trust a metadata stamp
        // when every binding file's mtime is strictly older than 2s, so a rapid same-size rewrite
        // within a coarse filesystem timestamp quantum never reuses a stale cache entry.
        const RACY_MTIME_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);
        let now = std::time::SystemTime::now();
        let bindings_dir = config_dir.join("bindings");
        let mut stamp: BindingsStamp = Vec::new();
        let mut cacheable = true;
        if let Ok(entries) = std::fs::read_dir(&bindings_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().is_none_or(|ext| ext != "json") {
                    continue;
                }
                let meta = entry.metadata().ok().map(|m| (m.len(), m.modified().ok()));
                match meta {
                    Some((_, Some(modified))) => {
                        if now
                            .duration_since(modified)
                            .is_ok_and(|age| age < RACY_MTIME_WINDOW)
                            || now.duration_since(modified).is_err()
                        {
                            cacheable = false;
                        }
                    }
                    _ => cacheable = false,
                }
                stamp.push((entry.file_name(), meta));
            }
            stamp.sort_by(|a, b| a.0.cmp(&b.0));
        }
        if cacheable {
            if let Ok(guard) = cache.lock() {
                if let Some(hit) = guard.as_ref().filter(|c| c.stamp == stamp) {
                    return hit.accounts.clone();
                }
            }
        }
        let accounts: Vec<(String, String)> = crate::paths::read_bindings(&config_dir)
            .into_iter()
            .map(|binding| (binding.binding_id, binding.account_id))
            .collect();
        if let Ok(mut guard) = cache.lock() {
            *guard = cacheable.then(|| CachedBindings {
                stamp,
                accounts: accounts.clone(),
            });
        }
        accounts
    })
}

/// Routes a session to a binding by its cwd. See the module docs for the rule.
pub struct Attribution {
    owners: Arc<ProjectOwners>,
    bindings: BindingAccounts,
    default_binding: DefaultBinding,
}

impl std::fmt::Debug for Attribution {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Attribution").finish_non_exhaustive()
    }
}

impl Attribution {
    #[must_use]
    pub fn new(
        owners: Arc<ProjectOwners>,
        bindings: BindingAccounts,
        default_binding: DefaultBinding,
    ) -> Self {
        Self {
            owners,
            bindings,
            default_binding,
        }
    }

    /// The binding a session running in `cwd` belongs to, or `None` to keep it local.
    #[must_use]
    pub fn route(&self, cwd: &str) -> Option<String> {
        let enrolled = (self.bindings)();
        if let Some(owner) = self.owners.owner_of(cwd) {
            // An owner whose binding is gone keeps the session local. Falling through to rule 2
            // would give a folder one account added to whichever account remains.
            return enrolled
                .iter()
                .any(|(binding_id, _)| *binding_id == owner)
                .then_some(owner);
        }
        self.unambiguous_default_of(&enrolled)
    }

    /// The default binding, but only while every enrolled binding belongs to one account **and**
    /// the default is still one of them.
    #[must_use]
    pub fn unambiguous_default(&self) -> Option<String> {
        self.unambiguous_default_of(&(self.bindings)())
    }

    /// The owner index, for the hosts that record and forget folders.
    #[must_use]
    pub fn owners(&self) -> &Arc<ProjectOwners> {
        &self.owners
    }

    fn unambiguous_default_of(&self, enrolled: &[(String, String)]) -> Option<String> {
        // A `--machine-only` binding has no account, and two of them are two machines' worth of
        // enrolment, not one human -- so an empty account id stands for its own binding.
        let human = |(binding_id, account_id): &(String, String)| {
            if account_id.is_empty() {
                format!("binding:{binding_id}")
            } else {
                account_id.clone()
            }
        };
        let first = human(enrolled.first()?);
        if !enrolled.iter().all(|entry| human(entry) == first) {
            return None;
        }
        // The default is the first binding this daemon claimed; its file may since have been
        // deleted while its uplink runs on until restart. Answering it then would route to an
        // enrolment the machine no longer holds. (Raised by an independent review.)
        let default = self.default_binding.get()?;
        enrolled
            .iter()
            .any(|(binding_id, _)| *binding_id == default)
            .then_some(default)
    }

    /// Record every folder in `paths` as the unambiguous default's, if there is one. For folders
    /// registered on this machine: while it holds a single account, a folder registered here is
    /// that account's (decision 7), and recording it keeps it so when a second account enrols.
    pub fn claim_for_the_only_account(&self, paths: &[String]) {
        if let Some(binding_id) = self.unambiguous_default() {
            for path in paths {
                self.owners.record(path, &binding_id);
            }
        }
    }

    /// [`Self::route`] as mirror discovery takes it.
    #[must_use]
    pub fn mirror_route(self: &Arc<Self>) -> cadre_daemon_support::mirror::MirrorRoute {
        let this = Arc::clone(self);
        Arc::new(move |cwd: &str| this.route(cwd))
    }
}

/// Give every folder registered before the owner index existed an explicit owner, once.
///
/// #203 decision 7: state written while one account was the only one belongs to that account. The
/// runtime fallback ([`Attribution::route`]'s rule 2) answers the same while that stays true, but
/// it is a fact about *now*: a second account enrolling later would turn every such folder local,
/// and removing the first would hand them to the second. Recording them here, while the answer is
/// still unambiguous, keeps the history. With several accounts already enrolled there is no one to
/// attribute them to and they stay unrecorded (decision 8). The file is written either way, so this
/// runs once per state directory.
pub fn migrate_legacy_owners(attribution: &Attribution, registered: &[String]) {
    if attribution.owners.is_on_disk() {
        return;
    }
    // Nothing enrolled (or the relay is off): there is no account to ask about yet, so the
    // migration waits for a start that has one rather than marking itself done. (Raised by an
    // independent review.)
    if (attribution.bindings)().is_empty() {
        return;
    }
    attribution.claim_for_the_only_account(registered);
    attribution.owners.save();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-attribution-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn enrolled(list: &[(&str, &str)]) -> BindingAccounts {
        let list: Vec<(String, String)> = list
            .iter()
            .map(|(b, a)| ((*b).to_owned(), (*a).to_owned()))
            .collect();
        Arc::new(move || list.clone())
    }

    fn default_of(binding: &str) -> DefaultBinding {
        let cell = DefaultBinding::unset();
        cell.claim_if_unset(binding);
        cell
    }

    /// #203 SD acceptance: "a two-account test shows a mirrored session landing in the account
    /// owning its directory". The default binding is alice's -- what `bindings.first()` would have
    /// picked -- and a session in bob's folder still lands on bob's binding.
    #[test]
    fn a_session_lands_on_the_binding_that_added_its_folder() {
        let dir = temp_dir("owner");
        let owners = Arc::new(ProjectOwners::load(&dir));
        owners.record("C:/work/bob-repo", "b-bob");
        owners.record("C:/work/alice-repo", "b-alice");
        let route = Attribution::new(
            Arc::clone(&owners),
            enrolled(&[("b-alice", "acc-alice"), ("b-bob", "acc-bob")]),
            default_of("b-alice"),
        );
        assert_eq!(
            route.route("C:/work/bob-repo/src").as_deref(),
            Some("b-bob")
        );
        assert_eq!(route.route("C:\\work\\bob-repo").as_deref(), Some("b-bob"));
        // `..` is resolved before matching, so it cannot walk into another account's folder.
        assert_eq!(
            route.route("C:/work/bob-repo/../alice-repo").as_deref(),
            Some("b-alice")
        );
        // Case is folded only where the filesystem folds it.
        let other_case = route.route("C:/work/BOB-REPO");
        if cfg!(windows) {
            assert_eq!(other_case.as_deref(), Some("b-bob"));
        } else {
            assert_eq!(
                other_case, None,
                "a different folder on a case-sensitive disk"
            );
        }
        assert_eq!(
            route.route("C:/work/alice-repo").as_deref(),
            Some("b-alice")
        );
        // The innermost recorded folder wins.
        owners.record("C:/work/bob-repo/vendored", "b-alice");
        assert_eq!(
            route.route("C:/work/bob-repo/vendored/x").as_deref(),
            Some("b-alice")
        );
        // And the index survives a restart.
        let reloaded = ProjectOwners::load(&dir);
        assert_eq!(
            reloaded.owner_of("C:/work/bob-repo").as_deref(),
            Some("b-bob")
        );
    }

    /// #203 SD acceptance: "a second covers a session started in a directory no account has
    /// claimed". With two accounts enrolled it stays local (decision 8); with one account it keeps
    /// today's default (decision 7).
    #[test]
    fn an_unclaimed_folder_stays_local_when_accounts_disagree() {
        let dir = temp_dir("unclaimed");
        let owners = Arc::new(ProjectOwners::load(&dir));
        let two_accounts = Attribution::new(
            Arc::clone(&owners),
            enrolled(&[("b-alice", "acc-alice"), ("b-bob", "acc-bob")]),
            default_of("b-alice"),
        );
        assert_eq!(two_accounts.route("C:/work/nobodys"), None);
        assert_eq!(two_accounts.unambiguous_default(), None);

        let one_account_two_relays = Attribution::new(
            Arc::clone(&owners),
            enrolled(&[("b-1", "acc-alice"), ("b-2", "acc-alice")]),
            default_of("b-1"),
        );
        assert_eq!(
            one_account_two_relays.route("C:/work/nobodys").as_deref(),
            Some("b-1")
        );

        let no_relay = Attribution::new(owners, enrolled(&[]), DefaultBinding::unset());
        assert_eq!(no_relay.route("C:/work/nobodys"), None);
    }

    #[test]
    fn an_owner_whose_binding_is_gone_keeps_the_session_local() {
        let dir = temp_dir("gone");
        let owners = Arc::new(ProjectOwners::load(&dir));
        owners.record("C:/work/bob-repo", "b-bob");
        // bob's binding was removed; alice's remains and is the default.
        let route = Attribution::new(
            owners,
            enrolled(&[("b-alice", "acc-alice")]),
            default_of("b-alice"),
        );
        assert_eq!(route.route("C:/work/bob-repo"), None);
    }

    /// Raised by the independent review: the default binding is the first one claimed, and its
    /// file may since have been deleted. The default must be enrolled to be answered.
    #[test]
    fn a_default_that_is_no_longer_enrolled_is_not_answered() {
        let owners = Arc::new(ProjectOwners::load(&temp_dir("default-gone")));
        let route = Attribution::new(
            owners,
            enrolled(&[("b-bob", "acc-bob")]),
            default_of("b-alice"),
        );
        assert_eq!(route.route("C:/anything"), None);
        assert_eq!(route.unambiguous_default(), None);
    }

    /// Two `--machine-only` bindings have no account between them, which is not one human.
    #[test]
    fn two_machine_only_bindings_are_not_one_account() {
        let owners = Arc::new(ProjectOwners::load(&temp_dir("machine-only")));
        let route = Attribution::new(
            owners,
            enrolled(&[("b-1", ""), ("b-2", "")]),
            default_of("b-1"),
        );
        assert_eq!(route.unambiguous_default(), None);
        let single = Attribution::new(
            Arc::new(ProjectOwners::load(&temp_dir("machine-only-one"))),
            enrolled(&[("b-1", "")]),
            default_of("b-1"),
        );
        assert_eq!(single.unambiguous_default().as_deref(), Some("b-1"));
    }

    /// Decision 7, made durable: folders registered while one account was enrolled are recorded as
    /// that account's at first start, so a second account enrolling later does not orphan them --
    /// and the migration runs once.
    #[test]
    fn legacy_folders_are_claimed_once_for_the_only_account() {
        let dir = temp_dir("migrate");
        let single = Attribution::new(
            Arc::new(ProjectOwners::load(&dir)),
            enrolled(&[("b-alice", "acc-alice")]),
            default_of("b-alice"),
        );
        migrate_legacy_owners(&single, &["C:/work/old".to_owned()]);
        let later = Attribution::new(
            Arc::new(ProjectOwners::load(&dir)),
            enrolled(&[("b-alice", "acc-alice"), ("b-bob", "acc-bob")]),
            default_of("b-alice"),
        );
        assert_eq!(later.route("C:/work/old/src").as_deref(), Some("b-alice"));
        // Already on disk: a second run claims nothing new.
        migrate_legacy_owners(&later, &["C:/work/new".to_owned()]);
        assert_eq!(later.route("C:/work/new"), None);

        // Already several accounts at first start: nothing to attribute to, but the marker is written.
        let dir = temp_dir("migrate-ambiguous");
        let two = Attribution::new(
            Arc::new(ProjectOwners::load(&dir)),
            enrolled(&[("b-alice", "acc-alice"), ("b-bob", "acc-bob")]),
            default_of("b-alice"),
        );
        migrate_legacy_owners(&two, &["C:/work/old".to_owned()]);
        assert!(project_owners_path(&dir).exists());
        assert_eq!(two.owners().owner_of("C:/work/old"), None);
    }

    #[test]
    fn dot_dot_stops_at_a_drive_root() {
        assert_eq!(key("C:/../work/alice"), key("C:/work/alice"));
        assert_eq!(key("/../work"), key("/work"));
    }

    /// Raised by an independent review: a start with nothing enrolled must not mark the migration
    /// done, or the first account to enrol never gets its legacy folders.
    #[test]
    fn the_migration_waits_for_an_enrolment() {
        let dir = temp_dir("migrate-defer");
        let none = Attribution::new(
            Arc::new(ProjectOwners::load(&dir)),
            enrolled(&[]),
            DefaultBinding::unset(),
        );
        migrate_legacy_owners(&none, &["C:/work/old".to_owned()]);
        assert!(!project_owners_path(&dir).exists(), "deferred, not done");
        let later = Attribution::new(
            Arc::new(ProjectOwners::load(&dir)),
            enrolled(&[("b-alice", "acc-alice")]),
            default_of("b-alice"),
        );
        migrate_legacy_owners(&later, &["C:/work/old".to_owned()]);
        assert_eq!(
            later.owners().owner_of("C:/work/old").as_deref(),
            Some("b-alice")
        );
    }

    #[test]
    fn forgetting_a_folder_returns_it_to_rule_two() {
        let dir = temp_dir("forget");
        let owners = Arc::new(ProjectOwners::load(&dir));
        owners.record("C:/work/repo", "b-bob");
        owners.forget("C:/work/repo/");
        assert_eq!(owners.owner_of("C:/work/repo"), None);
        assert_eq!(ProjectOwners::load(&dir).owner_of("C:/work/repo"), None);
    }

    #[test]
    fn bindings_on_disk_invalidates_cache_when_binding_files_change() {
        let dir = temp_dir("bindings-cache");
        let bindings_dir = dir.join("bindings");
        std::fs::create_dir_all(&bindings_dir).unwrap();
        let reader = bindings_on_disk(dir.clone());
        assert!(reader().is_empty());

        let file = bindings_dir.join("b-one.json");
        let sample = |account_id: &str| {
            serde_json::json!({
                "bindingId": "b-one",
                "relayUrl": "https://relay.example",
                "machineId": "m-1",
                "accountId": account_id,
                "publicKey": "pk",
                "secretKey": "sk"
            })
            .to_string()
        };
        std::fs::write(&file, sample("acc-1")).unwrap();
        assert_eq!(reader(), vec![("b-one".to_string(), "acc-1".to_string())]);
        // Second call hits cache and still returns the same answer.
        assert_eq!(reader(), vec![("b-one".to_string(), "acc-1".to_string())]);

        // Same-size rapid rewrite within the racy-mtime window must still be observed immediately.
        std::fs::write(&file, sample("acc-2")).unwrap();
        assert_eq!(reader(), vec![("b-one".to_string(), "acc-2".to_string())]);

        // Longer payload also invalidates immediately.
        std::fs::write(&file, sample("acc-updated-longer")).unwrap();
        assert_eq!(
            reader(),
            vec![("b-one".to_string(), "acc-updated-longer".to_string())]
        );

        std::fs::remove_file(&file).unwrap();
        assert!(reader().is_empty());
    }

    #[test]
    fn canonical_path_ownership_refuses_cross_account_claim_including_symlinks_and_trailing_slashes(
    ) {
        let dir = temp_dir("canonical-conflict");
        let real_repo = dir.join("RealRepo");
        std::fs::create_dir_all(&real_repo).unwrap();
        let owners = ProjectOwners::load(&dir);

        let bindings = vec![
            ("b-alice".to_string(), "acc-alice".to_string()),
            ("b-alice-ws2".to_string(), "acc-alice".to_string()),
            ("b-bob".to_string(), "acc-bob".to_string()),
        ];

        owners.record_claim(PathOwnership {
            path: real_repo.to_string_lossy().into_owned(),
            canonical_path: None,
            binding_id: "b-alice".to_string(),
            account_id: Some("acc-alice".to_string()),
            relay_url: Some("https://relay-a.example".to_string()),
            workspace_id: Some("ws-1".to_string()),
        });

        // Trailing separator spelling is recognized as the same directory and refused for Bob,
        // naming Alice's account and relay.
        let with_slash = format!("{}/", real_repo.to_string_lossy());
        let conflict = owners
            .check_claim(&with_slash, "b-bob", Some("acc-bob"), &bindings)
            .expect_err("Bob must be refused on Alice's directory");
        let msg = conflict.to_string();
        assert!(
            msg.contains("acc-alice"),
            "conflict should name owner account: {msg}"
        );
        assert!(
            msg.contains("https://relay-a.example"),
            "conflict should name owner relay: {msg}"
        );

        // Same account (even on a second workspace/binding, preserving 00008) is allowed.
        owners
            .check_claim(&with_slash, "b-alice-ws2", Some("acc-alice"), &bindings)
            .expect("same account may re-claim or file in a second workspace");

        // Symlink to the same directory is also recognized and refused for Bob.
        #[cfg(unix)]
        {
            let link = dir.join("link-to-repo");
            std::os::unix::fs::symlink(&real_repo, &link).unwrap();
            let sym_conflict = owners
                .check_claim(&link.to_string_lossy(), "b-bob", Some("acc-bob"), &bindings)
                .expect_err("symlink alias must be refused for Bob");
            assert_eq!(sym_conflict.owner_account_id.as_deref(), Some("acc-alice"));
            // And visibility scopes Bob out of Alice's folder while allowing Alice.
            assert!(owners.visible_to_binding(
                &link.to_string_lossy(),
                "b-alice",
                Some("acc-alice"),
                &bindings
            ));
            assert!(!owners.visible_to_binding(
                &link.to_string_lossy(),
                "b-bob",
                Some("acc-bob"),
                &bindings
            ));
        }

        // Case-variant spelling on case-insensitive volumes (macOS APFS / Windows NTFS) resolves
        // to the same physical directory.
        let lower_repo = dir.join("realrepo");
        if std::fs::canonicalize(&lower_repo).is_ok() {
            let case_conflict = owners
                .check_claim(
                    &lower_repo.to_string_lossy(),
                    "b-bob",
                    Some("acc-bob"),
                    &bindings,
                )
                .expect_err("case-variant spelling on case-insensitive FS must be refused for Bob");
            assert_eq!(case_conflict.owner_account_id.as_deref(), Some("acc-alice"));
        }
    }

    #[test]
    fn parent_dir_segments_under_existing_ancestor_are_preserved_across_platforms() {
        // Regression: when an ancestor exists on disk (such as `C:/` on Windows or `dir` on Unix)
        // and the leaf path does not, `canonical_path` must not drop `..` via `Path::file_name()`.
        let dir = temp_dir("parent-dir-ancestor");
        let owners = Arc::new(ProjectOwners::load(&dir));
        let bob = dir.join("nonexistent-work").join("bob-repo");
        let alice = dir.join("nonexistent-work").join("alice-repo");
        owners.record(&bob.to_string_lossy(), "b-bob");
        owners.record(&alice.to_string_lossy(), "b-alice");
        let route = Attribution::new(
            Arc::clone(&owners),
            enrolled(&[("b-alice", "acc-alice"), ("b-bob", "acc-bob")]),
            default_of("b-bob"),
        );
        let traversed = format!("{}/../alice-repo", bob.to_string_lossy());
        assert_eq!(
            key(&traversed),
            key(&alice.to_string_lossy()),
            "`..` must resolve to the same normalized key as alice-repo"
        );
        assert_eq!(
            owners.owner_of(&traversed).as_deref(),
            Some("b-alice"),
            "`..` must match alice-repo rather than being dropped into bob-repo/alice-repo"
        );
        assert_eq!(
            route.route(&traversed).as_deref(),
            Some("b-alice"),
            "routing must land on alice's binding"
        );
    }
}
