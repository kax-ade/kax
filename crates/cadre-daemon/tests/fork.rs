//! `manager.fork.test.ts` — resuming a session from another machine's archive.
//!
//! A fork is the one path that branches a transcript on purpose, and it is the only caller of
//! `start_managed` that passes `forkSession`. Everything else (a rebind, an awakening) resumes *in
//! place*, because §3.3 measured that forking discards the session's file-history and undo state.
//!
//! # Mutation log
//!
//! Each mutation below was applied to the source and the suite re-run; what went red is recorded
//! verbatim.
//!
//! | mutation | tests that went red |
//! |---|---|
//! | the restorer never called | `restores_the_archive_before_starting_the_agent`, `restores_a_claude_archive…`, `reports_a_failed_restore…`, `ignores_a_fork…` |
//! | `forkSession` dropped from the Claude args | `restores_a_claude_archive…`, `builds_the_fork_command_line…` |
//! | Codex given the Claude arg shape | `uses_the_codex_resume_thread_id` |
//! | `parent_session_id` not threaded into `StartParams` | `archives_the_restored_session_with_its_parent` |
//! | the "already known" guard removed | `ignores_a_fork_for_a_session_it_already_runs` |
//! | the restorer's failure swallowed instead of reported | `reports_a_failed_restore_and_starts_nothing` |
//! | the empty-`cwd` refusal relaxed to a default | `refuses_a_fork_with_no_cwd` |
//! | the reservation reduced to a check — **the TypeScript's shape** | `two_concurrent_forks_for_one_id_restore_and_start_once` |

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{
    AdapterRegistry, Deps, ForkContext, ForkRestorer, SessionKeyStore, SessionManager,
};
use cadre_protocol::generated::{ArchiveVendorSchema, SessionForkEvent, Vendor};
use common::archive::{
    FailingForkRestorer, FixedLocate, RecordingArchiveClient, RecordingForkRestorer, TempDir,
    TestArchiveEnv,
};
use common::{spawn_args, Sink};
use serde_json::Value;

const T: &str = "2026-06-09T00:00:00.000Z";
/// Who every fork event below says asked for it (issue #875).
const REQUESTER: &str = "u-owner";

struct Built {
    manager: SessionManager,
    adapter: Arc<FakeAdapter>,
    client: Arc<RecordingArchiveClient>,
    out: Sink,
    _dir: TempDir,
}

fn build(
    vendor: Vendor,
    adapter_id: &str,
    restorer: Option<Arc<dyn ForkRestorer>>,
    with_archive: bool,
) -> Built {
    let dir = TempDir::new("cadre-manager-fork");
    let transcript = dir.write("session.jsonl", b"{\"type\":\"restored\"}\n");
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: adapter_id.to_string(),
        vendor: Some(vendor),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let client = RecordingArchiveClient::shared();
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    deps.session_key_store = Arc::new(SessionKeyStore::new());
    deps.locate_transcript = Some(FixedLocate::at(transcript) as Arc<_>);
    deps.archive_locate_attempts = 1;
    deps.restore_fork_transcript = restorer;
    if with_archive {
        deps.archive = Some(TestArchiveEnv::new(Arc::clone(&client) as Arc<_>) as Arc<_>);
    }
    let manager = SessionManager::new(deps);
    // The requester `event` names owns the machine, so every case below that is not about the role
    // gate passes it. See the issue #875 cases at the bottom for the ones that are.
    manager.set_machine_owner(REQUESTER);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Built {
        manager,
        adapter,
        client,
        out,
        _dir: dir,
    }
}

fn event(vendor: ArchiveVendorSchema, new_session_id: &str, cwd: Option<&str>) -> SessionForkEvent {
    SessionForkEvent {
        r#type: SessionForkEvent::TYPE.to_string(),
        archive_session_id: "s-old".to_string(),
        new_session_id: new_session_id.to_string(),
        parent_session_id: "s-old".to_string(),
        vendor,
        cwd: cwd.map(str::to_string),
        workspace_id: "w-1".to_string(),
        requested_by: Some(REQUESTER.to_string()),
    }
}

fn ctx(binding: Option<&str>) -> ForkContext {
    ForkContext {
        machine_id: "m-1".to_string(),
        machine_secret_key: "machine-secret".to_string(),
        binding_id: binding.map(str::to_string),
    }
}

#[tokio::test]
async fn restores_a_claude_archive_and_resumes_the_new_id() {
    let dir = TempDir::new("cadre-fork-restored");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );
    let fork = event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo"));

    b.manager
        .handle_session_fork(&fork, &ctx(Some("b-1")))
        .await;

    let seen = restorer.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].0, fork, "the event verbatim");
    assert_eq!(
        (seen[0].1.as_str(), seen[0].2.as_str()),
        ("m-1", "machine-secret")
    );

    let starts = b.adapter.starts();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].cwd, "C:\\repo");
    // A fork is the one resume that branches on purpose, so `forkSession` belongs here and nowhere
    // else; the new id is both what is resumed and what the transcript will be stemmed on.
    assert_eq!(
        starts[0].args.get("resume"),
        Some(&Value::String("s-new".to_string()))
    );
    assert_eq!(starts[0].args.get("forkSession"), Some(&Value::Bool(true)));
    assert_eq!(
        starts[0].args.get("sessionId"),
        Some(&Value::String("s-new".to_string()))
    );
    // The relay binding the fork arrived on owns the session, so the forwarder for that binding
    // publishes it.
    assert_eq!(
        b.manager
            .list_session_summaries_for("b-1")
            .into_iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>(),
        vec!["s-new".to_string()]
    );
    b.manager.stop_all().await;
}

/// The restore has to happen **before** the CLI is asked to resume from it, or `--resume` names a
/// file that does not exist yet.
#[tokio::test]
async fn restores_the_archive_before_starting_the_agent() {
    let dir = TempDir::new("cadre-fork-order");
    let restored = dir.join("restored.jsonl");
    let restorer = RecordingForkRestorer::writing(restored.clone());
    let b = build(Vendor::Claude, "claude", Some(restorer as Arc<_>), true);

    // `FakeAdapter` records its starts; the file is on disk by the time the first one happens, which
    // is the only ordering this can be asserted from outside.
    assert!(!restored.exists());
    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    assert!(restored.exists(), "the transcript was written");
    assert_eq!(b.adapter.starts().len(), 1);
    b.manager.stop_all().await;
}

#[tokio::test]
async fn uses_the_codex_resume_thread_id() {
    let dir = TempDir::new("cadre-fork-codex");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Codex,
        "codex-app-server",
        Some(restorer as Arc<_>),
        true,
    );
    let id = "11111111-2222-4333-8444-555555555555";

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Codex, id, Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    let starts = b.adapter.starts();
    assert_eq!(starts.len(), 1);
    assert_eq!(
        starts[0].args.get("resumeThreadId"),
        Some(&Value::String(id.to_string()))
    );
    // Codex resumes a *thread*: the Claude spelling would name a file that does not exist for it.
    assert!(!starts[0].args.contains_key("resume"));
    assert!(!starts[0].args.contains_key("forkSession"));
    b.manager.stop_all().await;
}

#[tokio::test]
async fn archives_the_restored_session_with_its_parent() {
    let dir = TempDir::new("cadre-fork-archive");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(Vendor::Claude, "claude", Some(restorer as Arc<_>), true);

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;
    b.manager.await_archiver_start("s-new").await;

    let creates = b.client.creates();
    assert_eq!(creates.len(), 1);
    assert_eq!(creates[0].session_id, "s-new");
    assert_eq!(creates[0].machine_id.as_deref(), Some("m-1"));
    assert_eq!(creates[0].parent_session_id.as_deref(), Some("s-old"));
    b.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_fork_with_no_cwd() {
    let dir = TempDir::new("cadre-fork-nocwd");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", None),
            &ctx(None),
        )
        .await;

    assert!(
        b.out.error_text().contains("fork restore requires cwd"),
        "{}",
        b.out.error_text()
    );
    assert!(
        restorer.seen().is_empty(),
        "nothing was downloaded for a fork that cannot land"
    );
    assert!(b.adapter.starts().is_empty());
    b.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_fork_with_no_archive_client() {
    let dir = TempDir::new("cadre-fork-noarchive");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(Vendor::Claude, "claude", Some(restorer as Arc<_>), false);

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    assert!(
        b.out
            .error_text()
            .contains("archive fork requires archive client"),
        "{}",
        b.out.error_text()
    );
    assert!(b.adapter.starts().is_empty());
    b.manager.stop_all().await;
}

#[tokio::test]
async fn reports_a_failed_restore_and_starts_nothing() {
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::new(FailingForkRestorer("no grant unwrap")) as Arc<_>),
        true,
    );

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    assert!(
        b.out.error_text().contains("no grant unwrap"),
        "{}",
        b.out.error_text()
    );
    // A partially-restored transcript resumed by a CLI is worse than a failed restore, because the
    // user cannot tell.
    assert!(b.adapter.starts().is_empty());
    b.manager.stop_all().await;
}

/// A fork whose id this daemon already runs is a **repeat**, not a second session: forking it again
/// would put two CLIs on one transcript, which is exactly what a fork exists to avoid.
#[tokio::test]
async fn ignores_a_fork_for_a_session_it_already_runs() {
    let dir = TempDir::new("cadre-fork-repeat");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );
    let fork = event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo"));

    b.manager.handle_session_fork(&fork, &ctx(None)).await;
    b.manager.handle_session_fork(&fork, &ctx(None)).await;

    assert_eq!(restorer.seen().len(), 1);
    assert_eq!(b.adapter.starts().len(), 1);
    b.manager.stop_all().await;
}

/// Two forks naming the same new id **at once** must produce one session, not two CLIs on one
/// transcript.
///
/// The sequential guard cannot catch this: nothing is registered under the new id until
/// `start_managed` finishes, and both callers are parked in the archive download long before that.
#[tokio::test]
async fn two_concurrent_forks_for_one_id_restore_and_start_once() {
    let dir = TempDir::new("cadre-fork-concurrent");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );
    let fork = event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo"));

    let first = b.manager.clone();
    let second = b.manager.clone();
    let (a, c) = (fork.clone(), fork.clone());
    tokio::join!(
        async move { first.handle_session_fork(&a, &ctx(None)).await },
        async move { second.handle_session_fork(&c, &ctx(None)).await },
    );

    assert_eq!(restorer.seen().len(), 1, "one download");
    assert_eq!(b.adapter.starts().len(), 1, "one CLI");
    b.manager.stop_all().await;
}

/// …and a refused fork releases the reservation, so it can be retried once the cause is fixed.
#[tokio::test]
async fn a_refused_fork_can_be_retried() {
    let dir = TempDir::new("cadre-fork-retry");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );

    // Refused: no cwd.
    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", None),
            &ctx(None),
        )
        .await;
    // The same id, now with somewhere to land.
    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    assert_eq!(restorer.seen().len(), 1);
    assert_eq!(b.adapter.starts().len(), 1);
    b.manager.stop_all().await;
}

/// A daemon with no fork restorer configured says so, rather than starting a CLI on a transcript
/// that was never written.
#[tokio::test]
async fn refuses_a_fork_with_no_restorer() {
    let b = build(Vendor::Claude, "claude", None, true);

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    assert!(
        b.out
            .error_text()
            .contains("archive fork requires a fork restorer"),
        "{}",
        b.out.error_text()
    );
    assert!(b.adapter.starts().is_empty());
    b.manager.stop_all().await;
}

/// The daemon-built fork command line is not the caller's, so the reserved-flag gates are not
/// re-run — but the args it builds must still be exactly the daemon-owned set.
#[tokio::test]
async fn builds_the_fork_command_line_from_daemon_owned_keys_only() {
    let dir = TempDir::new("cadre-fork-args");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(Vendor::Claude, "claude", Some(restorer as Arc<_>), true);

    b.manager
        .handle_session_fork(
            &event(ArchiveVendorSchema::Claude, "s-new", Some("C:\\repo")),
            &ctx(None),
        )
        .await;

    let starts = b.adapter.starts();
    let mut keys: Vec<&str> = starts[0].args.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["forkSession", "resume", "sessionId"]);
    // Nothing from a `SpawnArgs` default leaked into the binding either.
    let binding = b.manager.binding_of("s-new").expect("a live binding");
    assert!(binding.model.is_none());
    assert!(binding.endpoint.is_none());
    let _ = spawn_args();
    b.manager.stop_all().await;
}

// ---------------------------------------------------------------------------------------------
// Issue #875: a fork is authorized like a spawn
// ---------------------------------------------------------------------------------------------

/// Run one fork and answer what it left behind: the error text, how many restores, how many starts.
async fn fork_outcome(
    configure: impl FnOnce(&SessionManager),
    fork: SessionForkEvent,
    refuse_under: Option<std::path::PathBuf>,
) -> (String, usize, usize) {
    let dir = TempDir::new("cadre-fork-authz");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = match refuse_under {
        None => build(
            Vendor::Claude,
            "claude",
            Some(Arc::clone(&restorer) as Arc<_>),
            true,
        ),
        Some(under) => build_refusing(under, Arc::clone(&restorer) as Arc<_>),
    };
    configure(&b.manager);
    b.manager.handle_session_fork(&fork, &ctx(None)).await;
    let outcome = (
        b.out.error_text(),
        restorer.seen().len(),
        b.adapter.starts().len(),
    );
    b.manager.stop_all().await;
    outcome
}

/// `build`, with a state directory the daemon refuses to run a session in.
fn build_refusing(under: std::path::PathBuf, restorer: Arc<dyn ForkRestorer>) -> Built {
    let dir = TempDir::new("cadre-manager-fork-refusing");
    let transcript = dir.write("session.jsonl", b"{\"type\":\"restored\"}\n");
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_string(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let client = RecordingArchiveClient::shared();
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    deps.session_key_store = Arc::new(SessionKeyStore::new());
    deps.locate_transcript = Some(FixedLocate::at(transcript) as Arc<_>);
    deps.archive_locate_attempts = 1;
    deps.restore_fork_transcript = Some(restorer);
    deps.archive = Some(TestArchiveEnv::new(Arc::clone(&client) as Arc<_>) as Arc<_>);
    deps.refuse_cwd_under = vec![under];
    let manager = SessionManager::new(deps);
    manager.set_machine_owner(REQUESTER);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Built {
        manager,
        adapter,
        client,
        out,
        _dir: dir,
    }
}

/// **Exploit case.** Before the fix the fork handler had no requester at all, so a relay's
/// `session.fork` started an agent for whoever the relay let through -- including a user this
/// machine had never shared with, or had explicitly revoked.
#[tokio::test]
async fn a_fork_by_a_user_with_no_role_here_is_refused() {
    let mut fork = event(ArchiveVendorSchema::Claude, "s-new", Some("/repo"));
    fork.requested_by = Some("u-stranger".to_string());
    let (errors, restores, starts) = fork_outcome(|_| {}, fork, None).await;
    assert!(errors.contains("not shared with you"), "{errors}");
    assert_eq!(
        (restores, starts),
        (0, 0),
        "nothing may be restored or started"
    );
}

/// **Exploit case.** An observer may watch this machine, and starting an agent is not watching.
#[tokio::test]
async fn a_fork_by_an_observer_is_refused() {
    let mut fork = event(ArchiveVendorSchema::Claude, "s-new", Some("/repo"));
    fork.requested_by = Some("u-observer".to_string());
    let (errors, restores, starts) = fork_outcome(
        |manager| manager.set_default_role("u-observer", cadre_protocol::generated::Role::Observer),
        fork,
        None,
    )
    .await;
    assert!(errors.contains("observer role is read-only"), "{errors}");
    assert_eq!((restores, starts), (0, 0));
}

/// **Exploit case.** A fork that does not say who asked -- an older relay's -- is refused rather than
/// run on nobody's authority.
#[tokio::test]
async fn a_fork_that_names_no_requester_is_refused() {
    let mut fork = event(ArchiveVendorSchema::Claude, "s-new", Some("/repo"));
    fork.requested_by = None;
    let (errors, restores, starts) = fork_outcome(|_| {}, fork, None).await;
    assert!(errors.contains("must say who asked"), "{errors}");
    assert_eq!((restores, starts), (0, 0));
}

/// **Exploit case.** The spawn's state-directory refusal applies to a fork too, which it did not.
#[tokio::test]
async fn a_fork_into_the_state_directory_is_refused() {
    let state = TempDir::new("cadre-fork-statedir");
    let cwd = state.join("accounts");
    let fork = event(
        ArchiveVendorSchema::Claude,
        "s-new",
        Some(&cwd.to_string_lossy()),
    );
    let (errors, restores, starts) = fork_outcome(|_| {}, fork, Some(state.join(""))).await;
    assert!(errors.contains("CADRE's own state directory"), "{errors}");
    assert_eq!((restores, starts), (0, 0));
}

/// **Guard case.** A collaborator may fork, and the resumed session is theirs rather than nobody's:
/// they can grant roles on it, which only a session's owner may do.
#[tokio::test]
async fn a_fork_by_a_collaborator_runs_and_is_owned_by_them() {
    let dir = TempDir::new("cadre-fork-collab");
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&restorer) as Arc<_>),
        true,
    );
    b.manager
        .set_default_role("u-collab", cadre_protocol::generated::Role::Collaborator);
    let mut fork = event(ArchiveVendorSchema::Claude, "s-collab", Some("/repo"));
    fork.requested_by = Some("u-collab".to_string());
    b.manager.handle_session_fork(&fork, &ctx(None)).await;
    assert_eq!(b.adapter.starts().len(), 1, "{}", b.out.error_text());

    let replies = Sink::new();
    b.manager
        .handle(
            cadre_protocol::generated::ClientCommand::RoleGrant(
                cadre_protocol::generated::RoleGrant {
                    r#type: cadre_protocol::generated::RoleGrant::TYPE.to_string(),
                    session_id: "s-collab".to_string(),
                    user_id: "u-other".to_string(),
                    role: cadre_protocol::generated::Role::Observer,
                },
            ),
            &common::ctx("relay:m-1:u-collab", Some(("u-collab", "Collab")), &replies),
        )
        .await;
    assert!(
        replies.errors().is_empty(),
        "the requester does not own the session it forked: {:?}",
        replies.errors()
    );
    b.manager.stop_all().await;
}

/// A restorer that stalls until the test lets it go, so a revocation can land mid-restore.
struct GatedRestorer {
    inner: Arc<RecordingForkRestorer>,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[async_trait::async_trait]
impl ForkRestorer for GatedRestorer {
    async fn restore(
        &self,
        event: &SessionForkEvent,
        deps: &cadre_daemon::ForkRestoreDeps,
    ) -> Result<std::path::PathBuf, String> {
        self.entered.notify_one();
        self.release.notified().await;
        self.inner.restore(event, deps).await
    }
}

/// **Exploit case** (independent review of #875). The role is asked again after the restore, which
/// awaits a download: a revocation that landed meanwhile stops the launch rather than being
/// outranked by the owner grant the fork would have given.
#[tokio::test]
async fn a_revocation_during_the_restore_stops_the_launch() {
    let dir = TempDir::new("cadre-fork-revoked-mid-restore");
    let gated = Arc::new(GatedRestorer {
        inner: RecordingForkRestorer::writing(dir.join("restored.jsonl")),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let b = build(
        Vendor::Claude,
        "claude",
        Some(Arc::clone(&gated) as Arc<_>),
        true,
    );
    b.manager
        .set_default_role("u-collab", cadre_protocol::generated::Role::Collaborator);
    let mut fork = event(ArchiveVendorSchema::Claude, "s-late", Some("/repo"));
    fork.requested_by = Some("u-collab".to_string());

    let manager = b.manager.clone();
    let running = tokio::spawn(async move { manager.handle_session_fork(&fork, &ctx(None)).await });
    gated.entered.notified().await;
    b.manager.revoke_default_role("u-collab");
    gated.release.notify_one();
    running.await.expect("the fork task");

    assert!(
        b.out.error_text().contains("not shared with you"),
        "{}",
        b.out.error_text()
    );
    assert!(
        b.adapter.starts().is_empty(),
        "a revoked requester's fork was launched"
    );
    b.manager.stop_all().await;
}

/// **Exploit case** (independent review of #875). The new id names the transcript file the restore
/// writes, so one with a separator or `..` in it is refused before anything is downloaded.
#[tokio::test]
async fn a_fork_whose_new_id_is_a_path_is_refused() {
    for id in ["../escape", "/abs/victim", "a/b", "..", ".hidden"] {
        let fork = event(ArchiveVendorSchema::Claude, id, Some("/repo"));
        let (errors, restores, starts) = fork_outcome(|_| {}, fork, None).await;
        assert!(errors.contains("new session id"), "{id}: {errors}");
        assert_eq!((restores, starts), (0, 0), "{id}");
    }
}
