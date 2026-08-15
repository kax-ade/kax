//! The "this project is not under version control" provider — `none-provider.ts`.
//!
//! Claims every path (it is the registry's fallback, never consulted during detection), reports
//! a permanently clean status, and errors on anything that would need a VCS. The error text is
//! the TypeScript's verbatim, because the daemon surfaces it to the user.

use std::path::Path;

use cadre_protocol::generated::{
    FileStatusEntry, VcsCapabilities, VcsHealth, VcsIsolation, WorktreeState, WorktreeStatus,
};
use serde_json::Value;

use crate::error::{Result, VcsError};
use crate::provider::{
    CreateWorktreeParams, DetectResult, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};

const NO_VCS_OPERATIONS: &str = "none provider has no VCS operations";

static NONE_CAPABILITIES: VcsCapabilities = VcsCapabilities {
    isolation: VcsIsolation::None,
    branches: false,
    ahead_behind: false,
    merge: false,
    file_status: false,
    stage: false,
    needs_connection: false,
};

fn unsupported<T>(operation: &'static str) -> Result<T> {
    Err(VcsError::Unsupported {
        operation,
        reason: NO_VCS_OPERATIONS,
    })
}

#[derive(Clone, Copy, Debug, Default)]
pub struct NoneProvider;

#[async_trait::async_trait]
impl VcsProvider for NoneProvider {
    fn kind(&self) -> &'static str {
        "none"
    }

    fn ref_kind(&self) -> &'static str {
        "none"
    }

    fn capabilities(&self) -> &'static VcsCapabilities {
        &NONE_CAPABILITIES
    }

    async fn detect_root(&self, path: &Path) -> Result<Option<DetectResult>> {
        Ok(Some(DetectResult::at(path)))
    }

    async fn default_ref(&self, _project_path: &Path, _config: Option<&Value>) -> Result<String> {
        unsupported("default ref")
    }

    async fn health(&self, _project_path: &Path, _config: Option<&Value>) -> Result<VcsHealth> {
        Ok(VcsHealth::Ok)
    }

    async fn list_worktrees(
        &self,
        _project_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<ProviderWorktree>> {
        Ok(Vec::new())
    }

    async fn add_worktree(&self, _params: &CreateWorktreeParams) -> Result<ProviderWorktree> {
        unsupported("add worktree")
    }

    async fn remove_worktree(&self, _params: &RemoveWorktreeParams) -> Result<()> {
        unsupported("remove worktree")
    }

    async fn status(
        &self,
        _worktree_path: &Path,
        _base: Option<&str>,
        _config: Option<&Value>,
    ) -> Result<WorktreeStatus> {
        Ok(WorktreeStatus {
            state: WorktreeState::Clean,
            changed_files: 0,
            ahead: None,
            behind: None,
            summary: None,
        })
    }

    async fn file_statuses(
        &self,
        _worktree_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<FileStatusEntry>> {
        Ok(Vec::new())
    }

    async fn merge(&self, _params: &MergeParams) -> Result<MergeResult> {
        unsupported("merge")
    }

    async fn current_ref(&self, _worktree_path: &Path, _config: Option<&Value>) -> Result<String> {
        unsupported("current ref")
    }
}
