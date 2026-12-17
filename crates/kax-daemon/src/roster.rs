//! Public rosters are scoped to registered folders. Keep the internal inventory intact for
//! discovery, recovery, and explicit commands addressing a known session.
use crate::manager::{Deps, SessionManager};
use kax_protocol::generated::ProjectListResultImportableFoldersItem as Folder;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

pub(crate) struct Scope(Option<Vec<(PathBuf, String)>>);

fn key(path: &str) -> Option<PathBuf> {
    // No filesystem calls under the session lock. Reject ambiguous or relative transcript paths.
    #[cfg(windows)]
    let normalized = crate::reattach::lexical_key(path);
    #[cfg(windows)]
    let path = normalized.as_str();
    let path = Path::new(path);
    if !path.has_root() || path.components().any(|c| c == Component::ParentDir) {
        return None;
    }
    Some(path.to_owned())
}

impl Deps {
    pub(crate) fn roster_scope(&self) -> Scope {
        Scope(self.registered_folders.as_ref().map(|snapshot| {
            snapshot()
                .into_iter()
                .filter_map(|(root, id)| Some((key(&root)?, id)))
                .collect()
        }))
    }
}

impl Scope {
    pub(crate) fn contains(&self, cwd: &str) -> bool {
        self.0.is_none() || self.project(cwd).is_some()
    }

    pub(crate) fn project(&self, cwd: &str) -> Option<&str> {
        let roots = self.0.as_ref()?;
        let path = key(cwd)?;
        roots
            .iter()
            .filter(|(root, _)| path.starts_with(root))
            .max_by_key(|(root, _)| root.components().count())
            .map(|(_, id)| id.as_str())
    }
}

impl SessionManager {
    /// When true, discovery indexes must not add sessions absent from the public roster.
    /// An empty registry is still a scope: no transcript is visible yet.
    #[must_use]
    pub fn requires_registered_folders(&self) -> bool {
        self.inner.deps.registered_folders.is_some()
    }

    /// Only folder aggregates cross the local project.list boundary. Never materialize a mirror
    /// or derive a title, occupant or liveness state just to populate the import picker.
    #[must_use]
    pub fn importable_folders(&self) -> Vec<Folder> {
        let scope = self.inner.deps.roster_scope();
        let mut folders = HashMap::<PathBuf, Folder>::new();
        self.inner.with_state(|state| {
            for s in state.summaries.values() {
                if s.parent_session_id.is_some()
                    || (s.automated == Some(true) && s.tracked != Some(true))
                    || scope.contains(&s.cwd)
                {
                    continue;
                }
                // Registration resolves Git subdirectories and linked worktrees to
                // their main checkout. Aggregate by that same root, without
                // widening session visibility: that still requires a registered
                // cwd or a known worktree. Validate the original path first.
                let Some(cwd) = key(&s.cwd) else { continue };
                let (folder_path, path) = if let Some(repo) = s.repo_root.as_deref() {
                    let Some(path) = key(repo) else { continue };
                    if scope.contains(repo) {
                        continue;
                    }
                    (repo, path)
                } else {
                    (s.cwd.as_str(), cwd)
                };
                // Even a filesystem root needs a label so the picker can explain
                // why the normal folder vetting rules refuse it.
                let name = Path::new(folder_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(folder_path);
                let folder = folders.entry(path).or_insert_with(|| Folder {
                    machine_id: s.machine_id.clone(),
                    path: folder_path.to_owned(),
                    name: name.to_owned(),
                    session_count: 0,
                    last_active_at: String::new(),
                });
                folder.session_count += 1;
                let at = s.modified_at.as_ref().unwrap_or(&s.started_at);
                if at > &folder.last_active_at {
                    folder.last_active_at.clone_from(at);
                }
            }
        });
        let mut folders: Vec<_> = folders.into_values().collect();
        folders.sort_by(|a, b| {
            b.last_active_at
                .cmp(&a.last_active_at)
                .then(a.path.cmp(&b.path))
        });
        folders
    }
}
