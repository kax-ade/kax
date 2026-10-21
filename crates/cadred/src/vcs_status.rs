//! `vcs.status`: every changed file under one checkout root (owner, 2026-10-21).
//!
//! The answer comes from the VCS **plugin** that claims the root's kind (`cadre.vcsStatusProvider@1`,
//! see [`crate::plugins::vcs_status`]), and from the daemon's built-in provider only when no plugin
//! does. The root's kind is detected the way a project's is ([`VcsRegistry::detect`]); a root no
//! built-in provider recognises -- a Perforce workspace, since this daemon's registry is git and none
//! -- is offered to every plugin kind in turn, and the plugin decides whether it `applies`.
//!
//! **Who may ask.** The local owner may ask about any root. A relay principal -- the owner on another
//! device included, as `fs` contains it -- may ask only about a registered project or worktree root,
//! or a live session's folder, or a folder inside one of those: the roots `fs` grants, and what
//! `worktree.status` already broadcasts. Containment is decided on the **canonical** path, both
//! sides resolved through `..` and symlinks, and the canonical path is what is then read: a string
//! prefix would let `/work/project/../../private` or a symlink inside a root reach anywhere.

use std::path::PathBuf;
use std::sync::Arc;

use cadre_daemon_support::projects::ProjectManager;
use cadre_protocol::generated::{FileEntryStatus, VcsStatusRequest, VcsStatusResult};
use cadre_vcs::VcsRegistry;

pub struct VcsStatusReader {
    vcs: Arc<VcsRegistry>,
    projects: Arc<ProjectManager>,
}

impl std::fmt::Debug for VcsStatusReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VcsStatusReader").finish_non_exhaustive()
    }
}

impl VcsStatusReader {
    #[must_use]
    pub fn new(vcs: Arc<VcsRegistry>, projects: Arc<ProjectManager>) -> Self {
        Self { vcs, projects }
    }

    /// `root`, canonicalized, when it is a registered project or worktree root, one of
    /// `session_roots`, or lies inside one of those -- all compared canonically, by whole path
    /// components. `None` for anything else, including a root that does not exist.
    #[must_use]
    pub fn contained(&self, root: &str, session_roots: &[String]) -> Option<PathBuf> {
        let wanted = std::fs::canonicalize(root).ok()?;
        let projects = self.projects.list_projects().into_iter().map(|p| p.path);
        let worktrees = self.projects.known_worktrees().into_iter().map(|w| w.path);
        let inside = projects
            .chain(worktrees)
            .chain(session_roots.iter().cloned())
            .filter(|granted| !granted.is_empty())
            .filter_map(|granted| std::fs::canonicalize(granted).ok())
            .any(|granted| wanted.starts_with(&granted));
        inside.then_some(wanted)
    }

    pub async fn status(&self, request: &VcsStatusRequest) -> VcsStatusResult {
        let root = PathBuf::from(&request.root);
        let ignored = request.ignored.unwrap_or(false);
        let source = self.projects.file_status_source();
        let detected = self.vcs.detect(&root).await.ok();
        let kind = detected
            .as_ref()
            .map_or_else(|| "none".to_owned(), |d| d.provider.kind().to_owned());

        // The plugin for the detected kind first; for a root nothing built in recognises, every
        // plugin kind in turn.
        let candidates: Vec<String> = match (&source, kind.as_str()) {
            (Some(source), "none") => source.claimed_kinds(),
            _ => vec![kind.clone()],
        };
        if let Some(source) = &source {
            for candidate in &candidates {
                match source.file_statuses(candidate, &root, ignored).await {
                    Some(Ok(files)) => return answer(request, candidate, true, files, None),
                    Some(Err(error)) => {
                        return answer(request, candidate, true, Vec::new(), Some(error))
                    }
                    None => {}
                }
            }
        }
        // No plugin answered: the built-in provider, when one recognised the root.
        if let Some(detected) = detected {
            if detected.provider.kind() != "none" && detected.provider.capabilities().file_status {
                return match detected.provider.file_statuses(&root, None).await {
                    Ok(files) => answer(request, &kind, true, files, None),
                    Err(err) => answer(request, &kind, true, Vec::new(), Some(err.to_string())),
                };
            }
        }
        answer(request, "none", false, Vec::new(), None)
    }

    /// The reply for a caller refused before anything was read.
    #[must_use]
    pub fn refusal(request: &VcsStatusRequest, reason: &str) -> VcsStatusResult {
        answer(request, "none", false, Vec::new(), Some(reason.to_owned()))
    }
}

fn answer(
    request: &VcsStatusRequest,
    kind: &str,
    available: bool,
    files: Vec<cadre_protocol::generated::FileStatusEntry>,
    error: Option<String>,
) -> VcsStatusResult {
    VcsStatusResult {
        r#type: VcsStatusResult::TYPE.to_string(),
        request_id: request.request_id.clone(),
        root: request.root.clone(),
        kind: kind.to_owned(),
        available,
        // Clean files carry no colour and no information; a provider that lists them is trimmed here.
        files: files
            .into_iter()
            .filter(|f| f.status != FileEntryStatus::Clean)
            .collect(),
        error,
    }
}

/// The `vcs.status` command, if this is one.
#[must_use]
pub fn command(command: &cadre_protocol::generated::ClientCommand) -> Option<&VcsStatusRequest> {
    match command {
        cadre_protocol::generated::ClientCommand::VcsStatusRequest(request) => Some(request),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::VcsStatusReader;
    use std::sync::Arc;

    fn reader() -> VcsStatusReader {
        let vcs = Arc::new(cadre_vcs::VcsRegistry::new());
        let projects = Arc::new(cadre_daemon_support::projects::ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::clone(&vcs),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    std::env::temp_dir().join(format!(
                        "cadre-vcs-status-{}.json",
                        uuid::Uuid::new_v4().simple()
                    )),
                )),
                worktree_root: None,
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ));
        VcsStatusReader::new(vcs, projects)
    }

    /// Codex review, P1: containment is canonical, so neither `..` nor a symlink leaves the root.
    #[test]
    fn a_root_is_contained_only_canonically() {
        let scratch = tempfile::tempdir().expect("scratch");
        let granted = scratch.path().join("project");
        let private = scratch.path().join("private");
        std::fs::create_dir_all(granted.join("src")).expect("project");
        std::fs::create_dir_all(&private).expect("private");
        let granted_str = granted.to_string_lossy().into_owned();
        let roots = [granted_str.clone()];
        let reader = reader();

        assert!(reader.contained(&granted_str, &roots).is_some());
        assert!(reader
            .contained(&granted.join("src").to_string_lossy(), &roots)
            .is_some());
        // `..` that climbs out.
        let climbing = format!("{granted_str}/../private");
        assert_eq!(reader.contained(&climbing, &roots), None);
        // A sibling that merely shares the prefix.
        let sibling = scratch.path().join("project-other");
        std::fs::create_dir_all(&sibling).expect("sibling");
        assert_eq!(reader.contained(&sibling.to_string_lossy(), &roots), None);
        // A symlink inside the root that points outside it.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&private, granted.join("link")).expect("link");
            assert_eq!(
                reader.contained(&granted.join("link").to_string_lossy(), &roots),
                None
            );
        }
        // A root that does not exist.
        assert_eq!(
            reader.contained(&granted.join("missing").to_string_lossy(), &roots),
            None
        );
    }
}
