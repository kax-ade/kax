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
}

impl ProjectRegistry {
    #[must_use]
    pub fn new(vcs: Arc<VcsRegistry>, store: Arc<dyn ProjectStore>, new_id: IdFactory) -> Self {
        Self {
            vcs,
            store,
            new_id,
            projects: Mutex::new(Vec::new()),
        }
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
    /// # Errors
    /// When detection fails outright (no provider claimed it *and* `none` is unregistered), when
    /// the provider cannot report health or a default ref, or when the store cannot be written.
    pub async fn add(&self, machine_id: &str, path: &str) -> Result<ProjectInfo, ProjectError> {
        let detection = self.vcs.detect(std::path::Path::new(path)).await?;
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

        self.projects
            .lock()
            .expect("projects")
            .push(project.clone());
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
