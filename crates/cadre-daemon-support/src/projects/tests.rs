//! Ported from `packages/daemon/src/projects/*.test.ts`. Cases the TypeScript does not have are
//! marked **new**.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    FileEntryStatus, FileStatusEntry, ProjectInfo, ProjectLifecycleChange, SpawnTarget,
    SpawnTargetProject, SpawnTargetWorktreeNew, VcsCapabilities, VcsDescriptor, VcsHealth,
    VcsIsolation, WorktreeInfo, WorktreeLifecycleChange, WorktreeState, WorktreeStatus,
};
use cadre_vcs::{
    CreateWorktreeParams, DetectResult, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, Result as VcsResult, VcsProvider, VcsRegistry,
};

use super::*;
use crate::testing::TempDir;

// ── Doubles ───────────────────────────────────────────────────────────────────────────────────

const CAPS: VcsCapabilities = VcsCapabilities {
    isolation: VcsIsolation::Worktree,
    branches: true,
    ahead_behind: true,
    merge: true,
    file_status: true,
    stage: true,
    needs_connection: false,
};
const CAPS_NO_FILE_STATUS: VcsCapabilities = VcsCapabilities {
    file_status: false,
    ..CAPS
};

/// The `fakeGit` of `project-registry.test.ts` and the `provider()` of
/// `worktree-watcher.test.ts`: one double, parameterised by whether it reports file statuses.
struct FakeProvider {
    caps: &'static VcsCapabilities,
}

#[async_trait::async_trait]
impl VcsProvider for FakeProvider {
    fn kind(&self) -> &'static str {
        "git"
    }
    fn ref_kind(&self) -> &'static str {
        "branch"
    }
    fn capabilities(&self) -> &'static VcsCapabilities {
        self.caps
    }
    async fn detect_root(&self, path: &Path) -> VcsResult<Option<DetectResult>> {
        Ok(path
            .to_string_lossy()
            .contains("repo")
            .then(|| DetectResult {
                root: "/repo".into(),
                config: None,
                default_ref: Some("main".into()),
            }))
    }
    async fn default_ref(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<String> {
        Ok("main".into())
    }
    async fn health(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<VcsHealth> {
        Ok(VcsHealth::Ok)
    }
    async fn list_worktrees(
        &self,
        _: &Path,
        _: Option<&serde_json::Value>,
    ) -> VcsResult<Vec<ProviderWorktree>> {
        Ok(Vec::new())
    }
    async fn add_worktree(&self, _: &CreateWorktreeParams) -> VcsResult<ProviderWorktree> {
        Ok(ProviderWorktree {
            git_ref: "feat/x".into(),
            path: "/repo-wt".into(),
            is_primary: false,
            missing: false,
        })
    }
    async fn remove_worktree(&self, _: &RemoveWorktreeParams) -> VcsResult<()> {
        Ok(())
    }
    async fn status(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
        config: Option<&serde_json::Value>,
    ) -> VcsResult<WorktreeStatus> {
        // The TypeScript double asserts on its own arguments, which is how it proves the manager
        // threads `defaultRef` and the provider `config` through rather than dropping them.
        assert_eq!(worktree_path, Path::new("/repo-wt"));
        assert_eq!(base, Some("main"));
        assert_eq!(config, Some(&serde_json::json!({ "token": "cfg" })));
        Ok(WorktreeStatus {
            state: WorktreeState::Dirty,
            changed_files: 1,
            ahead: Some(1),
            behind: Some(0),
            summary: None,
        })
    }
    async fn file_statuses(
        &self,
        worktree_path: &Path,
        config: Option<&serde_json::Value>,
    ) -> VcsResult<Vec<FileStatusEntry>> {
        assert_eq!(worktree_path, Path::new("/repo-wt"));
        assert_eq!(config, Some(&serde_json::json!({ "token": "cfg" })));
        Ok(vec![FileStatusEntry {
            path: "a.ts".into(),
            status: FileEntryStatus::Modified,
        }])
    }
    async fn merge(&self, _: &MergeParams) -> VcsResult<MergeResult> {
        Ok(MergeResult::merged())
    }
    async fn current_ref(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<String> {
        Ok("feat/x".into())
    }
}

#[derive(Default)]
struct MemStore {
    projects: Mutex<Vec<ProjectInfo>>,
}

#[async_trait::async_trait]
impl ProjectStore for MemStore {
    async fn load(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        Ok(self.projects.lock().unwrap().clone())
    }
    async fn save(&self, projects: &[ProjectInfo]) -> Result<(), StoreError> {
        *self.projects.lock().unwrap() = projects.to_vec();
        Ok(())
    }
}

fn counter_ids() -> IdFactory {
    let n = Arc::new(AtomicUsize::new(1));
    Arc::new(move || format!("id-{}", n.fetch_add(1, Ordering::SeqCst)))
}

/// No sessions anywhere: what a daemon that never wired the roster reports.
fn no_sessions() -> SessionActivitySource {
    SessionActivitySource::default()
}

/// No terminal panels anywhere: the probe a `WorktreeManager` needs. See [`ShellCwdSource`].
fn no_shells() -> ShellCwdSource {
    ShellCwdSource::default()
}

fn sample_project() -> ProjectInfo {
    ProjectInfo {
        parent_project_id: None,
        project_id: "prj-1".into(),
        machine_id: "m1".into(),
        name: "api".into(),
        path: "/p".into(),
        vcs: VcsDescriptor {
            kind: "git".into(),
            capabilities: CAPS,
            ref_kind: "branch".into(),
            config: None,
        },
        default_ref: Some("main".into()),
        health: VcsHealth::Ok,
    }
}

fn watcher_fixture(caps: &'static VcsCapabilities) -> (ProjectInfo, WorktreeInfo) {
    (
        ProjectInfo {
            parent_project_id: None,
            project_id: "prj-1".into(),
            machine_id: "m1".into(),
            name: "repo".into(),
            path: "/repo".into(),
            vcs: VcsDescriptor {
                kind: "test".into(),
                capabilities: caps.clone(),
                ref_kind: "branch".into(),
                config: Some(serde_json::json!({ "token": "cfg" })),
            },
            default_ref: Some("main".into()),
            health: VcsHealth::Ok,
        },
        WorktreeInfo {
            worktree_id: "wt-1".into(),
            project_id: "prj-1".into(),
            r#ref: "feat/x".into(),
            path: "/repo-wt".into(),
            is_primary: false,
            status: WorktreeStatus {
                state: WorktreeState::Clean,
                changed_files: 0,
                ahead: None,
                behind: None,
                summary: None,
            },
            last_activity_at: Some("t".into()),
            missing: None,
            idle: None,
            disk_bytes: None,
        },
    )
}

// ── JsonProjectStore ──────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn returns_empty_when_no_file_exists() {
    let dir = TempDir::new("cadre-store");
    let store = JsonProjectStore::new(dir.join("state.json"));
    assert_eq!(store.load().await.unwrap(), Vec::new());
}

#[tokio::test]
async fn persists_and_reloads_projects_across_instances() {
    let dir = TempDir::new("cadre-store");
    let path = dir.join("state.json");
    JsonProjectStore::new(&path)
        .save(std::slice::from_ref(&sample_project()))
        .await
        .unwrap();
    assert_eq!(
        JsonProjectStore::new(&path).load().await.unwrap(),
        vec![sample_project()]
    );
}

/// **new** — the branch the TypeScript's `isNodeError` helper gets wrong.
///
/// `isNodeError` is `error instanceof Error`, so `error.code === "ENOENT"` is the only thing
/// separating "no file yet" from "this file is unreadable". A corrupt `state.json` does throw
/// (correct), but the distinction is one property access away from swallowing an `EACCES` as "you
/// have no projects" — and the next `save` would then overwrite the file the daemon could not
/// read. Here the two are different variants of one error type.
#[tokio::test]
async fn a_corrupt_state_file_is_refused_rather_than_read_as_empty() {
    let dir = TempDir::new("cadre-store");
    let path = dir.write("state.json", "{ not json");
    let err = JsonProjectStore::new(&path).load().await.unwrap_err();
    assert!(matches!(err, StoreError::Malformed(_)), "{err:?}");
}

// ── ProjectRegistry ───────────────────────────────────────────────────────────────────────────

fn registry_with(caps: &'static VcsCapabilities) -> (Arc<VcsRegistry>, Arc<MemStore>) {
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(FakeProvider { caps }));
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    (Arc::new(vcs), Arc::new(MemStore::default()))
}

#[tokio::test]
async fn adds_a_git_project_persists_lists_removes() {
    let (vcs, store) = registry_with(&CAPS);
    let registry = ProjectRegistry::new(
        vcs,
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        Arc::new(|| "prj-1".to_string()),
    );
    registry.hydrate().await.unwrap();
    let project = registry.add("m1", "/home/repo").await.unwrap();
    assert_eq!(project.vcs.kind, "git");
    assert_eq!(
        registry
            .list()
            .into_iter()
            .map(|p| p.project_id)
            .collect::<Vec<_>>(),
        vec!["prj-1".to_string()]
    );
    assert_eq!(store.load().await.unwrap().len(), 1); // persisted
    registry.remove("prj-1").await.unwrap();
    assert!(registry.list().is_empty());
}

#[tokio::test]
async fn re_adding_a_folder_answers_with_the_project_that_already_holds_it() {
    let (vcs, store) = registry_with(&CAPS);
    let registry = ProjectRegistry::new(
        vcs,
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    );
    registry.hydrate().await.unwrap();

    let first = registry.add("m1", "/home/repo").await.unwrap();
    let again = registry.add("m1", "/home/repo").await.unwrap();

    // The same project, not a second one wearing the same path.
    assert_eq!(first.project_id, again.project_id);
    assert_eq!(registry.list().len(), 1);
    assert_eq!(store.load().await.unwrap().len(), 1);
}

#[tokio::test]
async fn the_same_path_on_another_machine_is_a_different_folder() {
    let (vcs, store) = registry_with(&CAPS);
    let registry = ProjectRegistry::new(vcs, store, counter_ids());
    registry.hydrate().await.unwrap();

    let here = registry.add("m1", "/home/repo").await.unwrap();
    let there = registry.add("m2", "/home/repo").await.unwrap();

    // Nothing about one machine's filesystem says anything about another's.
    assert_ne!(here.project_id, there.project_id);
    assert_eq!(registry.list().len(), 2);
}

/// The reason the rule belongs here rather than in a client.
///
/// `add` awaits detection, the default ref and the health probe *before* it touches the registry, so
/// a check placed above those awaits would be passed by both of these calls before either inserted.
/// Held across the search and the insert, one of them loses.
#[tokio::test]
async fn two_concurrent_adds_of_one_folder_register_it_once() {
    let (vcs, store) = registry_with(&CAPS);
    let registry = Arc::new(ProjectRegistry::new(
        vcs,
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    ));
    registry.hydrate().await.unwrap();

    let (a, b) = {
        let one = Arc::clone(&registry);
        let two = Arc::clone(&registry);
        tokio::join!(
            tokio::spawn(async move { one.add("m1", "/home/repo").await }),
            tokio::spawn(async move { two.add("m1", "/home/repo").await }),
        )
    };
    let a = a.unwrap().unwrap();
    let b = b.unwrap().unwrap();

    assert_eq!(
        a.project_id, b.project_id,
        "both callers must be told the same project"
    );
    assert_eq!(registry.list().len(), 1);
    assert_eq!(store.load().await.unwrap().len(), 1);
}

#[tokio::test]
async fn adds_a_plain_dir_as_the_none_provider() {
    let (vcs, store) = registry_with(&CAPS);
    let registry = ProjectRegistry::new(vcs, store, Arc::new(|| "prj-2".to_string()));
    registry.hydrate().await.unwrap();
    let project = registry.add("m1", "/plain/dir").await.unwrap();
    assert_eq!(project.vcs.kind, "none");
    assert!(!project.vcs.capabilities.branches);
}

// ── slug ──────────────────────────────────────────────────────────────────────────────────────

/// **new** — `slug` decides where on disk a worktree lands, so a ref that reduces to nothing
/// landing in the worktree *root* would be a directory collision between every such ref.
#[test]
fn slug_reduces_a_ref_to_one_safe_path_segment() {
    assert_eq!(slug("feat/x"), "feat-x");
    assert_eq!(slug("release/1.2.3"), "release-1.2.3");
    assert_eq!(slug("a  b"), "a-b", "a run collapses to one dash");
    assert_eq!(slug("/leading/"), "leading");
    assert_eq!(slug("///"), "worktree", "a ref that reduces to nothing");
    assert_eq!(slug(""), "worktree");
    // The property that matters: whatever comes out is **one** path segment, so a ref can never
    // steer `join(worktreeRoot, project.name, slug(ref))` outside the worktree root.
    assert_eq!(slug("../../etc/passwd"), "etc-passwd");
    for hostile in ["../../etc/passwd", "a/b", r"a\b", "..\\..\\x"] {
        let slug = slug(hostile);
        assert!(
            !slug.contains('/') && !slug.contains('\\'),
            "a separator survived into a directory name: {slug}"
        );
    }
    // #149 C11. `.` is in the allowed set so that `release/1.2.3` survives, and the consequence
    // was that `.` and `..` survived whole: `slug("..")` was `".."`, and
    // `join(worktreeRoot, project.name, "..")` is the worktree root's own child — i.e. the
    // destination escaped the directory the function exists to keep it inside. Safe only because
    // the VCS refused first (git rejects both as ref names, `NoneProvider` creates nothing), which
    // is the layer below defending the layer above. Now a property of `slug` itself.
    assert_eq!(slug(".."), "worktree");
    assert_eq!(slug("."), "worktree");
    assert_eq!(
        slug("./../x"),
        "x",
        "a leading traversal run, however spelled"
    );
    for git_ref in ["..", ".", "./../x", "../../etc/passwd", ".hidden"] {
        assert!(
            !slug(git_ref).starts_with('.'),
            "{git_ref} produced a segment that can name an ancestor: {}",
            slug(git_ref)
        );
    }
    // Only the *leading* run is trimmed: a dot inside or at the end cannot traverse, and trimming
    // it would rewrite ordinary ref names for nothing.
    assert_eq!(slug("release/1.2.3"), "release-1.2.3");
    assert_eq!(slug("v1."), "v1.");
}

// ── WorktreeWatcher ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn refresh_emits_a_worktree_status_event_with_file_statuses() {
    let (project, worktree) = watcher_fixture(&CAPS);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let watcher = WorktreeWatcher::new(WorktreeWatcherOptions {
        provider: Arc::new(FakeProvider { caps: &CAPS }),
        project,
        worktree,
        on_status: Arc::new(move |event| sink.lock().unwrap().push(event)),
        debounce: WorktreeWatcherOptions::DEFAULT_DEBOUNCE,
        file_status: super::FileStatusSlot::default(),
    });
    watcher.refresh().await.unwrap();

    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].worktree_id, "wt-1");
    assert_eq!(events[0].status.state, WorktreeState::Dirty);
    assert_eq!(events[0].status.changed_files, 1);
    assert_eq!(
        events[0].files,
        Some(vec![FileStatusEntry {
            path: "a.ts".into(),
            status: FileEntryStatus::Modified,
        }])
    );
}

#[tokio::test]
async fn omits_files_when_the_provider_does_not_support_file_status() {
    let (project, worktree) = watcher_fixture(&CAPS_NO_FILE_STATUS);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let watcher = WorktreeWatcher::new(WorktreeWatcherOptions {
        provider: Arc::new(FakeProvider {
            caps: &CAPS_NO_FILE_STATUS,
        }),
        project,
        worktree,
        on_status: Arc::new(move |event| sink.lock().unwrap().push(event)),
        debounce: WorktreeWatcherOptions::DEFAULT_DEBOUNCE,
        file_status: super::FileStatusSlot::default(),
    });
    watcher.refresh().await.unwrap();
    assert_eq!(events.lock().unwrap()[0].files, None);
}

/// A plugin's answer for this project's VCS kind, or none: a stand-in `cadre.vcsStatusProvider`.
struct FakeSource(Option<Result<Vec<FileStatusEntry>, String>>);

#[async_trait::async_trait]
impl super::FileStatusSource for FakeSource {
    async fn file_statuses(
        &self,
        _kind: &str,
        _root: &std::path::Path,
        _ignored: bool,
    ) -> Option<Result<Vec<FileStatusEntry>, String>> {
        self.0.clone()
    }
}

/// Refresh once with `source` in the slot; the provider is the built-in fake.
async fn refresh_with(source: Option<FakeSource>) -> Option<Vec<FileStatusEntry>> {
    let (project, worktree) = watcher_fixture(&CAPS);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let slot = super::FileStatusSlot::default();
    if let Some(source) = source {
        slot.set(Arc::new(source));
    }
    let watcher = WorktreeWatcher::new(WorktreeWatcherOptions {
        provider: Arc::new(FakeProvider { caps: &CAPS }),
        project,
        worktree,
        on_status: Arc::new(move |event| sink.lock().unwrap().push(event)),
        debounce: WorktreeWatcherOptions::DEFAULT_DEBOUNCE,
        file_status: slot,
    });
    watcher.refresh().await.unwrap();
    let files = events.lock().unwrap()[0].files.clone();
    files
}

/// VCS status is the VCS plugins' job (owner, 2026-10-21): a plugin that claims the kind answers.
#[tokio::test]
async fn a_plugin_that_claims_the_kind_answers_instead_of_the_built_in_provider() {
    let from_plugin = vec![FileStatusEntry {
        path: "b.ts".into(),
        status: FileEntryStatus::Added,
    }];
    assert_eq!(
        refresh_with(Some(FakeSource(Some(Ok(from_plugin.clone()))))).await,
        Some(from_plugin)
    );
}

/// No plugin for the kind: the built-in provider answers, as before.
#[tokio::test]
async fn no_plugin_for_the_kind_falls_back_to_the_built_in_provider() {
    let built_in = Some(vec![FileStatusEntry {
        path: "a.ts".into(),
        status: FileEntryStatus::Modified,
    }]);
    assert_eq!(refresh_with(Some(FakeSource(None))).await, built_in);
    assert_eq!(refresh_with(None).await, built_in);
}

/// A plugin that claims the kind and fails leaves the list out: substituting the built-in answer
/// would show one provider's view under another's name.
#[tokio::test]
async fn a_plugin_that_fails_reports_no_file_list_rather_than_the_built_in_one() {
    assert_eq!(
        refresh_with(Some(FakeSource(Some(Err("p4 not found".into()))))).await,
        None
    );
}

/// A recursive watch costs one handle per directory on Linux, so acting on `node_modules` is the
/// difference between tens of paths and tens of thousands. Everything excluded is generated or
/// installed, so git ignores it and a change inside cannot alter the reported status.
#[test]
fn excludes_dependency_and_build_directories_at_any_depth_on_either_separator() {
    for path in [
        "/repo/node_modules",
        "/repo/node_modules/ws/index.js",
        "/repo/packages/cli/node_modules/x",
        r"C:\repo\node_modules\ws\index.js",
        "/repo/.git/HEAD",
        "/repo/packages/cli/dist/bin.js",
        "/repo/packages/cli/dist-engine/cadre.js",
        "/repo/src-tauri/target/debug/x",
        "/repo/coverage/lcov.info",
        r"C:\repo\packages\client\.next\cache",
    ] {
        assert!(is_unwatched(path), "{path}");
    }
}

#[test]
fn does_not_exclude_source_that_merely_contains_an_excluded_name() {
    for path in [
        "/repo/src/index.ts",
        "/repo/src/node_modules_loader.ts",
        "/repo/src/distribute.ts",
        "/repo/src/targeting.ts",
        "/repo/packages/client/src/build.ts",
    ] {
        assert!(!is_unwatched(path), "{path}");
    }
}

// ── Git-backed cases ──────────────────────────────────────────────────────────────────────────
//
// These run the real `GitProvider` against a real repository, exactly as the TypeScript does. A
// double here would test the manager against a model of git rather than git, and the gap between
// those two is where every bug this layer has had actually lived.

async fn git(cwd: &Path, args: &[&str]) {
    let output = cadre_process::tokio_command("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .await
        .expect("git");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn init_repo(dir: &Path) {
    git(dir, &["init", "-b", "main"]).await;
    git(dir, &["config", "user.email", "t@t.t"]).await;
    git(dir, &["config", "user.name", "t"]).await;
    // A worktree cannot be created from a repository with no commits.
    std::fs::write(dir.join("a.txt"), "1\n").unwrap();
    git(dir, &["add", "."]).await;
    git(dir, &["commit", "-m", "init"]).await;
}

fn git_registry() -> Arc<VcsRegistry> {
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::GitProvider::new()));
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    Arc::new(vcs)
}

/// A watcher that records without watching. `inertWatcher` in the TypeScript.
#[derive(Default)]
struct InertWatcher {
    id: String,
    starts: Arc<Mutex<Vec<String>>>,
    stops: Arc<Mutex<Vec<String>>>,
}

#[async_trait::async_trait]
impl ProjectWorktreeWatcher for InertWatcher {
    async fn start(&self) -> Result<(), ProjectError> {
        self.starts.lock().unwrap().push(self.id.clone());
        Ok(())
    }
    async fn stop(&self) {
        self.stops.lock().unwrap().push(self.id.clone());
    }
}

struct Recorder {
    starts: Arc<Mutex<Vec<String>>>,
    stops: Arc<Mutex<Vec<String>>>,
    create: CreateWorktreeWatcher,
}

fn recording_watchers() -> Recorder {
    let starts = Arc::new(Mutex::new(Vec::new()));
    let stops = Arc::new(Mutex::new(Vec::new()));
    let (s, t) = (Arc::clone(&starts), Arc::clone(&stops));
    Recorder {
        starts,
        stops,
        create: Arc::new(move |options: WorktreeWatcherOptions| {
            Arc::new(InertWatcher {
                id: options.worktree.worktree_id.clone(),
                starts: Arc::clone(&s),
                stops: Arc::clone(&t),
            }) as Arc<dyn ProjectWorktreeWatcher>
        }),
    }
}

fn inert_watchers() -> CreateWorktreeWatcher {
    Arc::new(|_| Arc::new(InertWatcher::default()) as Arc<dyn ProjectWorktreeWatcher>)
}

struct Harness {
    manager: ProjectManager,
    events: Arc<Mutex<Vec<ProjectEvent>>>,
}

impl Harness {
    fn new(root: &TempDir, create_watcher: CreateWorktreeWatcher) -> Self {
        let manager = ProjectManager::new(ProjectManagerDeps {
            vcs: git_registry(),
            store: Arc::new(MemStore::default()),
            worktree_root: Some(root.join("wts")),
            new_id: counter_ids(),
            create_watcher,
            shell_cwds: Arc::new(Vec::new),
        });
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        manager.on_event(Arc::new(move |event| {
            sink.lock().unwrap().push(event.clone())
        }));
        Self { manager, events }
    }

    async fn add_project(&self, root: &TempDir, request_id: Option<&str>) -> ProjectInfo {
        self.manager
            .handle(
                ProjectCommand::ProjectAdd {
                    parent_project_id: None,
                    machine_id: "m1".into(),
                    path: root.path().display().to_string(),
                    request_id: request_id.map(str::to_string),
                },
                &Reply::discarding(),
            )
            .await;
        self.added_project()
    }

    fn added_project(&self) -> ProjectInfo {
        self.events
            .lock()
            .unwrap()
            .iter()
            .find_map(|event| match event {
                ProjectEvent::Project(p) if p.change == ProjectLifecycleChange::Added => {
                    Some(p.project.clone())
                }
                _ => None,
            })
            .expect("project.lifecycle{added}")
    }

    fn created_worktree(&self) -> WorktreeInfo {
        self.events
            .lock()
            .unwrap()
            .iter()
            .find_map(|event| match event {
                ProjectEvent::Worktree(w) if w.change == WorktreeLifecycleChange::Created => {
                    Some(w.worktree.clone())
                }
                _ => None,
            })
            .expect("worktree.lifecycle{created}")
    }

    fn has_worktree_change(&self, change: WorktreeLifecycleChange) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, ProjectEvent::Worktree(w) if w.change == change))
    }
}

#[tokio::test]
async fn add_project_list_create_worktree_list_worktrees_merge() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());

    let listed = Arc::new(Mutex::new(Vec::new()));
    let worktrees_seen = Arc::new(Mutex::new(Vec::new()));
    let errors = Arc::new(Mutex::new(Vec::new()));
    let reply = {
        let (a, b, c) = (
            Arc::clone(&listed),
            Arc::clone(&worktrees_seen),
            Arc::clone(&errors),
        );
        Reply {
            projects: Box::new(move |projects| a.lock().unwrap().push(projects)),
            worktrees: Box::new(move |_, worktrees| b.lock().unwrap().push(worktrees)),
            error: Box::new(move |message, _| c.lock().unwrap().push(message.to_string())),
        }
    };

    let project_id = h.add_project(&root, None).await.project_id;

    h.manager.handle(ProjectCommand::ProjectList, &reply).await;
    assert_eq!(listed.lock().unwrap()[0].len(), 1);

    h.manager
        .handle(
            ProjectCommand::WorktreeCreate {
                project_id: project_id.clone(),
                git_ref: "feat/x".into(),
                base: Some("main".into()),
                request_id: None,
            },
            &reply,
        )
        .await;
    let created = h.created_worktree();

    h.manager
        .handle(
            ProjectCommand::WorktreeList {
                project_id: project_id.clone(),
                sizes: false,
            },
            &reply,
        )
        .await;
    assert_eq!(worktrees_seen.lock().unwrap()[0].len(), 2);

    h.manager
        .handle(
            ProjectCommand::WorktreeMerge {
                worktree_id: created.worktree_id,
                into: None,
            },
            &reply,
        )
        .await;
    assert!(
        h.has_worktree_change(WorktreeLifecycleChange::Merged),
        "no merged lifecycle; errors: {:?}",
        errors.lock().unwrap()
    );
}

#[tokio::test]
async fn resolves_spawn_targets_through_projects_and_worktrees() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project = h.add_project(&root, None).await;

    let created = h
        .manager
        .resolve_spawn_target(&SpawnTarget::SpawnTargetWorktreeNew(
            SpawnTargetWorktreeNew {
                kind: SpawnTargetWorktreeNew::KIND.into(),
                project_id: project.project_id.clone(),
                r#ref: Some("feat/x".into()),
                base: Some("main".into()),
            },
        ))
        .await
        .unwrap();
    assert_eq!(created.project_id, project.project_id);
    assert_eq!(created.git_ref.as_deref(), Some("feat/x"));
    assert!(Path::new(&created.cwd).exists());
    assert_eq!(
        h.created_worktree().worktree_id,
        created.worktree_id.clone().unwrap()
    );

    let primary = h
        .manager
        .resolve_spawn_target(&SpawnTarget::SpawnTargetProject(SpawnTargetProject {
            kind: SpawnTargetProject::KIND.into(),
            project_id: project.project_id.clone(),
        }))
        .await
        .unwrap();
    assert_eq!(primary.cwd, project.path);
    assert_eq!(primary.project_id, project.project_id);
}

#[tokio::test]
async fn starts_and_stops_worktree_watchers_for_worktree_lifecycle() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let recorder = recording_watchers();
    let h = Harness::new(&root, Arc::clone(&recorder.create));
    let project_id = h.add_project(&root, None).await.project_id;

    h.manager
        .handle(
            ProjectCommand::WorktreeCreate {
                project_id,
                git_ref: "feat/watch".into(),
                base: Some("main".into()),
                request_id: None,
            },
            &Reply::discarding(),
        )
        .await;
    let created = h.created_worktree();
    assert_eq!(
        *recorder.starts.lock().unwrap(),
        vec![created.worktree_id.clone()]
    );

    h.manager
        .handle(
            ProjectCommand::WorktreeRemove {
                worktree_id: created.worktree_id.clone(),
                delete_ref: false,
                force: false,
                only_if_idle: false,
                request_id: None,
            },
            &Reply::discarding(),
        )
        .await;
    assert_eq!(*recorder.stops.lock().unwrap(), vec![created.worktree_id]);
}

/// `known_worktrees` is the daemon's filesystem grant list for worktrees, so what it holds is what
/// a caller may read. A worktree that is gone must stop being one.
#[tokio::test]
async fn knows_the_worktrees_it_has_seen_and_forgets_one_that_disappeared() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    assert!(
        h.manager.known_worktrees().is_empty(),
        "nothing asked yet, so nothing granted"
    );

    h.manager
        .handle(
            ProjectCommand::WorktreeCreate {
                project_id: project_id.clone(),
                git_ref: "feat/x".into(),
                base: Some("main".into()),
                request_id: None,
            },
            &Reply::discarding(),
        )
        .await;
    let created = h.created_worktree();
    assert!(h
        .manager
        .known_worktrees()
        .iter()
        .any(|w| w.worktree_id == created.worktree_id));

    // Removed by git itself, with nothing routed through the manager.
    git(
        root.path(),
        &["worktree", "remove", "--force", &created.path],
    )
    .await;
    h.manager
        .handle(
            ProjectCommand::WorktreeList {
                project_id,
                sizes: false,
            },
            &Reply::discarding(),
        )
        .await;
    assert!(
        !h.manager
            .known_worktrees()
            .iter()
            .any(|w| w.worktree_id == created.worktree_id),
        "a grant survived the thing it was granted for"
    );
}

#[tokio::test]
async fn threads_project_add_request_id_into_the_lifecycle_event() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    h.add_project(&root, Some("req-42")).await;
    let added = h
        .events
        .lock()
        .unwrap()
        .iter()
        .find_map(|event| match event {
            ProjectEvent::Project(p) => Some(p.clone()),
            _ => None,
        })
        .expect("project.lifecycle");
    assert_eq!(added.request_id.as_deref(), Some("req-42"));
}

/// **new** — an unknown id must reach the caller as a *reply*, not as a broadcast. The
/// TypeScript's `try/catch` around the whole `handle` body is what guarantees it, and nothing in
/// its suite covers the path.
#[tokio::test]
async fn an_unknown_project_is_answered_to_the_caller_that_asked() {
    let root = TempDir::new("cadre-pm");
    let h = Harness::new(&root, inert_watchers());
    let errors = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&errors);
    let reply = Reply {
        error: Box::new(move |message, _| sink.lock().unwrap().push(message.to_string())),
        ..Reply::discarding()
    };
    h.manager
        .handle(
            ProjectCommand::WorktreeList {
                project_id: "nope".into(),
                sizes: false,
            },
            &reply,
        )
        .await;
    assert_eq!(
        *errors.lock().unwrap(),
        vec!["unknown project nope".to_string()]
    );
    assert!(
        h.events.lock().unwrap().is_empty(),
        "a failure was broadcast to everybody"
    );
}

/// From `worktree-manager.test.ts`. Two guards, and both are needed: `is_primary` is what the
/// provider says, and the path comparison catches a provider that mislabels the checkout the
/// project itself lives in — removing *that* deletes the user's repository.
#[tokio::test]
async fn refuses_to_remove_the_primary_worktree() {
    let root = TempDir::new("cadre-wm");
    init_repo(root.path()).await;
    let project = ProjectInfo {
        parent_project_id: None,
        project_id: "prj-1".into(),
        machine_id: "m1".into(),
        name: "repo".into(),
        path: root.path().display().to_string(),
        vcs: VcsDescriptor {
            kind: "git".into(),
            capabilities: CAPS,
            ref_kind: "branch".into(),
            config: None,
        },
        default_ref: Some("main".into()),
        health: VcsHealth::Ok,
    };
    let manager = WorktreeManager::new(
        Arc::new(cadre_vcs::GitProvider::new()),
        Some(root.join("wts")),
        counter_ids(),
        no_sessions(),
        no_shells(),
    );
    let all = manager.list(&project).await.unwrap();
    let primary = all.iter().find(|w| w.is_primary).expect("a primary");
    let err = manager
        .remove(&project, &primary.worktree_id, false, false, false)
        .await
        .expect_err("removing the primary worktree");
    assert!(
        matches!(err, ProjectError::Refused(ref m) if m.contains("primary")),
        "{err:?}"
    );
    // And the repository is still there.
    assert!(root.join("a.txt").exists());
}

/// From `worktree-manager.test.ts`: a created worktree lands under `worktreeRoot`, and the
/// subsequent `list` reports it *with the same id* — the `ids_by_path` cache is what makes the id
/// stable across a `create`/`list` pair, and git spells the path differently in each.
#[tokio::test]
async fn creates_a_worktree_under_the_worktree_root_and_lists_it_with_a_stable_id() {
    let root = TempDir::new("cadre-wm");
    init_repo(root.path()).await;
    let project = ProjectInfo {
        parent_project_id: None,
        project_id: "prj-1".into(),
        machine_id: "m1".into(),
        name: "repo".into(),
        path: root.path().display().to_string(),
        vcs: VcsDescriptor {
            kind: "git".into(),
            capabilities: CAPS,
            ref_kind: "branch".into(),
            config: None,
        },
        default_ref: Some("main".into()),
        health: VcsHealth::Ok,
    };
    let manager = WorktreeManager::new(
        Arc::new(cadre_vcs::GitProvider::new()),
        Some(root.join("wts")),
        counter_ids(),
        no_sessions(),
        no_shells(),
    );
    let created = manager
        .create(&project, "feat/x", Some("main"))
        .await
        .unwrap();
    assert!(
        Path::new(&created.path).starts_with(root.join("wts")),
        "{}",
        created.path
    );
    let all = manager.list(&project).await.unwrap();
    assert!(all.iter().any(|w| w.is_primary));
    let listed = all
        .iter()
        .find(|w| w.r#ref.contains("feat/x"))
        .expect("the created worktree");
    assert_eq!(
        listed.worktree_id, created.worktree_id,
        "a create/list pair minted two ids for one checkout"
    );
    assert_eq!(
        created.last_activity_at, None,
        "a checkout that has existed for a millisecond claimed activity in it"
    );
}

// ── WorktreeInfo.lastActivityAt (#367) ────────────────────────────────────────────────────────
//
// **new** — the TypeScript has nothing here, because the TypeScript had the same defect: the field
// was the clock at the moment the struct was built, so every worktree read "now" on every list. The
// cases below are the three claims the fix makes (it dates a session, an empty worktree gets no
// date, and nothing moves when the struct is rebuilt) plus the two the *join* rests on (a declared
// worktree wins, and the innermost checkout owns a nested cwd).

/// A provider that lists exactly the checkouts it was handed.
///
/// `FakeProvider` cannot serve these: it lists nothing and its `status` asserts one hard-coded path.
/// What is under test is which sessions a worktree claims, which is a question about paths and ids
/// and never about what the VCS says, so the provider only has to be *shaped* right.
struct ListingProvider {
    worktrees: Vec<ProviderWorktree>,
}

/// `(ref, path, isPrimary)` per checkout.
fn listing_provider(worktrees: &[(&str, &str, bool)]) -> Arc<dyn VcsProvider> {
    Arc::new(ListingProvider {
        worktrees: worktrees
            .iter()
            .map(|(git_ref, path, is_primary)| ProviderWorktree {
                git_ref: (*git_ref).to_string(),
                path: (*path).into(),
                is_primary: *is_primary,
                missing: false,
            })
            .collect(),
    })
}

#[async_trait::async_trait]
impl VcsProvider for ListingProvider {
    fn kind(&self) -> &'static str {
        "git"
    }
    fn ref_kind(&self) -> &'static str {
        "branch"
    }
    fn capabilities(&self) -> &'static VcsCapabilities {
        &CAPS
    }
    async fn detect_root(&self, _: &Path) -> VcsResult<Option<DetectResult>> {
        Ok(None)
    }
    async fn default_ref(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<String> {
        Ok("main".into())
    }
    async fn health(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<VcsHealth> {
        Ok(VcsHealth::Ok)
    }
    async fn list_worktrees(
        &self,
        _: &Path,
        _: Option<&serde_json::Value>,
    ) -> VcsResult<Vec<ProviderWorktree>> {
        Ok(self.worktrees.clone())
    }
    async fn add_worktree(&self, _: &CreateWorktreeParams) -> VcsResult<ProviderWorktree> {
        unreachable!("these cases only list")
    }
    async fn remove_worktree(&self, _: &RemoveWorktreeParams) -> VcsResult<()> {
        Ok(())
    }
    async fn status(
        &self,
        _: &Path,
        _: Option<&str>,
        _: Option<&serde_json::Value>,
    ) -> VcsResult<WorktreeStatus> {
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
        _: &Path,
        _: Option<&serde_json::Value>,
    ) -> VcsResult<Vec<FileStatusEntry>> {
        Ok(Vec::new())
    }
    async fn merge(&self, _: &MergeParams) -> VcsResult<MergeResult> {
        Ok(MergeResult::merged())
    }
    async fn current_ref(&self, _: &Path, _: Option<&serde_json::Value>) -> VcsResult<String> {
        Ok("main".into())
    }
}

fn listing_project() -> ProjectInfo {
    ProjectInfo {
        path: "/repo".into(),
        ..sample_project()
    }
}

/// `(worktreeId, cwd, at)` per session.
fn roster(rows: &[(Option<&str>, &str, &str)]) -> SessionActivityProbe {
    let rows: Vec<SessionActivity> = rows
        .iter()
        .map(|(worktree_id, cwd, at)| SessionActivity {
            worktree_id: worktree_id.map(str::to_string),
            cwd: (*cwd).to_string(),
            at: (*at).to_string(),
            live: false,
        })
        .collect();
    Arc::new(move || rows.clone())
}

fn activity_manager(
    worktrees: &[(&str, &str, bool)],
    sessions: &SessionActivitySource,
) -> WorktreeManager {
    WorktreeManager::new(
        listing_provider(worktrees),
        Some("/wts".into()),
        counter_ids(),
        sessions.clone(),
        no_shells(),
    )
}

fn activity_of(worktrees: &[WorktreeInfo], git_ref: &str) -> Option<String> {
    worktrees
        .iter()
        .find(|worktree| worktree.r#ref == git_ref)
        .unwrap_or_else(|| panic!("no worktree on {git_ref}"))
        .last_activity_at
        .clone()
}

/// The newest session wins, and the answer is a *session's* timestamp rather than the clock.
#[tokio::test]
async fn a_worktree_reports_the_newest_activity_of_the_sessions_in_it() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[
        (None, "/repo/src", "2026-06-01T10:00:00.000Z"),
        (None, "/repo", "2026-06-02T10:00:00.000Z"),
        (None, "/repo/docs", "2026-05-30T10:00:00.000Z"),
    ]));
    let manager = activity_manager(&[("main", "/repo", true)], &sessions);
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2026-06-02T10:00:00.000Z"),
        "the newest session in the checkout is what dates it"
    );
}

/// The case that matters most, because it is the common one: **no sessions means no date**.
///
/// "Now" is precisely the lie being removed, so the assertion is on absence rather than on a
/// particular string — anything present here is the old behaviour under a new name.
#[tokio::test]
async fn a_worktree_with_no_sessions_reports_no_activity_rather_than_now() {
    let manager = activity_manager(&[("main", "/repo", true)], &no_sessions());
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main"),
        None,
        "a worktree nobody has worked in claimed a timestamp"
    );
}

/// The defect itself: the value must not move because the struct was built again.
///
/// Two listings from one manager *and* a listing from a second manager built afterwards. What
/// rejects the old behaviour is the **equality against the session's own stamp**, not the three-way
/// agreement — three `(self.now)()` calls inside one millisecond would have agreed with each other
/// while all three said "now", which is why the assertion names the timestamp rather than only
/// comparing the readings. The comparisons are still here because they are what a *future*
/// clock-shaped regression would break first.
#[tokio::test]
async fn rebuilding_the_manager_does_not_move_a_worktrees_last_activity() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[(None, "/repo", "2026-06-02T10:00:00.000Z")]));
    let worktrees = [("main", "/repo", true)];
    let first = activity_manager(&worktrees, &sessions);
    let once = activity_of(&first.list(&listing_project()).await.unwrap(), "main");
    let twice = activity_of(&first.list(&listing_project()).await.unwrap(), "main");
    let rebuilt = activity_manager(&worktrees, &sessions);
    let elsewhere = activity_of(&rebuilt.list(&listing_project()).await.unwrap(), "main");
    assert_eq!(once.as_deref(), Some("2026-06-02T10:00:00.000Z"));
    assert_eq!(
        once, twice,
        "a second list of the same worktree re-dated it"
    );
    assert_eq!(once, elsewhere, "a rebuilt manager re-dated the worktree");
}

/// Nesting is the normal case, not an exotic one — `cadre`'s own worktrees live inside the repo —
/// so the innermost checkout owns a session and the enclosing one does not also claim it.
#[tokio::test]
async fn a_nested_worktrees_session_does_not_also_date_the_worktree_containing_it() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[
        (
            None,
            "/repo/.cadre/worktrees/wt-a/src",
            "2026-06-09T10:00:00.000Z",
        ),
        (None, "/repo/src", "2026-06-03T10:00:00.000Z"),
    ]));
    let manager = activity_manager(
        &[
            ("main", "/repo", true),
            ("feat/a", "/repo/.cadre/worktrees/wt-a", false),
        ],
        &sessions,
    );
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "feat/a").as_deref(),
        Some("2026-06-09T10:00:00.000Z")
    );
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2026-06-03T10:00:00.000Z"),
        "the enclosing checkout swallowed the nested one's session"
    );
}

/// A session that carries a resolved `worktreeId` belongs to that worktree **and to no other**,
/// whatever its `cwd` says. Otherwise one session dates two checkouts.
#[tokio::test]
async fn a_session_that_names_a_worktree_is_counted_only_there() {
    // Two passes, because the ids are minted by the manager: the first learns them, the second
    // asserts against a roster that names one. Re-reading the roster per list is also what makes a
    // session started after the first listing visible to the second.
    let sessions = SessionActivitySource::default();
    let manager = activity_manager(
        &[
            ("main", "/repo", true),
            ("feat/a", "/repo/.cadre/worktrees/wt-a", false),
        ],
        &sessions,
    );
    let listed = manager.list(&listing_project()).await.unwrap();
    let nested = listed
        .iter()
        .find(|worktree| worktree.r#ref == "feat/a")
        .expect("the nested worktree")
        .worktree_id
        .clone();
    // The cwd is the *primary's*, and the declaration must beat it.
    sessions.set(roster(&[(
        Some(nested.as_str()),
        "/repo/src",
        "2026-06-04T10:00:00.000Z",
    )]));
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "feat/a").as_deref(),
        Some("2026-06-04T10:00:00.000Z")
    );
    assert_eq!(
        activity_of(&listed, "main"),
        None,
        "a declared worktree was overruled by the session's cwd"
    );
}

/// A stamp that will not parse has no place on the timeline, so it is skipped rather than compared
/// as text — `"yesterday"` sorts after every ISO string and would win every comparison.
#[tokio::test]
async fn an_unparseable_session_timestamp_is_ignored_rather_than_ordered_as_text() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[
        (None, "/repo", "yesterday"),
        (None, "/repo/src", "2026-06-05T10:00:00.000Z"),
    ]));
    let manager = activity_manager(&[("main", "/repo", true)], &sessions);
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2026-06-05T10:00:00.000Z")
    );
}

/// The roster is installed **after** the manager is constructed, and a `WorktreeManager` cached
/// before that must still see it.
///
/// The wiring is circular at the composition root — the session manager's spawn-target resolver is
/// built from the `ProjectManager`, so the `ProjectManager` is older — and `manager_for` caches one
/// `WorktreeManager` per project for the life of the daemon. A per-manager *copy* of the roster
/// taken at that moment would compile and would leave the first project listed reporting nothing
/// forever, which is the shared-cell property this pins. It also runs through real `git`, so the
/// path comparison faces git's forward slashes against the daemon's backslashes.
#[tokio::test]
async fn a_roster_installed_after_the_first_listing_still_reaches_the_worktree_manager() {
    let root = TempDir::new("cadre-pm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let reply = {
        let seen = Arc::clone(&seen);
        Reply {
            worktrees: Box::new(move |_, worktrees| seen.lock().unwrap().push(worktrees)),
            ..Reply::discarding()
        }
    };
    let project_id = h.add_project(&root, None).await.project_id;

    // The first listing builds and caches the project's `WorktreeManager`, with nothing wired.
    h.manager
        .handle(
            ProjectCommand::WorktreeList {
                project_id: project_id.clone(),
                sizes: false,
            },
            &reply,
        )
        .await;
    assert_eq!(seen.lock().unwrap()[0][0].last_activity_at, None);

    let cwd = root.path().display().to_string();
    h.manager.on_session_activity(Arc::new(move || {
        vec![SessionActivity {
            worktree_id: None,
            cwd: cwd.clone(),
            at: "2026-06-12T09:00:00.000Z".into(),
            live: false,
        }]
    }));
    h.manager
        .handle(
            ProjectCommand::WorktreeList {
                project_id,
                sizes: false,
            },
            &reply,
        )
        .await;
    assert_eq!(
        seen.lock().unwrap()[1][0].last_activity_at.as_deref(),
        Some("2026-06-12T09:00:00.000Z"),
        "a worktree manager cached before the roster was wired never saw it"
    );
}

/// Ordering is on the parsed instant, at full precision and across offsets.
///
/// Two traps in one case. **Sub-millisecond**: the newest stamp is listed *first*, so truncating to
/// milliseconds would make both keys equal and `max_by_key` — which returns the *last* maximum —
/// would answer the older one. **Offsets**: `+08:00` and `Z` for one wall clock are eight hours
/// apart as text and one instant as time, and the later instant here is the one written with an
/// offset, so string comparison picks the wrong row too.
#[tokio::test]
async fn activity_is_ordered_by_instant_not_by_truncated_millis_or_text() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[
        (None, "/repo/a", "2026-06-02T10:00:00.000900Z"),
        (None, "/repo/b", "2026-06-02T10:00:00.000100Z"),
    ]));
    let manager = activity_manager(&[("main", "/repo", true)], &sessions);
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2026-06-02T10:00:00.000900Z"),
        "sub-millisecond precision was truncated away and the tie broke the wrong way"
    );

    // `18:00+08:00` is `10:00Z` — the same instant as the first row, one minute *before* the second.
    sessions.set(roster(&[
        (None, "/repo/a", "2026-06-02T18:00:00.000+08:00"),
        (None, "/repo/b", "2026-06-02T10:01:00.000Z"),
    ]));
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2026-06-02T10:01:00.000Z"),
        "an offset-bearing stamp was compared as text rather than as an instant"
    );

    sessions.set(roster(&[
        (None, "/repo/a", "2016-12-31T23:59:60.987Z"),
        (None, "/repo/b", "2017-01-01T00:00:00.000Z"),
        (None, "/repo/c", "2017-01-01x00:00:01.000Z"),
    ]));
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(
        activity_of(&listed, "main").as_deref(),
        Some("2017-01-01T00:00:00.000Z"),
        "the following second sorts after the leap second, and malformed stamps are skipped"
    );
}

/// A session running somewhere else on the disk dates nothing here — and in particular a *sibling*
/// directory whose name merely begins with the checkout's is not inside it.
#[tokio::test]
async fn a_session_outside_every_checkout_dates_no_worktree() {
    let sessions = SessionActivitySource::default();
    sessions.set(roster(&[
        (None, "/elsewhere/other", "2026-06-06T10:00:00.000Z"),
        (None, "/repo-old/src", "2026-06-07T10:00:00.000Z"),
    ]));
    let manager = activity_manager(&[("main", "/repo", true)], &sessions);
    let listed = manager.list(&listing_project()).await.unwrap();
    assert_eq!(activity_of(&listed, "main"), None);
}

/// **`hydrate` fills the registry without a command being dispatched.**
///
/// `list_projects` is synchronous and reads an in-memory `Vec` that only `registry.hydrate()` fills,
/// and until [`ProjectManager::hydrate`] existed the sole caller of that was `ensure_hydrated`, which
/// runs inside the async *command* handlers. Nothing at daemon boot sends a command, so every
/// synchronous reader saw an empty registry during start-up — and three of them decide things there:
/// the mirror-title purge deleted the whole cache, `MirrorDiscovery` handed `binding_id: None` to
/// every conversation the boot sweep adopted, and `FsAuthorizer` refused real requests.
///
/// The first assertion is the one that gives the second its meaning: without it a build whose
/// `hydrate` did nothing would still pass, because `MemStore` would be read by something else
/// eventually.
#[tokio::test]
async fn hydrate_fills_the_registry_without_a_command() {
    let root = TempDir::new("cadre-projects-hydrate");
    let store = Arc::new(MemStore::default());
    // A project registered by some earlier run, as `state.json` would hold it.
    store.save(&[sample_project()]).await.unwrap();

    let manager = ProjectManager::new(ProjectManagerDeps {
        vcs: git_registry(),
        store: Arc::clone(&store) as Arc<dyn ProjectStore>,
        worktree_root: Some(root.join("wts")),
        new_id: counter_ids(),
        create_watcher: inert_watchers(),
        shell_cwds: Arc::new(Vec::new),
    });

    assert!(
        manager.list_projects().is_empty(),
        "a freshly constructed manager has read nothing yet -- this is the state the daemon booted in"
    );

    manager.hydrate().await.expect("hydrate");

    let listed = manager.list_projects();
    assert_eq!(
        listed.len(),
        1,
        "the registered folder is visible to a synchronous reader"
    );
    assert_eq!(listed[0].path, sample_project().path);
}

/// Hydrating twice is one read, and hydrating beside the command handlers is not a second one.
///
/// They share an `OnceCell`, so a boot-time hydrate means the first command finds the work done
/// rather than racing it. Asserted because the alternative — two independent flags — would reload
/// `state.json` under a command and could observe a different file than the boot did.
#[tokio::test]
async fn hydrating_twice_reads_the_store_once() {
    let root = TempDir::new("cadre-projects-hydrate-twice");
    let store = Arc::new(CountingStore::default());
    let manager = ProjectManager::new(ProjectManagerDeps {
        vcs: git_registry(),
        store: Arc::clone(&store) as Arc<dyn ProjectStore>,
        worktree_root: Some(root.join("wts")),
        new_id: counter_ids(),
        create_watcher: inert_watchers(),
        shell_cwds: Arc::new(Vec::new),
    });

    manager.hydrate().await.expect("first");
    manager.hydrate().await.expect("second");
    // A command, which goes through `ensure_hydrated` — the same cell.
    manager
        .handle(ProjectCommand::ProjectList, &Reply::discarding())
        .await;

    assert_eq!(
        store.loads.load(Ordering::SeqCst),
        1,
        "the store was read exactly once"
    );
}

#[derive(Default)]
struct CountingStore {
    loads: AtomicUsize,
}

#[async_trait::async_trait]
impl ProjectStore for CountingStore {
    async fn load(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        self.loads.fetch_add(1, Ordering::SeqCst);
        Ok(Vec::new())
    }
    async fn save(&self, _projects: &[ProjectInfo]) -> Result<(), StoreError> {
        Ok(())
    }
}

// ── Over-broad roots (#878) ──────────────────────────────────────────────────────────────────

fn none_only_registry(home: &Path) -> ProjectRegistry {
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    ProjectRegistry::new(Arc::new(vcs), Arc::new(MemStore::default()), counter_ids())
        .with_home(home.to_path_buf())
}

/// A project root is a write root, so `/`, the home directory and anything above it are refused,
/// with nothing registered — and an ordinary folder inside home still is.
#[tokio::test]
async fn refuses_an_over_broad_project_root_and_registers_nothing() {
    let base = TempDir::new("cadre-broad");
    let home = base.join("me");
    let project = home.join("code").join("app");
    std::fs::create_dir_all(&project).unwrap();
    let registry = none_only_registry(&home);

    let fs_root = if cfg!(windows) { "C:\\" } else { "/" };
    for path in [
        fs_root.to_string(),
        home.display().to_string(),
        base.path().display().to_string(),
    ] {
        match registry.add("m1", &path).await {
            Err(ProjectError::Refused(message)) => {
                assert!(message.contains("too broad"), "{message}");
            }
            other => panic!("{path} should be refused, got {other:?}"),
        }
    }
    assert!(registry.list().is_empty(), "nothing is registered");

    let added = registry
        .add("m1", &project.display().to_string())
        .await
        .expect("a folder inside home is an ordinary project");
    assert_eq!(added.name, "app");
}

/// Checked on the resolved root as well as the requested path: a subfolder of a repository whose
/// root is the home directory resolves to home, and is refused rather than registering home.
#[tokio::test]
async fn refuses_a_subfolder_that_resolves_to_an_over_broad_root() {
    let (vcs, _) = registry_with(&CAPS);
    // `FakeProvider` resolves any path containing "repo" to `/repo`, so a home of `/repo` makes
    // `/repo/notes` — an ordinary folder by its own spelling — resolve to the home directory.
    let registry = ProjectRegistry::new(vcs, Arc::new(MemStore::default()), counter_ids())
        .with_home(std::path::PathBuf::from("/repo"));
    match registry.add("m1", "/repo/notes").await {
        Err(ProjectError::Refused(message)) => {
            assert!(
                message.starts_with(
                    "/repo/notes is inside a repository or workspace rooted at /repo."
                ),
                "{message}"
            );
            assert!(message.contains("your home directory"), "{message}");
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert!(registry.list().is_empty());
}

/// The refusal reaches the connection that asked, as an error reply, and nothing is broadcast.
#[tokio::test]
async fn a_refused_project_add_is_answered_to_the_caller_and_not_broadcast() {
    let root = TempDir::new("cadre-broad-manager");
    let t = Harness::new(&root, inert_watchers());
    let errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = Arc::clone(&errors);
    let reply = Reply {
        projects: Box::new(|_| {}),
        worktrees: Box::new(|_, _| {}),
        error: Box::new(move |message, _| sink.lock().unwrap().push(message.to_string())),
    };
    let fs_root = if cfg!(windows) { "C:\\" } else { "/" };
    t.manager
        .handle(
            ProjectCommand::ProjectAdd {
                parent_project_id: None,
                machine_id: "m1".into(),
                path: fs_root.into(),
                request_id: Some("r1".into()),
            },
            &reply,
        )
        .await;
    let errors = errors.lock().unwrap().clone();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(errors[0].contains("too broad"), "{errors:?}");
    assert!(t.events.lock().unwrap().is_empty(), "nothing is broadcast");
}

// ── Local projects: filing folders (#914) ──────────────────────────────────────────────────────

fn filing_registry() -> ProjectRegistry {
    none_only_registry(Path::new("/nonexistent-home"))
}

fn parent_of(registry: &ProjectRegistry, id: &str) -> Option<String> {
    registry.get(id).expect("registered").parent_project_id
}

/// The owner's case: a folder that is its project's only folder moves into another project, and its
/// own project is gone -- no folder is left for it to be listed by.
#[tokio::test]
async fn filing_a_solo_folder_under_a_project_empties_its_own_project() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    let b = registry.add("m1", "/plain/b").await.unwrap();

    let outcome = registry
        .add_filed("m1", "/plain/b", Some(&a.project_id))
        .await
        .unwrap();

    assert_eq!(
        outcome.project.project_id, b.project_id,
        "the folder keeps its record"
    );
    assert_eq!(
        outcome.project.parent_project_id.as_deref(),
        Some(a.project_id.as_str())
    );
    assert!(outcome.changed.is_empty());
    // Only `a` is a root now: `b`'s project, which held nothing else, no longer exists.
    let roots: Vec<_> = registry
        .list()
        .into_iter()
        .filter(|p| p.parent_project_id.is_none())
        .map(|p| p.project_id)
        .collect();
    assert_eq!(roots, vec![a.project_id]);
}

/// "Never delete a project that still has other folders": moving the root of a two-folder project
/// out promotes the other folder, so the project survives under it.
#[tokio::test]
async fn moving_the_root_of_a_project_that_has_other_folders_keeps_that_project() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    let b = registry.add("m1", "/plain/b").await.unwrap();
    let c = registry.add("m1", "/plain/c").await.unwrap();
    registry
        .add_filed("m1", "/plain/c", Some(&b.project_id))
        .await
        .unwrap();

    let outcome = registry
        .add_filed("m1", "/plain/b", Some(&a.project_id))
        .await
        .unwrap();

    assert_eq!(
        parent_of(&registry, &b.project_id),
        Some(a.project_id.clone())
    );
    assert_eq!(
        parent_of(&registry, &c.project_id),
        None,
        "c is its project's root now"
    );
    assert_eq!(
        outcome
            .changed
            .iter()
            .map(|p| p.project_id.clone())
            .collect::<Vec<_>>(),
        vec![c.project_id],
        "the promoted folder is reported so a client can apply the whole move"
    );
}

/// One folder, one project: filing a folder already filed elsewhere moves it rather than giving it a
/// second project -- a folder has exactly one `parentProjectId`.
#[tokio::test]
async fn filing_a_folder_held_by_another_project_moves_it() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    let b = registry.add("m1", "/plain/b").await.unwrap();
    let c = registry.add("m1", "/plain/c").await.unwrap();
    registry
        .add_filed("m1", "/plain/c", Some(&a.project_id))
        .await
        .unwrap();

    registry
        .add_filed("m1", "/plain/c", Some(&b.project_id))
        .await
        .unwrap();

    assert_eq!(parent_of(&registry, &c.project_id), Some(b.project_id));
    assert_eq!(
        parent_of(&registry, &a.project_id),
        None,
        "a keeps its own folder"
    );
    assert_eq!(registry.list().len(), 3, "a move registers nothing new");
}

#[tokio::test]
async fn filing_under_a_filed_folder_files_under_its_project() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    let b = registry.add("m1", "/plain/b").await.unwrap();
    registry
        .add_filed("m1", "/plain/b", Some(&a.project_id))
        .await
        .unwrap();

    let c = registry
        .add_filed("m1", "/plain/c", Some(&b.project_id))
        .await
        .unwrap()
        .project;

    // One level deep: `c` joins `a`'s project, not a sub-project of `b`.
    assert_eq!(c.parent_project_id, Some(a.project_id));
}

/// The idempotent re-add a spawn performs names no parent, and must not un-file anything.
#[tokio::test]
async fn re_adding_a_filed_folder_without_a_parent_keeps_its_filing() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    registry
        .add_filed("m1", "/plain/b", Some(&a.project_id))
        .await
        .unwrap();

    let again = registry.add("m1", "/plain/b").await.unwrap();

    assert_eq!(again.parent_project_id, Some(a.project_id));
}

#[tokio::test]
async fn an_unknown_parent_refuses_the_add_and_registers_nothing() {
    let registry = filing_registry();
    match registry.add_filed("m1", "/plain/a", Some("nope")).await {
        Err(ProjectError::Unknown(_)) => {}
        other => panic!("expected Unknown, got {other:?}"),
    }
    assert!(registry.list().is_empty());
}

#[tokio::test]
async fn removing_the_root_of_a_project_promotes_its_other_folders() {
    let registry = filing_registry();
    let a = registry.add("m1", "/plain/a").await.unwrap();
    let b = registry
        .add_filed("m1", "/plain/b", Some("id-1"))
        .await
        .unwrap()
        .project;
    let c = registry
        .add_filed("m1", "/plain/c", Some("id-1"))
        .await
        .unwrap()
        .project;
    assert_eq!(b.parent_project_id.as_deref(), Some(a.project_id.as_str()));

    let changed = registry.remove(&a.project_id).await.unwrap();

    assert_eq!(parent_of(&registry, &b.project_id), None);
    assert_eq!(
        parent_of(&registry, &c.project_id),
        Some(b.project_id.clone())
    );
    assert_eq!(changed.len(), 2);
}

/// Writes the layout `git worktree add` leaves: `<repo>/.git/worktrees/<name>/commondir` and the
/// worktree's own `.git` file pointing there.
fn linked_worktree(repo: &Path, worktree: &Path, name: &str) {
    let private = repo.join(".git").join("worktrees").join(name);
    std::fs::create_dir_all(&private).unwrap();
    std::fs::write(private.join("commondir"), "../..\n").unwrap();
    std::fs::create_dir_all(worktree).unwrap();
    std::fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", private.display()),
    )
    .unwrap();
}

/// A spawn in a worktree used to register the worktree as a project of its own. It registers the
/// repository now -- whether the worktree is inside the repository or anywhere else.
#[tokio::test]
async fn adding_a_linked_worktree_registers_its_repository() {
    let base = TempDir::new("cadre-wt-add");
    let repo = base.join("cadre");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let inside = repo.join(".claude").join("worktrees").join("fix");
    let outside = base.join("cadre-sidebar");
    linked_worktree(&repo, &inside, "fix");
    linked_worktree(&repo, &outside, "cadre-sidebar");
    let registry = filing_registry();

    let main = registry
        .add("m1", &repo.display().to_string())
        .await
        .unwrap();
    let from_inside = registry
        .add("m1", &inside.display().to_string())
        .await
        .unwrap();
    let from_outside = registry
        .add("m1", &outside.display().to_string())
        .await
        .unwrap();

    assert_eq!(from_inside.project_id, main.project_id);
    assert_eq!(from_outside.project_id, main.project_id);
    assert_eq!(registry.list().len(), 1);
}

#[tokio::test]
async fn inspecting_a_linked_worktree_previews_add_root_without_registration() {
    let base = TempDir::new("cadre-inspect-linked");
    let repo = base.join("cadre");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let outside = base.join("cadre-sidebar");
    linked_worktree(&repo, &outside, "cadre-sidebar");
    let registry = filing_registry();
    let preview = registry
        .inspect_root(&outside.display().to_string())
        .await
        .unwrap();
    assert_eq!(preview.detect.root, repo);
    assert!(registry.list().is_empty());
    let added = registry
        .add("m1", &outside.display().to_string())
        .await
        .unwrap();
    assert_eq!(added.path, preview.detect.root.display().to_string());
}

fn stored(id: &str, path: &Path, parent: Option<&str>) -> ProjectInfo {
    ProjectInfo {
        project_id: id.into(),
        machine_id: "m1".into(),
        name: path.file_name().unwrap().to_string_lossy().into_owned(),
        path: path.display().to_string(),
        parent_project_id: parent.map(str::to_string),
        ..sample_project()
    }
}

/// Worktree projects registered before the fix are folded into the repository's project on load,
/// and a folder somebody filed under one is kept, re-filed under the repository's project.
#[tokio::test]
async fn hydrate_folds_a_worktree_project_into_its_registered_repository() {
    let base = TempDir::new("cadre-wt-fold");
    let repo = base.join("cadre");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let worktree = base.join("cadre-sidebar");
    linked_worktree(&repo, &worktree, "cadre-sidebar");
    let other = base.join("notes");
    let store = Arc::new(MemStore::default());
    store
        .save(&[
            stored("p-repo", &repo, None),
            stored("p-wt", &worktree, None),
            stored("p-notes", &other, Some("p-wt")),
        ])
        .await
        .unwrap();
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    let registry = ProjectRegistry::new(
        Arc::new(vcs),
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    );

    registry.hydrate().await.unwrap();

    let ids: Vec<_> = registry.list().into_iter().map(|p| p.project_id).collect();
    assert_eq!(ids, vec!["p-repo".to_string(), "p-notes".to_string()]);
    assert_eq!(parent_of(&registry, "p-notes"), Some("p-repo".to_string()));
    assert_eq!(
        store.load().await.unwrap().len(),
        2,
        "the fold is persisted"
    );
}

/// With no project for the repository, the worktree's record becomes it -- same id, the repository's
/// path and name -- rather than being dropped along with everything filed under it.
#[tokio::test]
async fn hydrate_repoints_a_worktree_project_whose_repository_is_not_registered() {
    let base = TempDir::new("cadre-wt-repoint");
    let repo = base.join("cadre");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let worktree = repo.join(".claude").join("worktrees").join("fix");
    linked_worktree(&repo, &worktree, "fix");
    let store = Arc::new(MemStore::default());
    store
        .save(&[stored("p-wt", &worktree, None)])
        .await
        .unwrap();
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    let registry = ProjectRegistry::new(
        Arc::new(vcs),
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    );

    registry.hydrate().await.unwrap();

    let project = registry.get("p-wt").expect("kept");
    assert!(
        cadre_vcs::path::paths_equal(&project.path, &repo),
        "{}",
        project.path
    );
    assert_eq!(project.name, "cadre");
}

/// A daemon with nothing to fold leaves its state file alone.
#[tokio::test]
async fn hydrate_without_worktree_projects_changes_nothing() {
    let store = Arc::new(MemStore::default());
    store
        .save(&[stored("p-a", Path::new("/plain/a"), None)])
        .await
        .unwrap();
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    let registry = ProjectRegistry::new(
        Arc::new(vcs),
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    );
    registry.hydrate().await.unwrap();
    assert_eq!(
        registry.list(),
        vec![stored("p-a", Path::new("/plain/a"), None)]
    );
}

/// Over the command surface: `project.add{parentProjectId}` moves the folder and announces every
/// folder the move re-filed *before* the caller's own answer, so a client that settles on its
/// `requestId` already holds the whole move.
#[tokio::test]
async fn project_add_with_a_parent_announces_refiled_folders_before_the_answer() {
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    let manager = ProjectManager::new(ProjectManagerDeps {
        vcs: Arc::new(vcs),
        store: Arc::new(MemStore::default()),
        worktree_root: None,
        new_id: counter_ids(),
        create_watcher: inert_watchers(),
        shell_cwds: Arc::new(Vec::new),
    });
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    manager.on_event(Arc::new(move |event| {
        sink.lock().unwrap().push(event.clone())
    }));
    let add = |path: &str, parent: Option<&str>, request: &str| ProjectCommand::ProjectAdd {
        machine_id: "m1".into(),
        path: path.into(),
        request_id: Some(request.into()),
        parent_project_id: parent.map(str::to_string),
    };
    let reply = Reply::discarding();
    manager.handle(add("/plain/a", None, "r1"), &reply).await; // id-1
    manager.handle(add("/plain/b", None, "r2"), &reply).await; // id-2
    manager
        .handle(add("/plain/c", Some("id-2"), "r3"), &reply)
        .await; // id-3 under b
    events.lock().unwrap().clear();

    manager
        .handle(add("/plain/b", Some("id-1"), "r4"), &reply)
        .await;

    let announced: Vec<_> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            ProjectEvent::Project(p) => Some((
                p.project.project_id.clone(),
                p.project.parent_project_id.clone(),
                p.request_id.clone(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        announced,
        vec![
            ("id-3".to_string(), None, None),
            (
                "id-2".to_string(),
                Some("id-1".to_string()),
                Some("r4".to_string())
            ),
        ]
    );
}

/// #878 holds through the fold: a worktree of a checkout rooted at the home directory is not
/// re-pointed at home on upgrade, which would silently widen what the machine lets a writer touch.
#[tokio::test]
async fn hydrate_never_repoints_a_worktree_project_onto_an_over_broad_root() {
    let base = TempDir::new("cadre-wt-broad");
    let home = base.join("me");
    std::fs::create_dir_all(home.join(".git")).unwrap();
    let worktree = base.join("dotfiles-wt");
    linked_worktree(&home, &worktree, "dotfiles-wt");
    let store = Arc::new(MemStore::default());
    store
        .save(&[stored("p-wt", &worktree, None)])
        .await
        .unwrap();
    let mut vcs = VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    let registry = ProjectRegistry::new(
        Arc::new(vcs),
        Arc::clone(&store) as Arc<dyn ProjectStore>,
        counter_ids(),
    )
    .with_home(home.clone());

    registry.hydrate().await.unwrap();

    let project = registry.get("p-wt").expect("kept");
    assert!(
        cadre_vcs::path::paths_equal(&project.path, &worktree),
        "{}",
        project.path
    );
}

// ── #1138: managing worktrees from the desktop ────────────────────────────────────────────────

/// Every reply a command produced, so a case can assert on the answer *and* its correlation.
#[derive(Default)]
struct Answers {
    lists: Mutex<Vec<Vec<WorktreeInfo>>>,
    errors: Mutex<Vec<(String, Option<String>)>>,
}

impl Answers {
    fn reply(self: &Arc<Self>) -> Reply {
        let (lists, errors) = (Arc::clone(self), Arc::clone(self));
        Reply {
            projects: Box::new(|_| {}),
            worktrees: Box::new(move |_, w| lists.lists.lock().unwrap().push(w)),
            error: Box::new(move |message, request_id| {
                errors
                    .errors
                    .lock()
                    .unwrap()
                    .push((message.to_string(), request_id));
            }),
        }
    }
    /// The last listing, or a panic that says **why there was none**.
    ///
    /// The error list is folded into the message rather than left to a later assertion: a failed
    /// listing is exactly the defect most of these cases are about, and a bare "no
    /// worktree.list.result" hides the daemon's own sentence behind a harness artefact. (Caught by
    /// falsifying the deleted-checkout case: it went red inside this helper, with the reason the
    /// test was looking for nowhere on screen.)
    /// The last listing, or a panic that says **why there was none**.
    ///
    /// The error list is folded into the message rather than left to a later assertion: a failed
    /// listing is exactly the defect most of these cases are about, and a bare "no
    /// worktree.list.result" hides the daemon's own sentence behind a harness artefact. (Caught by
    /// falsifying the deleted-checkout case: it went red inside this helper, with the reason the
    /// test was looking for nowhere on screen.)
    fn last_list(&self) -> Vec<WorktreeInfo> {
        self.lists
            .lock()
            .unwrap()
            .last()
            .cloned()
            .unwrap_or_else(|| {
                panic!(
                    "no worktree.list.result; the manager answered errors instead: {:?}",
                    self.errors()
                )
            })
    }
    fn errors(&self) -> Vec<(String, Option<String>)> {
        self.errors.lock().unwrap().clone()
    }
}

impl Harness {
    async fn create(&self, project_id: &str, git_ref: &str, answers: &Arc<Answers>) {
        self.manager
            .handle(
                ProjectCommand::WorktreeCreate {
                    project_id: project_id.to_string(),
                    git_ref: git_ref.to_string(),
                    base: None,
                    request_id: Some(format!("req-{git_ref}")),
                },
                &answers.reply(),
            )
            .await;
    }
    async fn remove(
        &self,
        worktree_id: &str,
        delete_ref: bool,
        force: bool,
        answers: &Arc<Answers>,
    ) {
        self.manager
            .handle(
                ProjectCommand::WorktreeRemove {
                    worktree_id: worktree_id.to_string(),
                    delete_ref,
                    force,
                    only_if_idle: false,
                    request_id: Some("req-rm".into()),
                },
                &answers.reply(),
            )
            .await;
    }
    /// What the cleanup sends (#1385): `onlyIfIdle`, and a `force` it must ignore.
    async fn remove_if_idle(&self, worktree_id: &str, delete_ref: bool, answers: &Arc<Answers>) {
        self.manager
            .handle(
                ProjectCommand::WorktreeRemove {
                    worktree_id: worktree_id.to_string(),
                    delete_ref,
                    force: true,
                    only_if_idle: true,
                    request_id: Some("req-idle".into()),
                },
                &answers.reply(),
            )
            .await;
    }
    async fn list_sized(&self, project_id: &str, answers: &Arc<Answers>) -> Vec<WorktreeInfo> {
        self.manager
            .handle(
                ProjectCommand::WorktreeList {
                    project_id: project_id.to_string(),
                    sizes: true,
                },
                &answers.reply(),
            )
            .await;
        answers.last_list()
    }
    async fn list(&self, project_id: &str, answers: &Arc<Answers>) -> Vec<WorktreeInfo> {
        self.manager
            .handle(
                ProjectCommand::WorktreeList {
                    project_id: project_id.to_string(),
                    sizes: false,
                },
                &answers.reply(),
            )
            .await;
        answers.last_list()
    }
    fn removed(&self) -> Vec<cadre_protocol::generated::WorktreeLifecycle> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                ProjectEvent::Worktree(w) if w.change == WorktreeLifecycleChange::Removed => {
                    Some(w.clone())
                }
                _ => None,
            })
            .collect()
    }
}

async fn branch_exists(repo: &Path, name: &str) -> bool {
    cadre_process::tokio_command("git")
        .args([
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{name}"),
        ])
        .current_dir(repo)
        .status()
        .await
        .expect("git")
        .success()
}

/// A repository with no linked worktree lists exactly its main checkout, and a created one is listed
/// beside it with its branch, clean, and not missing. The created event echoes the request id.
#[tokio::test]
async fn lists_the_main_checkout_alone_then_the_created_worktree_beside_it() {
    let root = TempDir::new("cadre-wt-list");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());

    let before = h.list(&project_id, &answers).await;
    assert_eq!(before.len(), 1);
    assert!(before[0].is_primary);

    h.create(&project_id, "feat/new", &answers).await;
    assert!(answers.errors().is_empty(), "{:?}", answers.errors());
    let lifecycle = h
        .events
        .lock()
        .unwrap()
        .iter()
        .find_map(|event| match event {
            ProjectEvent::Worktree(w) if w.change == WorktreeLifecycleChange::Created => {
                Some(w.clone())
            }
            _ => None,
        })
        .expect("created");
    assert_eq!(lifecycle.request_id.as_deref(), Some("req-feat/new"));

    let after = h.list(&project_id, &answers).await;
    let linked: Vec<_> = after.iter().filter(|w| !w.is_primary).collect();
    assert_eq!(linked.len(), 1);
    assert_eq!(linked[0].r#ref, "feat/new");
    assert_eq!(linked[0].status.state, WorktreeState::Clean);
    assert_eq!(linked[0].missing, None, "a present checkout is not marked");
}

/// An invalid name and a branch already checked out elsewhere are refused, legibly, and the refusal
/// carries the request id so the dialog that asked can show it.
#[tokio::test]
async fn an_invalid_or_taken_branch_is_refused_with_its_request_id() {
    let root = TempDir::new("cadre-wt-bad");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());

    h.create(&project_id, "bad..name", &answers).await;
    h.create(&project_id, "main", &answers).await;

    let errors = answers.errors();
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert_eq!(errors[0].1.as_deref(), Some("req-bad..name"));
    assert!(errors[0].0.contains("revision syntax"), "{}", errors[0].0);
    assert_eq!(errors[1].1.as_deref(), Some("req-main"));
    assert!(
        errors[1].0.contains("already used by worktree"),
        "{}",
        errors[1].0
    );
    assert!(!h.has_worktree_change(WorktreeLifecycleChange::Created));
}

/// **A directory deleted on disk is listed as missing, and does not break the listing.** It used to
/// fail the whole `worktree.list` (and every `project` spawn target), because `git status` was run in
/// a directory that is not there. Removing it then prunes git's record without needing `force`.
#[tokio::test]
async fn a_deleted_checkout_is_listed_as_missing_and_can_be_removed() {
    let root = TempDir::new("cadre-wt-missing");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/gone", &answers).await;
    let created = h.created_worktree();
    std::fs::remove_dir_all(&created.path).unwrap();

    let listed = h.list(&project_id, &answers).await;
    assert!(
        answers.errors().is_empty(),
        "the listing failed: {:?}",
        answers.errors()
    );
    let gone = listed
        .iter()
        .find(|w| w.worktree_id == created.worktree_id)
        .expect("a missing checkout is still listed, so it can be cleaned up");
    assert_eq!(gone.missing, Some(true));

    h.remove(&created.worktree_id, false, false, &answers).await;
    assert!(answers.errors().is_empty(), "{:?}", answers.errors());
    assert_eq!(h.removed().len(), 1);
    let listed = h.list(&project_id, &answers).await;
    assert_eq!(listed.len(), 1, "git's record was not pruned");
}

/// The spawn path lists first, so the same deleted checkout must not stop a chat in the project.
#[tokio::test]
async fn a_deleted_checkout_does_not_block_a_project_spawn() {
    let root = TempDir::new("cadre-wt-missing-spawn");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project = h.add_project(&root, None).await;
    let answers = Arc::new(Answers::default());
    h.create(&project.project_id, "feat/gone", &answers).await;
    std::fs::remove_dir_all(h.created_worktree().path).unwrap();

    let resolved = h
        .manager
        .resolve_spawn_target(&SpawnTarget::SpawnTargetProject(SpawnTargetProject {
            kind: "project".into(),
            project_id: project.project_id.clone(),
        }))
        .await
        .expect("a project spawn failed over a deleted sibling worktree");
    assert_eq!(resolved.cwd, project.path);
}

/// Clean: removed, and the branch kept by default. With `deleteRef` the branch goes too.
#[tokio::test]
async fn removes_a_clean_worktree_and_deletes_its_branch_only_when_asked() {
    let root = TempDir::new("cadre-wt-rm");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());

    h.create(&project_id, "feat/keep", &answers).await;
    h.create(&project_id, "feat/drop", &answers).await;
    let list = h.list(&project_id, &answers).await;
    let id_of = |r: &str| list.iter().find(|w| w.r#ref == r).unwrap().clone();
    let (keep, drop) = (id_of("feat/keep"), id_of("feat/drop"));

    h.remove(&keep.worktree_id, false, false, &answers).await;
    h.remove(&drop.worktree_id, true, false, &answers).await;
    assert!(answers.errors().is_empty(), "{:?}", answers.errors());
    assert!(!Path::new(&keep.path).exists());
    assert!(!Path::new(&drop.path).exists());
    assert!(
        branch_exists(root.path(), "feat/keep").await,
        "the branch was deleted unasked"
    );
    assert!(
        !branch_exists(root.path(), "feat/drop").await,
        "deleteRef kept the branch"
    );
    let removed = h.removed();
    assert_eq!(removed.len(), 2);
    assert_eq!(removed[0].request_id.as_deref(), Some("req-rm"));
}

/// **Dirty: refused without `force`, and the files are still there.** With `force` it goes.
#[tokio::test]
async fn a_dirty_worktree_is_refused_unless_forced() {
    let root = TempDir::new("cadre-wt-dirty");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/dirty", &answers).await;
    let created = h.created_worktree();
    let scratch = Path::new(&created.path).join("unsaved.txt");
    std::fs::write(&scratch, "work in progress\n").unwrap();

    h.remove(&created.worktree_id, false, false, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a dirty worktree was removed without force"
    );
    assert_eq!(errors[0].1.as_deref(), Some("req-rm"));
    assert!(
        errors[0].0.contains("modified or untracked"),
        "{}",
        errors[0].0
    );
    assert!(scratch.exists(), "the uncommitted file was lost");

    h.remove(&created.worktree_id, false, true, &answers).await;
    assert_eq!(answers.errors().len(), 1, "{:?}", answers.errors());
    assert!(!Path::new(&created.path).exists());
}

/// **In use: refused, `force` or not.** A live session in the checkout pins it; an ended one does not.
#[tokio::test]
async fn a_worktree_with_a_live_session_is_refused_even_when_forced() {
    let root = TempDir::new("cadre-wt-inuse");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/busy", &answers).await;
    let created = h.created_worktree();

    let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cwd, flag) = (format!("{}/src", created.path), Arc::clone(&live));
    h.manager.on_session_activity(Arc::new(move || {
        vec![SessionActivity {
            worktree_id: None,
            cwd: cwd.clone(),
            at: "2026-10-01T00:00:00.000Z".into(),
            live: flag.load(Ordering::SeqCst),
        }]
    }));

    h.remove(&created.worktree_id, true, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a worktree was removed under a live session"
    );
    assert!(
        errors[0].0.contains("session is running"),
        "{}",
        errors[0].0
    );
    assert!(Path::new(&created.path).exists());
    assert!(branch_exists(root.path(), "feat/busy").await);

    live.store(false, Ordering::SeqCst);
    h.remove(&created.worktree_id, false, false, &answers).await;
    assert_eq!(
        answers.errors().len(),
        1,
        "an ended session still pinned it: {:?}",
        answers.errors()
    );
    assert!(!Path::new(&created.path).exists());
}

/// **The main checkout is never removed**, `force` and `deleteRef` notwithstanding.
#[tokio::test]
async fn the_main_checkout_is_refused() {
    let root = TempDir::new("cadre-wt-main");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    let main = h.list(&project_id, &answers).await.remove(0);
    assert!(main.is_primary);

    h.remove(&main.worktree_id, true, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(errors.len(), 1);
    assert!(errors[0].0.contains("primary"), "{}", errors[0].0);
    assert!(root.path().join("a.txt").exists());
    assert!(branch_exists(root.path(), "main").await);
}

/// The same deleted checkout under the **real** watcher factory: notify refuses to watch a path that
/// does not exist, so a listing that tried to arm one for it failed as a whole (#1138).
#[tokio::test]
async fn a_deleted_checkout_does_not_fail_the_listing_under_real_watchers() {
    let root = TempDir::new("cadre-wt-missing-watch");
    init_repo(root.path()).await;
    let h = Harness::new(&root, default_create_watcher());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/gone", &answers).await;
    let created = h.created_worktree();
    // Forget the watcher the create armed, as a daemon restart would, so the listing has to decide.
    h.manager.stop_all().await;
    std::fs::remove_dir_all(&created.path).unwrap();
    let fresh = Harness::new(&root, default_create_watcher());
    let project_id = fresh.add_project(&root, None).await.project_id;

    let listed = fresh.list(&project_id, &answers).await;
    assert!(
        answers.errors().is_empty(),
        "the listing failed: {:?}",
        answers.errors()
    );
    assert!(listed.iter().any(|w| w.missing == Some(true)));
}

/// **A missing checkout is not a filesystem grant.** `known_worktrees` is the daemon's root list for
/// worktrees, so a path granted because of a directory that is gone is a grant for whatever is put
/// there next — and unlike a project's own root, a worktree's is one CADRE created and can recreate.
#[tokio::test]
async fn a_missing_worktree_is_not_a_filesystem_grant() {
    let root = TempDir::new("cadre-wt-grant");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/gone", &answers).await;
    let created = h.created_worktree();
    assert!(
        h.manager
            .known_worktrees()
            .iter()
            .any(|w| w.worktree_id == created.worktree_id),
        "a live worktree is a root"
    );

    std::fs::remove_dir_all(&created.path).unwrap();
    let listed = h.list(&project_id, &answers).await;
    assert!(listed
        .iter()
        .any(|w| w.worktree_id == created.worktree_id && w.missing == Some(true)));
    assert!(
        !h.manager
            .known_worktrees()
            .iter()
            .any(|w| w.worktree_id == created.worktree_id),
        "a grant survived the directory it was granted for"
    );
}

/// A **locked** checkout whose directory is gone is not `prunable` — git keeps the lock precisely to
/// support a checkout that is temporarily away — and it used to reach `git status` in a directory that
/// does not exist and fail the whole listing (#1138).
#[tokio::test]
async fn a_locked_checkout_whose_directory_vanished_does_not_fail_the_listing() {
    let root = TempDir::new("cadre-wt-locked");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/locked", &answers).await;
    let created = h.created_worktree();
    git(
        root.path(),
        &["worktree", "lock", "--reason", "t", &created.path],
    )
    .await;
    std::fs::remove_dir_all(&created.path).unwrap();

    let listed = h.list(&project_id, &answers).await;
    assert!(
        answers.errors().is_empty(),
        "the listing failed: {:?}",
        answers.errors()
    );
    let gone = listed
        .iter()
        .find(|w| w.worktree_id == created.worktree_id)
        .expect("listed");
    assert_eq!(
        gone.missing,
        Some(true),
        "a locked, absent checkout is still gone"
    );
}

/// **A live session pins every checkout that contains it**, not only the one it is attributed to.
///
/// A worktree can be cut inside another one, and the innermost-owner rule that dates activity gives
/// such a session to the nested checkout alone — so removing the *outer* one would delete the nested
/// checkout, and the running agent in it, without the guard noticing.
#[tokio::test]
async fn an_enclosing_worktree_is_not_removed_while_a_nested_one_has_a_live_session() {
    let root = TempDir::new("cadre-wt-nested");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/outer", &answers).await;
    let outer = h.created_worktree();
    // A linked worktree cut *inside* another one, which git allows.
    let nested = Path::new(&outer.path).join("nested");
    git(
        root.path(),
        &[
            "worktree",
            "add",
            "-b",
            "feat/nested",
            nested.to_str().unwrap(),
        ],
    )
    .await;

    let cwd = nested.join("src").display().to_string();
    h.manager.on_session_activity(Arc::new(move || {
        vec![SessionActivity {
            worktree_id: None,
            cwd: cwd.clone(),
            at: "2026-10-01T00:00:00.000Z".into(),
            live: true,
        }]
    }));

    h.remove(&outer.worktree_id, true, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "the enclosing worktree was removed under a nested live session"
    );
    assert!(
        errors[0].0.contains("session is running"),
        "{}",
        errors[0].0
    );
    assert!(
        nested.exists(),
        "the nested checkout's directory was deleted"
    );
}

/// **A running terminal panel pins the checkout it is in** (#1138).
///
/// A checkout can be a running build's cwd with no agent in sight, and the shell manager keeps those
/// in a table of its own — so a guard that reads only the session roster removes a directory out from
/// under a `cargo watch`. Raised by an independent review.
#[tokio::test]
async fn a_worktree_with_a_live_terminal_in_it_is_refused() {
    let root = TempDir::new("cadre-wt-shell");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/build", &answers).await;
    let created = h.created_worktree();

    let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cwd, flag) = (format!("{}/crates", created.path), Arc::clone(&live));
    h.manager.on_shell_cwds(Arc::new(move || {
        if flag.load(Ordering::SeqCst) {
            vec![cwd.clone()]
        } else {
            Vec::new()
        }
    }));

    h.remove(&created.worktree_id, true, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a worktree was removed with a terminal running in it"
    );
    assert!(
        errors[0].0.contains("session is running"),
        "{}",
        errors[0].0
    );
    assert!(Path::new(&created.path).exists());

    live.store(false, Ordering::SeqCst);
    h.remove(&created.worktree_id, false, false, &answers).await;
    assert_eq!(answers.errors().len(), 1, "{:?}", answers.errors());
    assert!(!Path::new(&created.path).exists());
}

/// **A cwd reached through a symlink still pins the checkout** (#1138).
///
/// Lexical normalisation does not resolve symlinks, and the case is not exotic on macOS: `/tmp` is a
/// symlink to `/private/tmp`, so a checkout under `TMPDIR` is recorded by git as one spelling and a
/// session spawned through the other. Raised by an independent review.
#[cfg(unix)]
#[tokio::test]
async fn a_session_through_a_symlink_alias_still_pins_the_checkout() {
    let root = TempDir::new("cadre-wt-alias");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/alias", &answers).await;
    let created = h.created_worktree();

    // A second name for the same directory, which is what `/tmp` is on macOS.
    let alias_parent = TempDir::new("cadre-wt-alias-link");
    let link = alias_parent.path().join("link");
    std::os::unix::fs::symlink(Path::new(&created.path), &link).unwrap();

    h.manager.on_session_activity(Arc::new({
        let cwd = link.join("src").display().to_string();
        move || {
            vec![SessionActivity {
                worktree_id: None,
                cwd: cwd.clone(),
                at: "2026-10-01T00:00:00.000Z".into(),
                live: true,
            }]
        }
    }));

    h.remove(&created.worktree_id, true, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a session reached through a symlink did not pin the checkout"
    );
    assert!(
        errors[0].0.contains("session is running"),
        "{}",
        errors[0].0
    );
    assert!(Path::new(&created.path).exists());
}

// ── #1385: idle worktrees, and a cleanup that removes only those ──────────────────────────────

fn idle_of(rows: &[WorktreeInfo], worktree_id: &str) -> Option<bool> {
    rows.iter()
        .find(|row| row.worktree_id == worktree_id)
        .unwrap_or_else(|| panic!("{worktree_id} missing from {rows:?}"))
        .idle
}

/// **Idle means ended and clean**: a fresh checkout nobody is in is idle, the main checkout never is,
/// a live session or an untracked file takes it away, and ending the session gives it back.
#[tokio::test]
async fn a_clean_worktree_nobody_is_in_is_idle_and_a_busy_or_dirty_one_is_not() {
    let root = TempDir::new("cadre-wt-idle");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/idle", &answers).await;
    let created = h.created_worktree();

    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));
    let primary = rows.iter().find(|row| row.is_primary).expect("main");
    assert_eq!(
        primary.idle, None,
        "the main checkout was offered for removal"
    );
    assert!(
        rows.iter().all(|row| row.disk_bytes.is_none()),
        "a plain listing measured a directory"
    );

    let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cwd, flag) = (created.path.clone(), Arc::clone(&live));
    h.manager.on_session_activity(Arc::new(move || {
        vec![SessionActivity {
            worktree_id: None,
            cwd: cwd.clone(),
            at: "2026-10-01T00:00:00.000Z".into(),
            live: flag.load(Ordering::SeqCst),
        }]
    }));
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a worktree with a conversation still running was idle"
    );
    live.store(false, Ordering::SeqCst);
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));

    std::fs::write(Path::new(&created.path).join("notes.txt"), "draft\n").unwrap();
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a worktree with an untracked file was idle"
    );
}

/// **A commit only this checkout has is work**: not idle until the base or a remote has it too.
#[tokio::test]
async fn an_unpushed_commit_keeps_a_worktree_from_being_idle_until_main_or_a_remote_has_it() {
    let root = TempDir::new("cadre-wt-unpushed");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/commit", &answers).await;
    let created = h.created_worktree();
    let wt = Path::new(&created.path);

    std::fs::write(wt.join("b.txt"), "b\n").unwrap();
    git(wt, &["add", "b.txt"]).await;
    git(wt, &["commit", "-m", "b"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a worktree with an unpushed commit was idle"
    );

    // Pushed to a remote: the commit is kept elsewhere, so the checkout is idle.
    let remote = TempDir::new("cadre-wt-remote");
    git(remote.path(), &["init", "--bare", "-b", "main"]).await;
    let url = remote.path().display().to_string();
    git(root.path(), &["remote", "add", "origin", &url]).await;
    git(wt, &["push", "origin", "feat/commit"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));

    // A second commit, and the base (not a remote) is what then holds it.
    std::fs::write(wt.join("c.txt"), "c\n").unwrap();
    git(wt, &["add", "c.txt"]).await;
    git(wt, &["commit", "-m", "c"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), None);
    git(root.path(), &["merge", "--ff-only", "feat/commit"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));
}

/// `sizes` measures the idle rows, and only those.
#[tokio::test]
async fn sizes_are_measured_for_idle_rows_only() {
    let root = TempDir::new("cadre-wt-size");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/size", &answers).await;
    let created = h.created_worktree();
    // Ignored output is part of what removing the checkout frees, so it is part of the size.
    let wt = Path::new(&created.path);
    std::fs::write(wt.join(".gitignore"), "target/\n").unwrap();
    git(wt, &["add", ".gitignore"]).await;
    git(wt, &["commit", "-m", "ignore"]).await;
    git(root.path(), &["merge", "--ff-only", "feat/size"]).await;
    std::fs::create_dir_all(wt.join("target")).unwrap();
    std::fs::write(wt.join("target/blob"), vec![0u8; 100_000]).unwrap();

    let rows = h.list_sized(&project_id, &answers).await;
    let row = rows
        .iter()
        .find(|row| row.worktree_id == created.worktree_id)
        .unwrap();
    assert_eq!(row.idle, Some(true), "{row:?}");
    assert!(
        row.disk_bytes.is_some_and(|bytes| bytes >= 100_000),
        "{:?}",
        row.disk_bytes
    );
    let primary = rows.iter().find(|row| row.is_primary).unwrap();
    assert_eq!(primary.disk_bytes, None, "the main checkout was measured");
}

/// **The cleanup's removal refuses anything that is not idle now, and its `force` means nothing**: an
/// untracked file and an unpushed commit both survive a `worktree.remove{onlyIfIdle, force}`, and
/// the refusal says what would have been lost.
#[tokio::test]
async fn only_if_idle_refuses_a_dirty_or_unpushed_worktree_even_when_forced() {
    let root = TempDir::new("cadre-wt-onlyidle");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/keep", &answers).await;
    let created = h.created_worktree();
    let wt = Path::new(&created.path);

    let scratch = wt.join("unsaved.txt");
    std::fs::write(&scratch, "work in progress\n").unwrap();
    h.remove_if_idle(&created.worktree_id, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a dirty worktree was removed by the cleanup"
    );
    assert_eq!(errors[0].1.as_deref(), Some("req-idle"));
    assert!(
        errors[0].0.contains("no longer idle") && errors[0].0.contains("uncommitted"),
        "{}",
        errors[0].0
    );
    assert!(scratch.exists(), "the uncommitted file was lost");

    git(wt, &["add", "unsaved.txt"]).await;
    git(wt, &["commit", "-m", "wip"]).await;
    h.remove_if_idle(&created.worktree_id, true, &answers).await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        2,
        "an unpushed worktree was removed by the cleanup"
    );
    assert!(errors[1].0.contains("1 commit"), "{}", errors[1].0);
    assert!(wt.exists());
    assert!(branch_exists(root.path(), "feat/keep").await);

    // Once main has the commit nothing is lost, and the cleanup removes it and its branch.
    git(root.path(), &["merge", "--ff-only", "feat/keep"]).await;
    h.remove_if_idle(&created.worktree_id, true, &answers).await;
    assert_eq!(answers.errors().len(), 2, "{:?}", answers.errors());
    assert!(!wt.exists());
    assert!(!branch_exists(root.path(), "feat/keep").await);
}

/// **Submodules count**: a worktree with an initialised submodule (this repository's `plugins/`
/// layout) is idle only while the submodule is clean and holds nothing its remote lacks — and once
/// it is, the cleanup removes it, which git refuses without `--force` for any worktree with
/// submodules.
#[tokio::test]
async fn a_dirty_or_unpushed_submodule_keeps_a_worktree_and_a_clean_one_is_removed() {
    let root = TempDir::new("cadre-wt-sub");
    let upstream = TempDir::new("cadre-wt-subsrc");
    init_repo(upstream.path()).await;
    init_repo(root.path()).await;
    let url = upstream.path().display().to_string();
    git(
        root.path(),
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            &url,
            "plugins",
        ],
    )
    .await;
    git(root.path(), &["commit", "-m", "plugins"]).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/sub", &answers).await;
    let created = h.created_worktree();
    let wt = Path::new(&created.path);
    git(
        wt,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
        ],
    )
    .await;
    let plugins = wt.join("plugins");
    git(&plugins, &["config", "user.email", "t@t.t"]).await;
    git(&plugins, &["config", "user.name", "t"]).await;

    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));

    // Untracked in the submodule.
    let stray = plugins.join("stray.txt");
    std::fs::write(&stray, "x\n").unwrap();
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a dirty plugins/ checkout was idle"
    );
    h.remove_if_idle(&created.worktree_id, false, &answers)
        .await;
    let errors = answers.errors();
    assert_eq!(errors.len(), 1, "a dirty submodule was removed");
    assert!(errors[0].0.contains("plugins"), "{}", errors[0].0);
    assert!(stray.exists());

    // Committed in the submodule, but not pushed: the commit lives only in this worktree's private
    // `modules/plugins` git dir, and removing the checkout would delete it.
    git(&plugins, &["add", "stray.txt"]).await;
    git(&plugins, &["checkout", "-b", "local-work"]).await;
    git(&plugins, &["commit", "-m", "local"]).await;
    git(&plugins, &["checkout", "--detach", "HEAD~1"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "an unpushed submodule commit was idle"
    );
    h.remove_if_idle(&created.worktree_id, false, &answers)
        .await;
    assert_eq!(
        answers.errors().len(),
        2,
        "an unpushed submodule was removed"
    );
    assert!(wt.exists());

    // Gone from the submodule: nothing is at risk, and the cleanup removes the checkout.
    git(&plugins, &["branch", "-D", "local-work"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));
    h.remove_if_idle(&created.worktree_id, false, &answers)
        .await;
    assert_eq!(answers.errors().len(), 2, "{:?}", answers.errors());
    assert!(
        !wt.exists(),
        "a clean worktree with a submodule was not removed"
    );
}

/// **What `status` and `HEAD` cannot see** (#1385, raised by an independent review): an edit to a
/// file marked `assume-unchanged`, and a commit held only by a worktree-private ref. Either keeps the
/// worktree, and the cleanup refuses it.
#[tokio::test]
async fn a_hidden_edit_or_a_worktree_private_ref_keeps_a_worktree() {
    let root = TempDir::new("cadre-wt-hidden");
    init_repo(root.path()).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/hidden", &answers).await;
    let created = h.created_worktree();
    let wt = Path::new(&created.path);

    git(wt, &["update-index", "--assume-unchanged", "a.txt"]).await;
    std::fs::write(wt.join("a.txt"), "edited but hidden\n").unwrap();
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "an edit hidden by assume-unchanged was idle"
    );
    h.remove_if_idle(&created.worktree_id, false, &answers)
        .await;
    assert_eq!(answers.errors().len(), 1, "a hidden edit was removed");
    assert!(answers.errors()[0].0.contains("assume-unchanged"));
    assert!(wt.exists());
    git(wt, &["checkout", "--", "a.txt"]).await;
    git(wt, &["update-index", "--no-assume-unchanged", "a.txt"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));

    // A commit only `refs/worktree/saved` holds: HEAD is back on main, the ref goes with the worktree.
    std::fs::write(wt.join("b.txt"), "b\n").unwrap();
    git(wt, &["add", "b.txt"]).await;
    git(wt, &["commit", "-m", "saved"]).await;
    git(wt, &["update-ref", "refs/worktree/saved", "HEAD"]).await;
    git(wt, &["reset", "--hard", "HEAD~1"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a commit held by a worktree-private ref was idle"
    );

    // The same commit held only by `refs/rewritten/*`, which `rebase -r` leaves per worktree.
    git(
        wt,
        &["update-ref", "refs/rewritten/onto", "refs/worktree/saved"],
    )
    .await;
    git(wt, &["update-ref", "-d", "refs/worktree/saved"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a commit held by refs/rewritten was idle"
    );
    git(wt, &["update-ref", "-d", "refs/rewritten/onto"]).await;
    let rows = h.list(&project_id, &answers).await;
    assert_eq!(idle_of(&rows, &created.worktree_id), Some(true));
}

/// **A deinitialised submodule still has a repository**, under the worktree's private `modules/`,
/// with whatever branches it had. Its directory is empty, so the walk cannot inspect it — and it
/// must refuse rather than delete it with the worktree.
#[tokio::test]
async fn a_deinitialised_submodule_with_its_repository_left_keeps_a_worktree() {
    let root = TempDir::new("cadre-wt-deinit");
    let upstream = TempDir::new("cadre-wt-deinitsrc");
    init_repo(upstream.path()).await;
    init_repo(root.path()).await;
    let url = upstream.path().display().to_string();
    git(
        root.path(),
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            &url,
            "plugins",
        ],
    )
    .await;
    git(root.path(), &["commit", "-m", "plugins"]).await;
    let h = Harness::new(&root, inert_watchers());
    let project_id = h.add_project(&root, None).await.project_id;
    let answers = Arc::new(Answers::default());
    h.create(&project_id, "feat/deinit", &answers).await;
    let created = h.created_worktree();
    let wt = Path::new(&created.path);
    git(
        wt,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
        ],
    )
    .await;
    let plugins = wt.join("plugins");
    git(&plugins, &["config", "user.email", "t@t.t"]).await;
    git(&plugins, &["config", "user.name", "t"]).await;
    git(&plugins, &["checkout", "-b", "local-work"]).await;
    git(&plugins, &["commit", "--allow-empty", "-m", "only here"]).await;
    git(&plugins, &["checkout", "--detach", "HEAD~1"]).await;
    git(wt, &["submodule", "deinit", "plugins"]).await;

    let rows = h.list(&project_id, &answers).await;
    assert_eq!(
        idle_of(&rows, &created.worktree_id),
        None,
        "a worktree holding a deinitialised submodule's repository was idle"
    );
    h.remove_if_idle(&created.worktree_id, false, &answers)
        .await;
    let errors = answers.errors();
    assert_eq!(
        errors.len(),
        1,
        "a deinitialised submodule's repository was deleted"
    );
    assert!(errors[0].0.contains("not checked out"), "{}", errors[0].0);
    assert!(wt.exists());
}
