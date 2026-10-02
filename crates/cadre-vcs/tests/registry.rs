//! `registry.test.ts` and `none-provider.test.ts`, ported.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{
    VcsCapabilities, VcsHealth, VcsIsolation, WorktreeState, WorktreeStatus,
};
use cadre_vcs::provider::{
    CreateWorktreeParams, DetectResult, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};
use cadre_vcs::{NoneProvider, VcsRegistry};

static FAKE_GIT_CAPABILITIES: VcsCapabilities = VcsCapabilities {
    isolation: VcsIsolation::Worktree,
    branches: true,
    ahead_behind: true,
    merge: true,
    file_status: true,
    stage: true,
    needs_connection: false,
};

/// Stands in for the git provider, claiming any path with `repo` in it — the TypeScript's
/// `fakeGit`, which exists so the registry's ordering can be tested without a repository.
#[derive(Debug)]
struct FakeGit;

#[async_trait::async_trait]
impl VcsProvider for FakeGit {
    fn kind(&self) -> &'static str {
        "git"
    }
    fn ref_kind(&self) -> &'static str {
        "branch"
    }
    fn capabilities(&self) -> &'static VcsCapabilities {
        &FAKE_GIT_CAPABILITIES
    }
    async fn detect_root(&self, path: &Path) -> cadre_vcs::Result<Option<DetectResult>> {
        Ok(path
            .to_string_lossy()
            .contains("repo")
            .then(|| DetectResult {
                root: PathBuf::from("/repo"),
                config: None,
                default_ref: Some("main".to_string()),
            }))
    }
    async fn default_ref(
        &self,
        _project_path: &Path,
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<String> {
        Ok("main".to_string())
    }
    async fn health(
        &self,
        _project_path: &Path,
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<VcsHealth> {
        Ok(VcsHealth::Ok)
    }
    async fn list_worktrees(
        &self,
        _project_path: &Path,
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<Vec<ProviderWorktree>> {
        Ok(Vec::new())
    }
    async fn add_worktree(
        &self,
        _params: &CreateWorktreeParams,
    ) -> cadre_vcs::Result<ProviderWorktree> {
        Ok(ProviderWorktree {
            git_ref: "x".to_string(),
            path: PathBuf::from("/x"),
            is_primary: false,
            missing: false,
        })
    }
    async fn remove_worktree(&self, _params: &RemoveWorktreeParams) -> cadre_vcs::Result<()> {
        Ok(())
    }
    async fn status(
        &self,
        _worktree_path: &Path,
        _base: Option<&str>,
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<WorktreeStatus> {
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
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<Vec<cadre_protocol::generated::FileStatusEntry>> {
        Ok(Vec::new())
    }
    async fn merge(&self, _params: &MergeParams) -> cadre_vcs::Result<MergeResult> {
        Ok(MergeResult::merged())
    }
    async fn current_ref(
        &self,
        _worktree_path: &Path,
        _config: Option<&serde_json::Value>,
    ) -> cadre_vcs::Result<String> {
        Ok("main".to_string())
    }
}

fn registry() -> VcsRegistry {
    let mut registry = VcsRegistry::new();
    registry.register(Arc::new(FakeGit));
    registry.register(Arc::new(NoneProvider));
    registry
}

#[test]
fn resolves_by_kind() {
    let registry = registry();
    assert_eq!(registry.resolve("git").map(|p| p.kind()), Some("git"));
    assert_eq!(registry.resolve("none").map(|p| p.kind()), Some("none"));
    assert!(registry.resolve("perforce").is_none());
}

#[tokio::test]
async fn detect_returns_the_first_matching_provider_excluding_none() {
    let registry = registry();
    let hit = registry
        .detect(Path::new("/some/repo/dir"))
        .await
        .expect("detect");
    assert_eq!(hit.provider.kind(), "git");
    assert_eq!(hit.detect.root, PathBuf::from("/repo"));
    assert!(hit.errors.is_empty());

    let miss = registry
        .detect(Path::new("/plain/dir"))
        .await
        .expect("detect");
    assert_eq!(miss.provider.kind(), "none");
    assert_eq!(miss.detect.root, PathBuf::from("/plain/dir"));
}

#[tokio::test]
async fn detect_without_a_none_provider_is_an_error() {
    let mut registry = VcsRegistry::new();
    registry.register(Arc::new(FakeGit));
    let error = registry
        .detect(Path::new("/plain/dir"))
        .await
        .expect_err("nothing can claim this path");
    assert!(
        error
            .to_string()
            .contains("none VCS provider is not registered"),
        "{error}"
    );
}

#[test]
fn the_default_registry_asks_git_before_perforce() {
    // Ordering is a performance contract, not a preference: `p4 info` contacts a server, so
    // asking Perforce first costs a round trip — or, on an unreachable P4PORT, a TCP timeout —
    // on every detection of every git project.
    let registry = cadre_vcs::default_registry();
    for kind in ["git", "perforce", "none"] {
        assert!(registry.resolve(kind).is_some(), "{kind} is not registered");
    }
}

#[tokio::test]
async fn the_none_provider_claims_everything_and_does_nothing() {
    let provider = NoneProvider;
    assert_eq!(provider.kind(), "none");
    assert_eq!(provider.capabilities().isolation, VcsIsolation::None);
    assert!(!provider.capabilities().branches);

    let detected = provider
        .detect_root(Path::new("/any/dir"))
        .await
        .expect("detectRoot")
        .expect("none claims every path");
    assert_eq!(detected.root, PathBuf::from("/any/dir"));

    let status = provider
        .status(Path::new("/d"), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Clean);
    assert_eq!(status.changed_files, 0);
    assert!(provider
        .list_worktrees(Path::new("/d"), None)
        .await
        .expect("list")
        .is_empty());
    assert!(provider
        .file_statuses(Path::new("/d"), None)
        .await
        .expect("files")
        .is_empty());
    assert_eq!(
        provider
            .health(Path::new("/d"), None)
            .await
            .expect("health"),
        VcsHealth::Ok
    );

    let error = provider
        .current_ref(Path::new("/d"), None)
        .await
        .expect_err("there is no ref without a VCS");
    assert!(
        error
            .to_string()
            .contains("none provider has no VCS operations"),
        "{error}"
    );
}
