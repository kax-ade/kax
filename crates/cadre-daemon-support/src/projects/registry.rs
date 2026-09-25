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
        let loaded = self.store.load().await?;
        *self.projects.lock().expect("projects") = loaded;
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
        // Checked on what was asked for *and* on what detection resolved it to: a subfolder of a
        // repository whose root is the home directory (a dotfiles checkout) resolves to that root.
        self.refuse_over_broad(std::path::Path::new(path))?;
        let detection = self.vcs.detect(std::path::Path::new(path)).await?;
        let provider = detection.provider;
        let detect = detection.detect;
        let config = detect.config.clone();
        if let Err(ProjectError::Refused(message)) = self.refuse_over_broad(&detect.root) {
            // Say *why* a folder the user did not name is being judged: it is inside a repository
            // or workspace rooted there (a dotfiles checkout at home, a Perforce client root).
            return Err(ProjectError::Refused(format!(
                "{path} is inside a repository or workspace rooted at {}. {message}",
                detect.root.display()
            )));
        }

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
        let already = {
            let mut projects = self.projects.lock().expect("projects");
            let held = projects
                .iter()
                .find(|existing| {
                    existing.machine_id == project.machine_id
                        && cadre_vcs::path::paths_equal(&existing.path, &project.path)
                })
                .cloned();
            if held.is_none() {
                projects.push(project.clone());
            }
            held
        };
        // Returned rather than refused: "add the folder I am already working in" is a request that
        // has been satisfied, and the caller wants the project it names. Nothing changed, so nothing
        // is persisted.
        if let Some(held) = already {
            return Ok(held);
        }
        self.persist().await?;
        Ok(project)
    }

    /// # Errors
    /// When the store cannot be written.
    pub async fn remove(&self, project_id: &str) -> Result<(), ProjectError> {
        self.projects
            .lock()
            .expect("projects")
            .retain(|project| project.project_id != project_id);
        self.persist().await?;
        Ok(())
    }

    async fn persist(&self) -> Result<(), StoreError> {
        let snapshot = self.list();
        self.store.save(&snapshot).await
    }
}
