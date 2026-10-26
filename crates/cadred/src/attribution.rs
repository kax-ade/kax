//! Which relay binding a session belongs to, decided by the folder it runs in (#203 §D).
//!
//! One daemon can be enrolled by several accounts, one binding each. Until this module, every
//! mirrored conversation inside a registered folder was stamped with `bindings.first()` -- the first
//! binding *by file name* -- and every local spawn with the first binding the daemon ever had. With
//! two accounts that files a session a human started in account B's folder under account A, and
//! the relay then shows it to A's workspace.
//!
//! # The rule
//!
//! 1. **A folder added over a binding belongs to that binding.** `project.add` arriving over a
//!    relay records `(path → bindingId)` in [`ProjectOwners`]. A session whose cwd is inside it
//!    (the innermost such folder wins) is that binding's, provided the binding is still enrolled.
//!    If it is not, the session stays local rather than falling to some other account.
//! 2. **A folder nobody recorded** -- added from the desktop app, or registered before this file
//!    existed -- has no owner to read. When every enrolled binding belongs to one account, there is
//!    only one human to attribute it to, and it takes the daemon's default binding as before
//!    (decision 7: pre-existing state belongs to the one account it was written under). When the
//!    bindings span several accounts it is **unattributed and stays local** (decision 8): guessing
//!    would hand one account's conversation to another's workspace.
//!
//! Mirror discovery still applies its publish scope first, so a conversation outside every
//! registered folder stays local whatever this answers. A local spawn has no such scope (#184 needs
//! a spawned session to be attachable over the relay), so for a spawn rule 2 applies to any cwd.
//!
//! # What this is not
//!
//! Not the §C path-ownership index: there is no canonical directory identity here (no symlink or
//! 8.3 resolution; paths compare case-insensitively, separator-normalised, component-wise) and no
//! refusal of a second claim. It records which binding *added* a folder, which is the one fact the
//! daemon can observe today. The index file lives in the state directory, not in an account root,
//! because accounts have to be able to see each other's claims.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};

use crate::host::DefaultBinding;

/// `<state dir>/project-owners.json`.
#[must_use]
pub fn project_owners_path(state_dir: &Path) -> PathBuf {
    state_dir.join("project-owners.json")
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Owner {
    path: String,
    binding_id: String,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct OwnersFile {
    #[serde(default)]
    owners: Vec<Owner>,
}

/// Which binding added each registered folder. See the module docs.
#[derive(Debug)]
pub struct ProjectOwners {
    path: PathBuf,
    owners: RwLock<Vec<Owner>>,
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
        }
    }

    /// Record that `binding_id` added the folder at `path`, replacing any earlier owner of the same
    /// folder. A write failure is logged: the in-memory answer still holds for this process.
    pub fn record(&self, path: &str, binding_id: &str) {
        let mut owners = self.owners.write().expect("project owners poisoned");
        owners.retain(|owner| !same_folder(&owner.path, path));
        owners.push(Owner {
            path: path.to_owned(),
            binding_id: binding_id.to_owned(),
        });
        self.persist(&owners);
    }

    /// Forget the owner of the folder at `path`, if it had one.
    pub fn forget(&self, path: &str) {
        let mut owners = self.owners.write().expect("project owners poisoned");
        let before = owners.len();
        owners.retain(|owner| !same_folder(&owner.path, path));
        if owners.len() != before {
            self.persist(&owners);
        }
    }

    /// The binding that added the innermost recorded folder containing `cwd`.
    #[must_use]
    pub fn owner_of(&self, cwd: &str) -> Option<String> {
        self.owners
            .read()
            .expect("project owners poisoned")
            .iter()
            .filter(|owner| crate::mirror::within(&owner.path, cwd))
            .max_by_key(|owner| components(&owner.path))
            .map(|owner| owner.binding_id.clone())
    }

    fn persist(&self, owners: &[Owner]) {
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

fn components(path: &str) -> usize {
    path.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty())
        .count()
}

fn same_folder(a: &str, b: &str) -> bool {
    crate::mirror::within(a, b) && crate::mirror::within(b, a)
}

/// `(binding_id, account_id)` for every binding this machine is enrolled with.
pub type BindingAccounts = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// The bindings on disk, as `BindingUplinks::reconcile` reads them.
///
/// **From disk, not from the live uplink map**, because mirror discovery's boot sweep runs before
/// the uplinks reconcile: asking the map then would see no bindings and leave every conversation
/// the sweep adopts unpublished for the life of the daemon -- discovery decides a binding once.
#[must_use]
pub fn bindings_on_disk(config_dir: PathBuf) -> BindingAccounts {
    Arc::new(move || {
        crate::paths::read_bindings(&config_dir)
            .into_iter()
            .map(|binding| (binding.binding_id, binding.account_id))
            .collect()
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

    /// The default binding, but only while every enrolled binding belongs to one account.
    #[must_use]
    pub fn unambiguous_default(&self) -> Option<String> {
        self.unambiguous_default_of(&(self.bindings)())
    }

    fn unambiguous_default_of(&self, enrolled: &[(String, String)]) -> Option<String> {
        let (_, first_account) = enrolled.first()?;
        if enrolled
            .iter()
            .all(|(_, account_id)| account_id == first_account)
        {
            self.default_binding.get()
        } else {
            None
        }
    }

    /// [`Self::route`] as mirror discovery takes it.
    #[must_use]
    pub fn mirror_route(self: &Arc<Self>) -> cadre_daemon_support::mirror::MirrorRoute {
        let this = Arc::clone(self);
        Arc::new(move |cwd: &str| this.route(cwd))
    }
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
        assert_eq!(route.route("c:\\Work\\bob-repo").as_deref(), Some("b-bob"));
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

    #[test]
    fn forgetting_a_folder_returns_it_to_rule_two() {
        let dir = temp_dir("forget");
        let owners = Arc::new(ProjectOwners::load(&dir));
        owners.record("C:/work/repo", "b-bob");
        owners.forget("C:/Work/Repo/");
        assert_eq!(owners.owner_of("C:/work/repo"), None);
        assert_eq!(ProjectOwners::load(&dir).owner_of("C:/work/repo"), None);
    }
}
