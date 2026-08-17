//! `projects/worktree-manager.ts` — creating, listing, removing and merging isolated checkouts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{ProjectInfo, WorktreeInfo};
use cadre_vcs::{
    CreateWorktreeParams, MergeParams, MergeResult, ProviderWorktree, RemoveWorktreeParams,
    VcsProvider,
};

use super::{Clock, IdFactory, ProjectError};

pub struct WorktreeManager {
    provider: Arc<dyn VcsProvider>,
    worktree_root: PathBuf,
    new_id: IdFactory,
    now: Clock,
    /// Worktree ids are minted here and remembered by path, so a `list` after a `create` reports
    /// the same id the create did. Keyed by the *normalised* path, because git reports
    /// `C:/repo/wt` where the create asked for `C:\repo\wt`.
    ids_by_path: Mutex<HashMap<String, String>>,
}

impl WorktreeManager {
    #[must_use]
    pub fn new(
        provider: Arc<dyn VcsProvider>,
        worktree_root: Option<PathBuf>,
        new_id: IdFactory,
        now: Clock,
    ) -> Self {
        Self {
            provider,
            worktree_root: worktree_root
                .unwrap_or_else(|| crate::home::home_dir().join(".cadre").join("worktrees")),
            new_id,
            now,
            ids_by_path: Mutex::new(HashMap::new()),
        }
    }

    /// # Errors
    /// When the provider cannot list checkouts or report status for one.
    pub async fn list(&self, project: &ProjectInfo) -> Result<Vec<WorktreeInfo>, ProjectError> {
        let worktrees = self
            .provider
            .list_worktrees(Path::new(&project.path), project.vcs.config.as_ref())
            .await?;
        // `Promise.all` over the per-worktree `status()` calls. Each one is a subprocess, so
        // running them concurrently is the difference between one `git status` and N of them
        // serialised — the same argument `cadre-fs` records for its pipelined `stat`s.
        let statuses = futures::future::join_all(
            worktrees
                .iter()
                .map(|worktree| self.to_worktree_info(project, worktree)),
        )
        .await;
        statuses.into_iter().collect()
    }

    /// # Errors
    /// When the provider cannot create the checkout, or cannot report its status afterwards.
    pub async fn create(
        &self,
        project: &ProjectInfo,
        git_ref: &str,
        base: Option<&str>,
    ) -> Result<WorktreeInfo, ProjectError> {
        let dest = self.worktree_root.join(&project.name).join(slug(git_ref));
        let worktree = self
            .provider
            .add_worktree(&CreateWorktreeParams {
                project_path: PathBuf::from(&project.path),
                git_ref: git_ref.to_string(),
                base: base.map(str::to_string),
                dest,
                config: project.vcs.config.clone(),
            })
            .await?;
        self.to_worktree_info(project, &worktree).await
    }

    /// # Errors
    /// When the worktree is unknown, is the primary one, or the provider refuses to remove it.
    pub async fn remove(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
        delete_ref: bool,
    ) -> Result<WorktreeInfo, ProjectError> {
        let worktree = self.find(project, worktree_id).await?;
        // Two checks rather than one, and both are needed: `isPrimary` is what the provider says,
        // and the path comparison catches a provider that mislabels the checkout the project
        // itself lives in. Removing that would delete the user's repository.
        if worktree.is_primary || normalise(&worktree.path) == normalise(&project.path) {
            return Err(ProjectError::Refused(
                "cannot remove primary worktree".into(),
            ));
        }
        self.provider
            .remove_worktree(&RemoveWorktreeParams {
                project_path: PathBuf::from(&project.path),
                worktree_path: PathBuf::from(&worktree.path),
                git_ref: worktree.r#ref.clone(),
                delete_ref,
                config: project.vcs.config.clone(),
            })
            .await?;
        self.ids_by_path
            .lock()
            .expect("worktree ids")
            .remove(&normalise(&worktree.path));
        Ok(worktree)
    }

    /// # Errors
    /// When the worktree is unknown or the provider cannot run the merge. A merge that *conflicts*
    /// is a successful call returning a non-`ok` [`MergeResult`], not an error.
    pub async fn merge(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
        into: Option<&str>,
    ) -> Result<(WorktreeInfo, MergeResult), ProjectError> {
        let worktree = self.find(project, worktree_id).await?;
        let result = self
            .provider
            .merge(&MergeParams {
                project_path: PathBuf::from(&project.path),
                worktree_path: PathBuf::from(&worktree.path),
                git_ref: worktree.r#ref.clone(),
                into: into
                    .map(str::to_string)
                    .or_else(|| project.default_ref.clone())
                    .unwrap_or_else(|| "main".into()),
                config: project.vcs.config.clone(),
            })
            .await?;
        Ok((worktree, result))
    }

    async fn find(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
    ) -> Result<WorktreeInfo, ProjectError> {
        self.list(project)
            .await?
            .into_iter()
            .find(|candidate| candidate.worktree_id == worktree_id)
            .ok_or_else(|| ProjectError::Unknown(format!("unknown worktree {worktree_id}")))
    }

    async fn to_worktree_info(
        &self,
        project: &ProjectInfo,
        worktree: &ProviderWorktree,
    ) -> Result<WorktreeInfo, ProjectError> {
        let path = worktree.path.display().to_string();
        Ok(WorktreeInfo {
            worktree_id: self.id_for_path(&path),
            project_id: project.project_id.clone(),
            r#ref: worktree.git_ref.clone(),
            path,
            is_primary: worktree.is_primary,
            status: self
                .provider
                .status(
                    &worktree.path,
                    project.default_ref.as_deref(),
                    project.vcs.config.as_ref(),
                )
                .await?,
            last_activity_at: (self.now)(),
        })
    }

    fn id_for_path(&self, path: &str) -> String {
        let key = normalise(path);
        let mut ids = self.ids_by_path.lock().expect("worktree ids");
        ids.entry(key).or_insert_with(|| (self.new_id)()).clone()
    }
}

/// A ref, reduced to something safe to use as a directory name.
///
/// `feat/x` becomes `feat-x`. Everything outside `[A-Za-z0-9._-]` collapses to a single dash, and
/// a ref that reduces to nothing (`///`) becomes `"worktree"` rather than an empty path segment.
///
/// # Leading dots are stripped, and that is the containment property
///
/// `.` is in the allowed set because `release/1.2.3` has to survive, and the consequence used to be
/// that `.` and `..` survived *whole*: `slug("..")` was `".."`, so the `dest` computed in
/// [`WorktreeManager::create`] resolved to the parent of the directory it claims to be under. That
/// was safe only because the layer below refused first — git rejects both as ref names and
/// `NoneProvider` creates no worktrees at all — which is containment enforced by somebody else.
/// Trimming the *leading* run of `.` and `-` (as the TypeScript this is ported from ended up doing)
/// makes it a property of this function: nothing it returns can name an ancestor. Trailing dots are
/// left alone; they cannot traverse, and stripping them would rewrite `v1.` for no gain.
#[must_use]
pub fn slug(git_ref: &str) -> String {
    let mut out = String::with_capacity(git_ref.len());
    let mut in_run = false;
    for ch in git_ref.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_start_matches(['.', '-']).trim_end_matches('-');
    if trimmed.is_empty() {
        "worktree".to_string()
    } else {
        trimmed.to_string()
    }
}

/// `path.normalize` for the purpose of comparing two spellings of one checkout.
///
/// `cadre-vcs::path::normalize` is the daemon's canonical implementation and this defers to it,
/// rather than growing a second answer to the same question in a second crate.
fn normalise(path: &str) -> String {
    cadre_vcs::path::normalize(Path::new(path))
        .display()
        .to_string()
}
