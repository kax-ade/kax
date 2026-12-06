//! `projects/project-registry.ts` — the list of repositories this daemon knows.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{ProjectInfo, VcsDescriptor};
use cadre_vcs::VcsRegistry;

use super::store::{ProjectStore, StoreError};
use super::{IdFactory, ProjectError};

pub struct ProjectRegistry {
    vcs: Arc<VcsRegistry>,
    store: Arc<dyn ProjectStore>,
    new_id: IdFactory,
    projects: Mutex<Vec<ProjectInfo>>,
    /// The home directory [`super::root_guard`] measures "too broad" against. The real one unless
    /// a test injects its own with [`Self::with_home`].
    home: std::path::PathBuf,
}

impl ProjectRegistry {
    #[must_use]
    pub fn new(vcs: Arc<VcsRegistry>, store: Arc<dyn ProjectStore>, new_id: IdFactory) -> Self {
        Self {
            vcs,
            store,
            new_id,
            projects: Mutex::new(Vec::new()),
            home: crate::home::home_dir(),
        }
    }

    /// Measure over-broad roots against `home` instead of this user's real home directory.
    #[must_use]
    pub fn with_home(mut self, home: std::path::PathBuf) -> Self {
        self.home = home;
        self
    }

    /// # Errors
    /// When the store cannot be read, or holds something that is not a project list.
    pub async fn hydrate(&self) -> Result<(), StoreError> {
        let mut loaded = self.store.load().await?;
        let migrated = fold_linked_worktrees(&mut loaded, &self.home);
        *self.projects.lock().expect("projects") = loaded;
        if migrated {
            self.persist().await?;
        }
        Ok(())
    }

    #[must_use]
    pub fn list(&self) -> Vec<ProjectInfo> {
        self.projects.lock().expect("projects").clone()
    }

    fn refuse_over_broad(&self, root: &std::path::Path) -> Result<(), ProjectError> {
        match super::root_guard::over_broad_root(root, &self.home) {
            None => Ok(()),
            Some(what) => Err(ProjectError::Refused(format!(
                "{} is {what}, which is too broad to be a project: a project folder can be written \
                 anywhere inside. Choose the project's own folder instead.",
                root.display()
            ))),
        }
    }

    #[must_use]
    pub fn get(&self, project_id: &str) -> Option<ProjectInfo> {
        self.projects
            .lock()
            .expect("projects")
            .iter()
            .find(|project| project.project_id == project_id)
            .cloned()
    }

    /// Resolve exactly what `add_filed` will register, without changing the registry or disk.
    pub async fn inspect_root(
        &self,
        path: &str,
    ) -> Result<cadre_vcs::registry::VcsDetection, ProjectError> {
        // Checked on what was asked for *and* on what detection resolved it to: a subfolder of a
        // repository whose root is the home directory (a dotfiles checkout) resolves to that root.
        self.refuse_over_broad(std::path::Path::new(path))?;
        let resolved = cadre_vcs::repo_root::main_checkout_root(std::path::Path::new(path))
            .unwrap_or_else(|| std::path::PathBuf::from(path));
        let detection = self.vcs.detect(&resolved).await?;
        let detect = &detection.detect;
        if let Err(ProjectError::Refused(message)) = self.refuse_over_broad(&detect.root) {
            // Say *why* a folder the user did not name is being judged: it is inside a repository
            // or workspace rooted there (a dotfiles checkout at home, a Perforce client root).
            return Err(ProjectError::Refused(format!(
                "{path} is inside a repository or workspace rooted at {}. {message}",
                detect.root.display()
            )));
        }
        Ok(detection)
    }

    /// Detect what kind of repository `path` is, register it, and persist.
    ///
    /// **Idempotent per folder.** A folder already registered on this machine is returned as it
    /// stands rather than registered a second time, which is where the one-folder-one-project rule
    /// actually lives. This daemon is the only writer of its own registry -- `daemon.lock` is a
    /// one-daemon-per-state-dir guard -- so enforcing it here needs no coordination and admits no
    /// race, where the same rule applied in a client is only as good as that client's last snapshot
    /// and two of them both see "free".
    ///
    /// **Scoped to this machine**, because the same absolute path on another box is a different
    /// folder and must stay registrable there.
    ///
    /// # Errors
    /// When detection fails outright (no provider claimed it *and* `none` is unregistered), when
    /// the provider cannot report health or a default ref, or when the store cannot be written.
    /// [`ProjectError::Refused`] when the folder — or the repository root it resolves to — is a
    /// file-system root, the home directory or above it, or a system directory (#878).
    pub async fn add(&self, machine_id: &str, path: &str) -> Result<ProjectInfo, ProjectError> {
        Ok(self.add_filed(machine_id, path, None).await?.project)
    }

    /// [`Self::add`], and file the folder under `parent` -- the local workspace's "add folder to
    /// project" (#914).
    ///
    /// **A local project is a root folder and the folders filed under it**, one level deep, and this
    /// registry is its single writer, so "one folder, one project" holds by construction: a folder
    /// has one `parentProjectId` or none. Filing a folder another project holds therefore *moves*
    /// it, and what that leaves behind is decided here:
    ///
    /// - the folder was its project's only folder: that project is gone, because a project with no
    ///   folder of its own is not listed anywhere -- the "delete the emptied project" rule;
    /// - it was the root of a project that still has other folders: the first of those becomes the
    ///   root and the rest are re-filed under it, so **a project that still has folders is never
    ///   deleted**. Those re-filed folders are returned in [`AddOutcome::changed`].
    ///
    /// `parent` is resolved to *its* root first, so filing under a folder that is itself filed
    /// somewhere files under that folder's project. `None` leaves an existing folder's filing as it
    /// is: the idempotent re-add a spawn performs must never un-file anything.
    ///
    /// **A linked worktree registers its repository.** The path is resolved to the root of the main
    /// checkout (`.git` file -> `gitdir:` -> `commondir`) before detection, exactly as a
    /// subdirectory already resolved to its repository root: `git rev-parse --show-toplevel`
    /// answers a worktree's *own* root, which is how a spawn in a worktree used to mint a project of
    /// its own and split the repository in two.
    ///
    /// # Errors
    /// As [`Self::add`], and [`ProjectError::Unknown`] when `parent` names no project on this
    /// machine.
    pub async fn add_filed(
        &self,
        machine_id: &str,
        path: &str,
        parent: Option<&str>,
    ) -> Result<AddOutcome, ProjectError> {
        let detection = self.inspect_root(path).await?;
        let provider = detection.provider;
        let detect = detection.detect;
        let config = detect.config.clone();

        // `detect.defaultRef ?? (capabilities.branches ? await provider.defaultRef(...) : undefined)`
        // — a provider that has no branches is never asked for one, which is what keeps `none`
        // from having to invent an answer.
        let default_ref = match detect.default_ref.clone() {
            Some(git_ref) => Some(git_ref),
            None if provider.capabilities().branches => {
                Some(provider.default_ref(&detect.root, config.as_ref()).await?)
            }
            None => None,
        };

        let project = ProjectInfo {
            // A new folder is its own project until something files it elsewhere.
            parent_project_id: None,
            project_id: (self.new_id)(),
            machine_id: machine_id.to_string(),
            // `basename(root) || root` — a root that is a drive or filesystem root has no
            // basename, and a nameless project is unusable in the roster.
            name: detect
                .root
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| !name.is_empty())
                .map_or_else(|| detect.root.display().to_string(), str::to_string),
            path: detect.root.display().to_string(),
            vcs: VcsDescriptor {
                kind: provider.kind().to_string(),
                capabilities: provider.capabilities().clone(),
                ref_kind: provider.ref_kind().to_string(),
                config: config.clone(),
            },
            default_ref,
            health: provider.health(&detect.root, config.as_ref()).await?,
        };

        /*
            The check and the insert are one critical section, deliberately.

            Everything above this point awaits -- detection, the default ref, the health probe -- so a
            check placed before them could be passed by two concurrent `project.add`s before either
            reached the insert, and the duplicate would be back. Held across the search and the push,
            with no `await` between them, there is no interleaving for a second command to use.

            `paths_equal` compares lexically and case-sensitively. That is enough here because both
            sides are a `detect.root` from the same provider on the same filesystem -- the canonical
            repo root, not what the caller typed -- so the same folder yields the same string, and two
            sub-paths of one repository already collapse to one root before they get here.
        */
        let (outcome, dirty) = {
            let mut projects = self.projects.lock().expect("projects");
            // Resolved before anything is inserted, so an unknown parent refuses the whole add
            // rather than leaving a half-done registration behind.
            let root = match parent {
                None => None,
                Some(parent) => Some(root_of(&projects, machine_id, parent).ok_or_else(|| {
                    ProjectError::Unknown(format!("no project {parent} on machine {machine_id}"))
                })?),
            };
            let held = projects.iter().position(|existing| {
                existing.machine_id == project.machine_id
                    && canonical_paths_equal(&existing.path, &project.path)
            });
            // Returned rather than refused: "add the folder I am already working in" is a request
            // that has been satisfied, and the caller wants the project it names.
            let (index, mut dirty) = match held {
                Some(index) => (index, false),
                None => {
                    projects.push(project);
                    (projects.len() - 1, true)
                }
            };
            let mut changed = Vec::new();
            if let Some(root) = root {
                let id = projects[index].project_id.clone();
                if root != id && projects[index].parent_project_id.as_deref() != Some(root.as_str())
                {
                    changed = promote_children(&mut projects, &id);
                    projects[index].parent_project_id = Some(root);
                    dirty = true;
                }
            }
            (
                AddOutcome {
                    project: projects[index].clone(),
                    changed,
                },
                dirty,
            )
        };
        if dirty {
            self.persist().await?;
        }
        Ok(outcome)
    }

    /// # Errors
    /// When the store cannot be written.
    ///
    /// Returns the folders whose filing changed: removing the root of a project that still has other
    /// folders promotes the first of them, as [`Self::add_filed`] does, so the project survives.
    pub async fn remove(&self, project_id: &str) -> Result<Vec<ProjectInfo>, ProjectError> {
        let changed = {
            let mut projects = self.projects.lock().expect("projects");
            let changed = promote_children(&mut projects, project_id);
            projects.retain(|project| project.project_id != project_id);
            changed
        };
        self.persist().await?;
        Ok(changed)
    }

    async fn persist(&self) -> Result<(), StoreError> {
        let snapshot = self.list();
        self.store.save(&snapshot).await
    }
}

/// What [`ProjectRegistry::add_filed`] did: the folder, and every *other* folder whose filing it had
/// to change to keep a project alive.
#[derive(Debug, Clone)]
pub struct AddOutcome {
    pub project: ProjectInfo,
    pub changed: Vec<ProjectInfo>,
}

/// The project `project_id` belongs to: itself when it is filed nowhere (or under a project that no
/// longer exists), else the project it is filed under. `None` when no such project is on `machine_id`.
fn root_of(projects: &[ProjectInfo], machine_id: &str, project_id: &str) -> Option<String> {
    let project = projects
        .iter()
        .find(|p| p.project_id == project_id && p.machine_id == machine_id)?;
    Some(
        project
            .parent_project_id
            .as_deref()
            .filter(|parent| projects.iter().any(|p| p.project_id == *parent))
            .unwrap_or(&project.project_id)
            .to_string(),
    )
}

/// `project_id` is leaving the root of its project: make the first folder filed under it the new
/// root and file the rest under that one, returning every folder that changed. Empty when nothing
/// was filed under it -- which is the case where the project simply ceases to exist.
fn promote_children(projects: &mut [ProjectInfo], project_id: &str) -> Vec<ProjectInfo> {
    let children: Vec<usize> = projects
        .iter()
        .enumerate()
        .filter(|(_, p)| p.parent_project_id.as_deref() == Some(project_id))
        .map(|(index, _)| index)
        .collect();
    let Some((&first, rest)) = children.split_first() else {
        return Vec::new();
    };
    let heir = projects[first].project_id.clone();
    projects[first].parent_project_id = None;
    for &index in rest {
        projects[index].parent_project_id = Some(heir.clone());
    }
    children
        .iter()
        .map(|&index| projects[index].clone())
        .collect()
}

/// **Regroup projects registered at a linked worktree** (#914), once, on load.
///
/// Before [`ProjectRegistry::add_filed`] resolved worktrees to their repository, a spawn in a
/// worktree registered the worktree itself, so one repository showed as two projects. Such a record
/// can no longer be created, so every one on disk is legacy and is folded into its repository:
///
/// - the repository is registered on the same machine: the worktree's record is dropped, and any
///   folder filed under it is re-filed under the repository's project -- nothing the user added is
///   lost, only the duplicate;
/// - it is not: the record is re-pointed at the repository's root, keeping its id, so it *becomes*
///   the repository's project.
///
/// Returns whether anything changed, so the caller persists only then.
fn fold_linked_worktrees(projects: &mut Vec<ProjectInfo>, home: &std::path::Path) -> bool {
    let mut changed = false;
    let mut index = 0;
    while index < projects.len() {
        let Some(main) = cadre_vcs::repo_root::linked_worktree_main_root(std::path::Path::new(
            &projects[index].path,
        )) else {
            index += 1;
            continue;
        };
        let machine = projects[index].machine_id.clone();
        let id = projects[index].project_id.clone();
        let repo = projects.iter().position(|p| {
            p.machine_id == machine
                && p.project_id != id
                && cadre_vcs::path::paths_equal(&p.path, &main)
        });
        match repo {
            Some(repo) => {
                let repo_id = projects[repo].project_id.clone();
                // The repository's project, unless that is the very record being dropped (the
                // repository was filed under its own worktree), in which case the repository becomes
                // the root itself.
                let target = root_of(projects, &machine, &repo_id)
                    .filter(|root| *root != id)
                    .unwrap_or(repo_id);
                for project in projects.iter_mut() {
                    if project.project_id == target {
                        project.parent_project_id = None;
                    } else if project.parent_project_id.as_deref() == Some(id.as_str()) {
                        project.parent_project_id = Some(target.clone());
                    }
                }
                projects.remove(index);
                changed = true;
            }
            // **Never onto a root `add` would refuse** (#878). A worktree of a dotfiles checkout rooted
            // at the home directory stays the worktree it was: re-pointing it would widen what the
            // machine lets a writer touch to the whole home directory, silently, on upgrade.
            None if super::root_guard::over_broad_root(&main, home).is_some() => {
                index += 1;
            }
            None => {
                let project = &mut projects[index];
                project.name = main
                    .file_name()
                    .and_then(|name| name.to_str())
                    .filter(|name| !name.is_empty())
                    .map_or_else(|| main.display().to_string(), str::to_string);
                project.path = main.display().to_string();
                changed = true;
                index += 1;
            }
        }
    }
    changed
}

/// Compare two project root paths using canonical filesystem identity when both exist on disk
/// (resolving symlinks, junctions, Windows 8.3 short names, and volume casing), falling back to
/// lexical path equality (#203 §C).
fn canonical_paths_equal(a: &str, b: &str) -> bool {
    if cadre_vcs::path::paths_equal(a, b) {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => {
            if cfg!(windows) {
                ca.to_string_lossy()
                    .eq_ignore_ascii_case(&cb.to_string_lossy())
            } else {
                ca == cb
            }
        }
        _ => false,
    }
}
