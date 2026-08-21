//! `session.setDone` — the Done gesture's daemon half.
//!
//! Spec `docs/superpowers/specs/2026-08-22-session-done-design.md` §3.2 and §3.4. Four properties
//! carry the feature and each has a case below: the write is **gated** (D3), it is **refused while
//! something is executing the conversation** — `state != dead`, not `status` — but never refused in
//! the un-doing direction (D4), the flag **rides the summary** `emit_lifecycle` already broadcasts,
//! and it **survives a restart** (D9) — which is the whole reason there is a file at all, since the
//! closest precedent (`session.rename`) persists nothing.
//!
//! The axis of D4 is worth stating here because it is the one thing a reader is likely to get wrong.
//! `status` says whether the *conversation* is ongoing and stays `running` while nothing at all is
//! executing it; `state` is the "what is running this now" question, and its `dead` value is the
//! resting condition of a healthy session — precisely the one somebody wants to file. Two cases below
//! (`the_gate_reads_the_derived_state_and_not_the_stored_placeholder` and
//! `a_session_whose_status_is_running_but_state_is_dead_can_be_filed`) exist only to pin that.
//!
//! There is no new event type here on purpose, so most of these assertions read the `SessionSummary`
//! out of a `session.lifecycle` or out of `list_session_summaries`.

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use cadre_daemon::testing::{FakeAdapter, FixedProbe};
use cadre_daemon::{AgentAdapter, SpawnOptions};
use cadre_daemon_support::done::{DoneStore, JsonDoneStore};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, Role, RoleGrant, SessionOccupant, SessionOccupantKind,
    SessionSetDone, SessionState, SessionStatus, SessionSummary, Vendor,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

const ALICE: (&str, &str) = ("u-a", "Alice");
const OBS: (&str, &str) = ("u-obs", "Obs");

fn set_done(session_id: &str, done: bool) -> ClientCommand {
    ClientCommand::SessionSetDone(SessionSetDone {
        r#type: SessionSetDone::TYPE.to_string(),
        session_id: session_id.to_string(),
        done,
        request_id: None,
    })
}

/// Every `SessionSummary` this sink saw on a `session.lifecycle`, in order.
fn broadcast_summaries(sink: &Sink) -> Vec<SessionSummary> {
    sink.events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionLifecycle(l) => Some(l.summary),
            _ => None,
        })
        .collect()
}

fn temp_store(name: &str) -> (PathBuf, Arc<dyn DoneStore>) {
    let dir = std::env::temp_dir().join(format!("cadre-done-daemon-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("done.json");
    (path.clone(), Arc::new(JsonDoneStore::new(path)))
}

/// A store that counts its writes, for the one property a file cannot show: that an idempotent
/// command does **not** write. Filesystem timestamps have coarse resolution, so two writes
/// microseconds apart are indistinguishable on disk — the count is the only honest witness.
struct CountingStore {
    inner: Arc<dyn DoneStore>,
    saves: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl DoneStore for CountingStore {
    async fn load(&self) -> Result<Vec<String>, cadre_daemon_support::done::DoneStoreError> {
        self.inner.load().await
    }

    async fn save(
        &self,
        session_ids: &[String],
    ) -> Result<(), cadre_daemon_support::done::DoneStoreError> {
        self.saves.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.save(session_ids).await
    }
}

fn mirror_factory(adapter: Arc<FakeAdapter>) -> cadre_daemon::MirrorFactory {
    Arc::new(move |_offset| {
        let adapter = adapter.clone();
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

/// One spawned session (`s-1`) whose agent has since exited, so its derived state is `dead` and D4's
/// precondition is satisfied.
async fn ended_session(options: HarnessOptions) -> Harness {
    let h = Harness::build(options);
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.mark_status("s-1", SessionStatus::Ended);
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Dead);
    h.out.clear();
    h
}

fn summary_of(h: &Harness, session_id: &str) -> SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == session_id)
        .expect("summary")
}

// ------------------------------------------------------------------- the gate

/// D3: `refuse_observer`, the refusal every write in this daemon shares.
///
/// This is the property that makes the flag worth keeping daemon-side at all. A client-side filter
/// would need no permission, so "an observer must not re-file somebody else's work" is only
/// expressible because the state is here.
#[tokio::test]
async fn an_observer_is_refused_and_the_flag_does_not_move() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(
        ClientCommand::RoleGrant(RoleGrant {
            r#type: RoleGrant::TYPE.to_string(),
            session_id: "s-1".to_string(),
            user_id: OBS.0.to_string(),
            role: Role::Observer,
        }),
        &quiet_ctx("c-a", Some(ALICE)),
    )
    .await;

    let replies = Sink::new();
    h.manager.handle(set_done("s-1", true), &ctx("c-obs", Some(OBS), &replies)).await;

    assert_eq!(replies.errors(), vec!["observer role is read-only".to_string()]);
    assert_eq!(summary_of(&h, "s-1").done, None, "a refused gesture changes nothing");
}

/// D3 applies to **both** directions, and D4's "clearing is always allowed" does not overrule it.
///
/// The two rules are about different things and are easy to read as one: D4 says *liveness* never
/// blocks the way out of done, because a filed conversation that gets awakened has to be
/// recoverable. D3 says an observer cannot write. Un-filing somebody else's session is a write to
/// shared state exactly as filing it is, so an observer is refused here too.
///
/// Written because an independent review read the two together as a contract violation. It is not
/// one -- but nothing pinned the interaction, which is why it was arguable.
#[tokio::test]
async fn an_observer_cannot_clear_a_flag_either() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-1").done, Some(true), "precondition: it is filed");

    h.manager.handle(
        ClientCommand::RoleGrant(RoleGrant {
            r#type: RoleGrant::TYPE.to_string(),
            session_id: "s-1".to_string(),
            user_id: OBS.0.to_string(),
            role: Role::Observer,
        }),
        &quiet_ctx("c-a", Some(ALICE)),
    )
    .await;

    let replies = Sink::new();
    h.manager.handle(set_done("s-1", false), &ctx("c-obs", Some(OBS), &replies)).await;

    assert_eq!(replies.errors(), vec!["observer role is read-only".to_string()]);
    assert_eq!(summary_of(&h, "s-1").done, Some(true), "the flag is untouched");
}

/// D4, the `alive` half: filing something an agent is executing hides work in progress.
#[tokio::test]
async fn an_alive_session_is_refused_with_a_reason() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);

    let replies = Sink::new();
    h.manager.handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies)).await;

    assert_eq!(
        replies.errors(),
        vec!["an agent is running this conversation right now -- stop it or let it finish before \
              marking it done"
            .to_string()]
    );
    assert_eq!(summary_of(&h, "s-1").done, None);
}

/// D4, the `occupied` half: a process CADRE does not manage is executing this transcript, so filing
/// it would hide somebody else's work in progress. The refusal names the occupant, because that is
/// what the reader has to act on.
#[tokio::test]
async fn an_occupied_session_is_refused_and_the_occupant_is_named() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(4821),
            cwd: Some("/x".to_string()),
            detail: None,
            proc_start: None,
        }))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
    );
    assert_eq!(summary_of(&h, "mirror-1").state, SessionState::Occupied);

    let replies = Sink::new();
    h.manager.handle(set_done("mirror-1", true), &ctx("c-a", Some(ALICE), &replies)).await;

    assert!(
        h.out.error_text().is_empty() && replies.error_text().contains("pid 4821"),
        "refused to the asker, naming the process: {}",
        replies.error_text()
    );
    assert_eq!(summary_of(&h, "mirror-1").done, None);
}

/// **The axis is the derived one.** `discovered_summary` stores `state: occupied` as a placeholder
/// that `publishable` overwrites on every emit, so a gate reading `summary.state` would refuse every
/// discovered mirror — the whole target population — while the reader's own row said `dead`.
///
/// This mirror has no occupant, so its derived state is `dead` and it files cleanly. It is also the
/// case that reads most like the real one: an idle transcript nobody is executing.
#[tokio::test]
async fn the_gate_reads_the_derived_state_and_not_the_stored_placeholder() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
    );
    // What a reader sees, which is the derived value. The *stored* field underneath it is `occupied`
    // (`discovered_summary`'s placeholder) — not observable from out here, which is exactly why the
    // fence has to be the command succeeding rather than an assertion on the row.
    assert_eq!(summary_of(&h, "mirror-1").state, SessionState::Dead);

    let replies = Sink::new();
    h.manager.handle(set_done("mirror-1", true), &ctx("c-a", Some(ALICE), &replies)).await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
}

/// `status` is **not** the axis. A discovered mirror keeps `status: running` for as long as its
/// transcript is warm, so a gate on that would refuse the very sessions this feature exists for.
#[tokio::test]
async fn a_session_whose_status_is_running_but_state_is_dead_can_be_filed() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
    );
    let before = summary_of(&h, "mirror-1");
    assert_eq!(before.status, SessionStatus::Running, "the conversation is ongoing");
    assert_eq!(before.state, SessionState::Dead, "but nothing is executing it");

    h.manager.handle(set_done("mirror-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
}

/// **The recovery path**, and the asymmetry D4 turns on: un-marking is always allowed, because a
/// session that was filed and has since been awakened must not be stuck as done.
#[tokio::test]
async fn un_marking_a_live_session_is_allowed() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-1").done, Some(true));

    // Awakened: the very case the exception exists for. A spawned session whose status goes back to
    // `running` derives as `alive`, which is what `done: true` would now be refused for.
    h.manager.mark_status("s-1", SessionStatus::Running);
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);
    let replies = Sink::new();
    h.manager.handle(set_done("s-1", false), &ctx("c-a", Some(ALICE), &replies)).await;

    assert_eq!(replies.errors(), Vec::<String>::new(), "un-doing is never refused");
    assert_eq!(summary_of(&h, "s-1").done, None);
}

/// Answered by name, as `session.rename` answers it — never dropped.
#[tokio::test]
async fn an_unknown_session_is_answered_rather_than_dropped() {
    let h = Harness::build(HarnessOptions::default());
    let asker = Sink::new();
    h.manager.handle(set_done("s-nope", true), &ctx("c-a", Some(ALICE), &asker)).await;
    assert_eq!(asker.errors(), vec!["unknown session s-nope".to_string()]);
}

// ------------------------------------------------------- reaching the viewers

/// No new event type: the flag rides the `SessionSummary` that `emit_lifecycle` already broadcasts.
///
/// Named for the *summary*, not for "every viewer": the sink here is the manager's broadcast, so what
/// this can honestly assert is that the flag is on the row that goes out — the fan-out from there to
/// each connection is `on_event`'s, which this change does not touch. (An earlier name overclaimed;
/// pointed out by an independent review.)
#[tokio::test]
async fn the_flag_rides_the_broadcast_lifecycle_summary() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;

    let seen: Vec<Option<bool>> = broadcast_summaries(&h.out).iter().map(|s| s.done).collect();
    assert_eq!(seen, vec![Some(true)], "one broadcast, carrying the flag");
}

/// **`publishable` re-derives `state`, `occupant` and `tracked` on every emit, and `done` must not
/// join that set.**
///
/// The failure this pins is silent: had the flag been derived beside the other three, the very next
/// broadcast would overwrite what the user chose. So a second emit is forced (`refresh_liveness`
/// re-publishes) and the flag is read back off both the broadcast and a fresh `session.list`.
#[tokio::test]
async fn the_flag_survives_publishables_re_derivation() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();

    // Anything that re-publishes the row. `mark_status` goes through `publishable` exactly as
    // `emit_lifecycle` does.
    h.manager.mark_status("s-1", SessionStatus::Error);

    assert_eq!(
        broadcast_summaries(&h.out).iter().map(|s| s.done).collect::<Vec<_>>(),
        vec![Some(true)],
        "a later broadcast still carries the flag"
    );
    assert_eq!(summary_of(&h, "s-1").done, Some(true), "and so does session.list"
    );
}

/// Absent, not `false` — spec §3.1, so a roster nobody has filed carries no extra key per row.
#[tokio::test]
async fn clearing_the_flag_omits_the_field_rather_than_writing_false() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(set_done("s-1", false), &quiet_ctx("c-a", Some(ALICE))).await;

    let summary = summary_of(&h, "s-1");
    assert_eq!(summary.done, None);
    let json = serde_json::to_value(&summary).expect("serialise");
    assert!(json.get("done").is_none(), "the key is omitted, not sent as false");
}

// --------------------------------------------------------------- persistence

/// D9: the flag is written through on the gesture, not at shutdown.
#[tokio::test]
async fn filing_a_session_writes_it_to_the_store() {
    let (path, store) = temp_store("write-through");
    let h = ended_session(HarnessOptions { done_store: Some(store.clone()), ..HarnessOptions::default() })
        .await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;

    assert!(path.exists(), "the gesture wrote the file");
    assert_eq!(store.load().await.expect("load"), vec!["s-1".to_string()]);

    // And un-doing removes it, rather than leaving a stale id to be rehydrated next boot.
    h.manager.handle(set_done("s-1", false), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(store.load().await.expect("load"), Vec::<String>::new());
}

/// **The point of the whole store**: a *mirrored* session's id is derived from its transcript, so it
/// is the same id after a restart, and this is the path on which the flag comes back.
///
/// `register_deferred_mirror` is the restart shape rather than an artificial one: on a real boot
/// discovery re-registers every transcript it finds, and it does so synchronously under the state
/// lock — which is exactly why the flags are read from disk *before* this and never during it.
#[tokio::test]
async fn a_filed_mirror_is_still_filed_after_a_restart() {
    let (_, store) = temp_store("restart");

    // Daemon one: file the mirror away.
    {
        let h = Harness::build(HarnessOptions {
            done_store: Some(store.clone()),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_done_flags().await;
        h.manager.register_deferred_mirror(
            "mirror-1",
            "local",
            Vendor::Claude,
            "/x",
            mirror_factory(h.adapter.clone()),
            None,
            None,
            None,
            None,
        );
        // No `mark_status` needed: nothing is executing this transcript, so its derived state is
        // already `dead`. That is the ordinary condition of the sessions this feature is for.
        h.manager.handle(set_done("mirror-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
        assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
    }

    // Daemon two: a fresh manager, the same file, the same transcript re-discovered.
    let next = Harness::build(HarnessOptions {
        done_store: Some(store.clone()),
        session_ids: vec!["s-2"],
        ..HarnessOptions::default()
    });
    next.manager.hydrate_done_flags().await;
    next.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        mirror_factory(next.adapter.clone()),
        None,
        None,
        None,
        None,
    );
    assert_eq!(
        summary_of(&next, "mirror-1").done,
        Some(true),
        "the flag came back from the file"
    );
}

/// Rehydration is a *read at boot*, so a session registered before it would come back un-filed.
/// Pinned so the ordering in `cadred::daemon::start` cannot be quietly rearranged.
#[tokio::test]
async fn a_summary_built_before_the_flags_are_read_is_not_filed() {
    let (_, store) = temp_store("ordering");
    store.save(&["mirror-1".to_string()]).await.expect("save");

    let h = Harness::build(HarnessOptions {
        done_store: Some(store.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
    );
    assert_eq!(summary_of(&h, "mirror-1").done, None, "nothing was read yet");

    // Reading them afterwards does *not* retro-fit the row: rehydration happens where a summary is
    // built, and this one already was. That is why the boot order in `cadred::daemon::start` matters.
    h.manager.hydrate_done_flags().await;
    assert_eq!(summary_of(&h, "mirror-1").done, None, "an existing row is not revisited");
}

/// **A malformed file costs the flags, not the boot.** The opposite of `JsonProjectStore`, which
/// refuses — see `cadre_daemon_support::done::DoneStoreError` for why the two differ.
#[tokio::test]
async fn a_malformed_store_file_costs_the_flags_and_not_the_boot() {
    let (path, store) = temp_store("malformed");
    std::fs::write(&path, "{ not json at all").expect("write");

    let h = ended_session(HarnessOptions {
        done_store: Some(store.clone()),
        ..HarnessOptions::default()
    })
    .await;
    h.manager.hydrate_done_flags().await;

    // Booted, and serving.
    assert_eq!(summary_of(&h, "s-1").done, None);
    let replies = Sink::new();
    h.manager.handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies)).await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "s-1").done, Some(true));
    // The next write replaces the rubbish rather than appending to it.
    assert_eq!(store.load().await.expect("load"), vec!["s-1".to_string()]);
}

/// A manager wired with no store keeps the flag in memory, exactly as `session.rename` keeps a name.
/// Absent is a supported configuration, not a degraded one.
#[tokio::test]
async fn without_a_store_the_flag_still_works_in_memory() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.hydrate_done_flags().await;
    let replies = Sink::new();
    h.manager.handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies)).await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "s-1").done, Some(true));
}

/// D5: the command states a value rather than toggling one, so a retry is safe. It is also answered
/// — a caller waiting on the lifecycle must not wait forever — but it does not rewrite the file.
#[tokio::test]
async fn a_retried_command_is_answered_without_rewriting_the_file() {
    let (_, inner) = temp_store("idempotent");
    let saves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let store: Arc<dyn DoneStore> =
        Arc::new(CountingStore { inner, saves: Arc::clone(&saves) });
    let h =
        ended_session(HarnessOptions { done_store: Some(store), ..HarnessOptions::default() }).await;

    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(saves.load(std::sync::atomic::Ordering::SeqCst), 1);
    h.out.clear();

    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;

    assert_eq!(
        broadcast_summaries(&h.out).iter().map(|s| s.done).collect::<Vec<_>>(),
        vec![Some(true)],
        "the retry is still answered"
    );
    assert_eq!(
        saves.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "and the file was not written a second time"
    );
}

/// A store that will not write costs durability and nothing else: the flag is already applied, and
/// the failure is reported into the session's own stream — `open_binding`'s rule, one field over.
#[tokio::test]
async fn a_store_that_refuses_to_write_reports_without_undoing_the_flag() {
    struct Broken;

    #[async_trait::async_trait]
    impl DoneStore for Broken {
        async fn load(&self) -> Result<Vec<String>, cadre_daemon_support::done::DoneStoreError> {
            Ok(Vec::new())
        }

        async fn save(
            &self,
            _ids: &[String],
        ) -> Result<(), cadre_daemon_support::done::DoneStoreError> {
            Err(std::io::Error::other("disk is full").into())
        }
    }

    let h = ended_session(HarnessOptions {
        done_store: Some(Arc::new(Broken)),
        ..HarnessOptions::default()
    })
    .await;
    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;

    assert_eq!(summary_of(&h, "s-1").done, Some(true), "the gesture stands");
    assert!(
        h.out.error_text().contains("could not be saved"),
        "and the failure is reported: {}",
        h.out.error_text()
    );
}

/// **The last command is the last write.**
///
/// The state mutex orders the two mutations and can order nothing after them: each `save` runs on
/// whatever task delivered its command. So this store *stalls its first write until a second one has
/// finished* — the exact inversion the gate exists to make impossible. Ungated, `done: false` reaches
/// the disk first and the stalled `done: true` then overwrites it, leaving a file that says a session
/// is filed when the roster says it is not.
///
/// The stall has to time out rather than wait for ever, because when the gate *is* there the second
/// write cannot start until the first finishes — that is the property under test.
#[tokio::test]
async fn a_stalled_write_cannot_overwrite_a_newer_one() {
    struct StallFirst {
        inner: Arc<dyn DoneStore>,
        second_landed: Arc<tokio::sync::Notify>,
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl DoneStore for StallFirst {
        async fn load(&self) -> Result<Vec<String>, cadre_daemon_support::done::DoneStoreError> {
            self.inner.load().await
        }

        async fn save(
            &self,
            ids: &[String],
        ) -> Result<(), cadre_daemon_support::done::DoneStoreError> {
            let nth = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if nth == 0 {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(200),
                    self.second_landed.notified(),
                )
                .await;
                return self.inner.save(ids).await;
            }
            let out = self.inner.save(ids).await;
            self.second_landed.notify_waiters();
            out
        }
    }

    let (_, inner) = temp_store("race");
    let store: Arc<dyn DoneStore> = Arc::new(StallFirst {
        inner: Arc::clone(&inner),
        second_landed: Arc::new(tokio::sync::Notify::new()),
        calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let h = ended_session(HarnessOptions {
        done_store: Some(store),
        ..HarnessOptions::default()
    })
    .await;

    let first = quiet_ctx("c-a", Some(ALICE));
    let second = quiet_ctx("c-b", Some(ALICE));
    futures::join!(
        h.manager.handle(set_done("s-1", true), &first),
        h.manager.handle(set_done("s-1", false), &second),
    );

    let on_disk = inner.load().await.expect("load");
    let live = summary_of(&h, "s-1").done;
    assert_eq!(live, None, "the last command wins in memory");
    assert!(
        !on_disk.contains(&"s-1".to_string()),
        "the file ({on_disk:?}) disagrees with the roster ({live:?})"
    );
}

/// The cap: ids are minted without bound over a daemon's life, so the file has one.
///
/// Eviction is oldest-written first and costs **durability only** — the evicted session keeps its
/// in-memory flag, because clearing it would un-file a session in front of the user as a side effect
/// of somebody else filing theirs.
#[tokio::test]
async fn the_cap_evicts_the_oldest_flag_from_the_file_but_not_from_the_roster() {
    let (_, store) = temp_store("cap");
    let h = Harness::build(HarnessOptions {
        done_store: Some(store.clone()),
        done_cap: Some(1),
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(common::spawn_command(), &quiet_ctx("c-a", Some(ALICE))).await;
    h.settle().await;
    h.manager.mark_status("s-1", SessionStatus::Ended);
    h.manager.mark_status("s-2", SessionStatus::Ended);

    h.manager.handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(set_done("s-2", true), &quiet_ctx("c-a", Some(ALICE))).await;

    assert_eq!(store.load().await.expect("load"), vec!["s-2".to_string()], "the file holds one");
    assert_eq!(summary_of(&h, "s-1").done, Some(true), "the evicted row is not un-filed live");
    assert_eq!(summary_of(&h, "s-2").done, Some(true));
}
