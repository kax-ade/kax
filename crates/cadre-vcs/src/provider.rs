//! The provider contract — `packages/daemon/src/vcs/provider.ts`.
//!
//! Two shape changes from the TypeScript, both forced and both worth stating:
//!
//! * **`Promise<T | null>` splits into `Result<Option<T>>`.** `detectRoot` returns `null` for
//!   "not my repo" *and* for "I could not run the tool" — see [`crate::error`] for how the
//!   second one arises. Here the two are different values, which is the point.
//! * **`config?: unknown` becomes `Option<&serde_json::Value>`.** The daemon stores whatever
//!   `detectRoot` stashed and hands it back untouched; Perforce reads `stream` out of it and
//!   nothing else ever looks inside.
//!
//! The capability accessors return `&'static VcsCapabilities` rather than a clone: every
//! implementation's capabilities are a compile-time constant (the TypeScript writes them as a
//! `satisfies` literal), and the conformance suite reads them on every case.

use std::path::{Path, PathBuf};

use cadre_protocol::generated::{FileStatusEntry, VcsCapabilities, VcsHealth, WorktreeStatus};
use serde_json::Value;

use crate::error::Result;

/// What `detectRoot` found.
#[derive(Clone, Debug, PartialEq)]
pub struct DetectResult {
    pub root: PathBuf,
    /// Provider-specific blob, round-tripped by the daemon. Perforce puts port/user/client/stream
    /// here; git puts nothing.
    pub config: Option<Value>,
    pub default_ref: Option<String>,
}

impl DetectResult {
    /// The `{ root }` case, which is what both `git` and `none` return.
    #[must_use]
    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            config: None,
            default_ref: None,
        }
    }
}

/// Parameters for creating an isolated checkout.
#[derive(Clone, Debug, PartialEq)]
pub struct CreateWorktreeParams {
    pub project_path: PathBuf,
    /// Branch (git) or stream (Perforce) to work on.
    pub git_ref: String,
    /// What to branch from when `git_ref` does not exist yet. `None` means `HEAD` for git.
    pub base: Option<String>,
    pub dest: PathBuf,
    pub config: Option<Value>,
}

/// Parameters for tearing one down.
#[derive(Clone, Debug, PartialEq)]
pub struct RemoveWorktreeParams {
    pub project_path: PathBuf,
    pub worktree_path: PathBuf,
    pub git_ref: String,
    /// Delete the branch/stream as well as the checkout.
    pub delete_ref: bool,
    /// Remove the checkout even though it holds uncommitted or untracked changes, which are lost.
    /// `false` lets the VCS refuse a dirty checkout, which is the non-destructive default (#1138).
    pub force: bool,
    pub config: Option<Value>,
}

/// Parameters for a merge.
#[derive(Clone, Debug, PartialEq)]
pub struct MergeParams {
    pub project_path: PathBuf,
    pub worktree_path: PathBuf,
    /// The ref being merged **from**.
    pub git_ref: String,
    /// The ref being merged **into**.
    pub into: String,
    pub config: Option<Value>,
}

/// The outcome of a merge.
///
/// `conflict` is a plain `bool` where the TypeScript has `conflict?: boolean`; `undefined` and
/// `false` are indistinguishable to every consumer, and the optionality only ever produced
/// `{ok: true}` vs `{ok: false, conflict: true}`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MergeResult {
    pub ok: bool,
    pub conflict: bool,
    pub message: Option<String>,
}

impl MergeResult {
    #[must_use]
    pub fn merged() -> Self {
        Self {
            ok: true,
            ..Self::default()
        }
    }

    #[must_use]
    pub fn conflicted(message: Option<String>) -> Self {
        Self {
            ok: false,
            conflict: true,
            message,
        }
    }

    #[must_use]
    pub fn failed(message: String) -> Self {
        Self {
            ok: false,
            conflict: false,
            message: Some(message),
        }
    }
}

/// One checkout a provider knows about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderWorktree {
    pub git_ref: String,
    pub path: PathBuf,
    pub is_primary: bool,
    /// The checkout's directory no longer exists, though the VCS still records it — git's
    /// `prunable` (#1138). A provider that cannot tell reports `false`.
    pub missing: bool,
}

/// What removing a checkout would lose, as far as the VCS can tell (#1385).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DiscardVerdict {
    /// Nothing: no uncommitted or untracked file, in the checkout or in any initialised submodule
    /// under it, and no commit that is not also on the base or on a remote.
    ///
    /// `needs_force` says the VCS will refuse a plain removal anyway — git refuses any worktree
    /// holding initialised submodules ("working trees containing submodules cannot be moved or
    /// removed") — so the caller that has just been told nothing is at risk has to pass `force`.
    Safe { needs_force: bool },
    /// Something would be lost, or the provider could not tell. The sentence says which.
    Keep(String),
}

/// What a version-control backend has to be able to do.
///
/// Object-safe on purpose: [`crate::VcsRegistry`] holds these as `Arc<dyn VcsProvider>` and
/// iterates them in registration order, exactly as the TypeScript array does.
#[async_trait::async_trait]
pub trait VcsProvider: Send + Sync {
    fn kind(&self) -> &'static str;
    fn ref_kind(&self) -> &'static str;
    fn capabilities(&self) -> &'static VcsCapabilities;

    /// `Ok(Some(_))` if `path` is (or is inside) a repo this provider owns, `Ok(None)` if it is
    /// not, `Err` if the provider could not find out.
    async fn detect_root(&self, path: &Path) -> Result<Option<DetectResult>>;

    async fn default_ref(&self, project_path: &Path, config: Option<&Value>) -> Result<String>;
    async fn health(&self, project_path: &Path, config: Option<&Value>) -> Result<VcsHealth>;
    async fn list_worktrees(
        &self,
        project_path: &Path,
        config: Option<&Value>,
    ) -> Result<Vec<ProviderWorktree>>;
    async fn add_worktree(&self, params: &CreateWorktreeParams) -> Result<ProviderWorktree>;
    async fn remove_worktree(&self, params: &RemoveWorktreeParams) -> Result<()>;
    async fn status(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
        config: Option<&Value>,
    ) -> Result<WorktreeStatus>;
    async fn file_statuses(
        &self,
        worktree_path: &Path,
        config: Option<&Value>,
    ) -> Result<Vec<FileStatusEntry>>;
    async fn merge(&self, params: &MergeParams) -> Result<MergeResult>;
    async fn current_ref(&self, worktree_path: &Path, config: Option<&Value>) -> Result<String>;

    /// Would removing the checkout at `worktree_path` lose anything? See [`DiscardVerdict`].
    ///
    /// `base` is the ref a commit may also be on for it to count as kept (the project's default
    /// ref). The default answer is [`DiscardVerdict::Keep`]: a provider that cannot tell must never
    /// be read as "safe", because a cleanup removes on that answer (#1385).
    async fn discard_verdict(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
        config: Option<&Value>,
    ) -> Result<DiscardVerdict> {
        let _ = (worktree_path, base, config);
        Ok(DiscardVerdict::Keep(format!(
            "{} cannot tell whether removing this checkout would lose work",
            self.kind()
        )))
    }
}
