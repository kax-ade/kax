//! `session.rename` and `session.setDone` — the two things a *person* chooses about a session.
//!
//! One mechanism, one table, one file of tests. `done` came first
//! (`docs/superpowers/specs/2026-08-22-session-done-design.md` §3.2 and §3.4) with a JSON store of its
//! own, and its spec named `session.rename` as the neighbouring bug it was deliberately not fixing:
//! in-memory only, ungated, and silently replaced by the directory basename on the next restart.
//! Fixing rename with a *second* store would have been two mechanisms for one class of data, so both
//! now live in `session_meta` inside `cadre.db`.
//!
//! What the cases below carry:
//!
//! * both writes are **gated** by `refuse_observer` (design D3, and now rename too — persisting a
//!   rename is what makes an observer's rename stick for everybody);
//! * `done: true` is **refused while something is executing the conversation** — `state != dead`, not
//!   `status` — but never refused in the un-doing direction (D4). Rename has no such gate: filing a
//!   running session hides work in progress, naming one describes it;
//! * both ride the `SessionSummary` `emit_lifecycle` already broadcasts, so there is no new event;
//! * both **survive a restart**, which is the whole reason there is a table;
//! * and the table's cap discards the row for a session **nobody can find** ahead of one the daemon
//!   has just registered (issue #369) — the row for a session that still exists but has not been
//!   seen yet loses its place in the queue and nothing else.
//!
//! The axis of D4 is worth stating here because it is the one thing a reader is likely to get wrong.
//! `status` says whether the *conversation* is ongoing and stays `running` while nothing at all is
//! executing it; `state` is the "what is running this now" question, and its `dead` value is the
//! resting condition of a healthy session — precisely the one somebody wants to file. Two cases below
//! (`the_gate_reads_the_derived_state_and_not_the_stored_placeholder` and
//! `a_session_whose_status_is_running_but_state_is_dead_can_be_filed`) exist only to pin that.

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use cadre_daemon::testing::{FakeAdapter, FixedProbe};
use cadre_daemon::{AgentAdapter, SpawnOptions};
use cadre_daemon_support::conversation::{ConversationStore, SqliteConversationStore};
use cadre_daemon_support::session_meta::{
    SessionMetaRecord, SessionMetaStore, SessionMetaStoreError,
};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, Role, RoleGrant, SessionOccupant, SessionOccupantKind,
    SessionRename, SessionSetDone, SessionState, SessionStatus, SessionSummary, Vendor,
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

fn rename(session_id: &str, name: &str) -> ClientCommand {
    rename_as(session_id, name, None)
}

/// A rename that carries a correlation key, which is the only way its refusal can be attributed.
fn rename_as(session_id: &str, name: &str, request_id: Option<&str>) -> ClientCommand {
    ClientCommand::SessionRename(SessionRename {
        r#type: SessionRename::TYPE.to_string(),
        session_id: session_id.to_string(),
        name: name.to_string(),
        request_id: request_id.map(str::to_string),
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

/// The real store, in a temp `cadre.db`. The path is returned separately so a test can **close this
/// handle and open a second one over the same file**, which is what a restart actually is — sharing
/// one open connection between two managers would prove only that they share a cache.
fn temp_store(name: &str) -> (PathBuf, Arc<SqliteConversationStore>) {
    let path = temp_db(name);
    (path.clone(), Arc::new(SqliteConversationStore::new(path)))
}

fn temp_db(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cadre-meta-daemon-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir.join("cadre.db")
}

fn open_store(path: &PathBuf) -> Arc<SqliteConversationStore> {
    Arc::new(SqliteConversationStore::new(path))
}

fn meta(store: &Arc<SqliteConversationStore>) -> Arc<dyn SessionMetaStore> {
    Arc::clone(store) as Arc<dyn SessionMetaStore>
}

async fn stored_ids(store: &Arc<SqliteConversationStore>) -> Vec<String> {
    store
        .load()
        .await
        .expect("load")
        .into_iter()
        .map(|record| record.session_id)
        .collect()
}

/// A store that counts its writes, for the one property a table cannot show: that an idempotent
/// command does **not** write. Two writes microseconds apart are indistinguishable in the rows — the
/// count is the only honest witness.
struct CountingStore {
    inner: Arc<dyn SessionMetaStore>,
    saves: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl SessionMetaStore for CountingStore {
    async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
        self.inner.load().await
    }

    async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
        self.saves.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.save(records).await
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

fn register_mirror(h: &Harness, session_id: &str, cwd: &str) {
    h.manager.register_deferred_mirror(
        session_id,
        "local",
        Vendor::Claude,
        cwd,
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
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
    grant_observer(&h).await;

    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", true), &ctx("c-obs", Some(OBS), &replies))
        .await;

    assert_eq!(
        replies.errors(),
        vec!["observer role is read-only".to_string()]
    );
    assert_eq!(
        summary_of(&h, "s-1").done,
        None,
        "a refused gesture changes nothing"
    );
}

async fn grant_observer(h: &Harness) {
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: OBS.0.to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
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
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(
        summary_of(&h, "s-1").done,
        Some(true),
        "precondition: it is filed"
    );

    grant_observer(&h).await;

    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", false), &ctx("c-obs", Some(OBS), &replies))
        .await;

    assert_eq!(
        replies.errors(),
        vec!["observer role is read-only".to_string()]
    );
    assert_eq!(
        summary_of(&h, "s-1").done,
        Some(true),
        "the flag is untouched"
    );
}

/// D4, the `alive` half: filing something an agent is executing hides work in progress.
#[tokio::test]
async fn an_alive_session_is_refused_with_a_reason() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);

    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies))
        .await;

    assert_eq!(
        replies.errors(),
        vec![
            "an agent is running this conversation right now -- stop it or let it finish before \
              marking it done"
                .to_string()
        ]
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
            process_name: None,
            pid: Some(4821),
            cwd: Some("/x".to_string()),
            detail: None,
            proc_start: None,
        }))),
        ..HarnessOptions::default()
    });
    register_mirror(&h, "mirror-1", "/x");
    assert_eq!(summary_of(&h, "mirror-1").state, SessionState::Occupied);

    let replies = Sink::new();
    h.manager
        .handle(
            set_done("mirror-1", true),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;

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
    register_mirror(&h, "mirror-1", "/x");
    // What a reader sees, which is the derived value. The *stored* field underneath it is `occupied`
    // (`discovered_summary`'s placeholder) — not observable from out here, which is exactly why the
    // fence has to be the command succeeding rather than an assertion on the row.
    assert_eq!(summary_of(&h, "mirror-1").state, SessionState::Dead);

    let replies = Sink::new();
    h.manager
        .handle(
            set_done("mirror-1", true),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
}

/// `status` is **not** the axis. A discovered mirror keeps `status: running` for as long as its
/// transcript is warm, so a gate on that would refuse the very sessions this feature exists for.
#[tokio::test]
async fn a_session_whose_status_is_running_but_state_is_dead_can_be_filed() {
    let h = Harness::build(HarnessOptions::default());
    register_mirror(&h, "mirror-1", "/x");
    let before = summary_of(&h, "mirror-1");
    assert_eq!(
        before.status,
        SessionStatus::Running,
        "the conversation is ongoing"
    );
    assert_eq!(
        before.state,
        SessionState::Dead,
        "but nothing is executing it"
    );

    h.manager
        .handle(set_done("mirror-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
}

/// **The recovery path**, and the asymmetry D4 turns on: un-marking is always allowed, because a
/// session that was filed and has since been awakened must not be stuck as done.
#[tokio::test]
async fn un_marking_a_live_session_is_allowed() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(summary_of(&h, "s-1").done, Some(true));

    // Awakened: the very case the exception exists for. A spawned session whose status goes back to
    // `running` derives as `alive`, which is what `done: true` would now be refused for.
    h.manager.mark_status("s-1", SessionStatus::Running);
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);
    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", false), &ctx("c-a", Some(ALICE), &replies))
        .await;

    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "un-doing is never refused"
    );
    assert_eq!(summary_of(&h, "s-1").done, None);
}

/// Answered by name, as `session.rename` answers it — never dropped.
#[tokio::test]
async fn an_unknown_session_is_answered_rather_than_dropped() {
    let h = Harness::build(HarnessOptions::default());
    let asker = Sink::new();
    h.manager
        .handle(set_done("s-nope", true), &ctx("c-a", Some(ALICE), &asker))
        .await;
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
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;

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
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.out.clear();

    // Anything that re-publishes the row. `mark_status` goes through `publishable` exactly as
    // `emit_lifecycle` does.
    h.manager.mark_status("s-1", SessionStatus::Error);

    assert_eq!(
        broadcast_summaries(&h.out)
            .iter()
            .map(|s| s.done)
            .collect::<Vec<_>>(),
        vec![Some(true)],
        "a later broadcast still carries the flag"
    );
    assert_eq!(
        summary_of(&h, "s-1").done,
        Some(true),
        "and so does session.list"
    );
}

/// Absent, not `false` — spec §3.1, so a roster nobody has filed carries no extra key per row.
#[tokio::test]
async fn clearing_the_flag_omits_the_field_rather_than_writing_false() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.manager
        .handle(set_done("s-1", false), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    let summary = summary_of(&h, "s-1");
    assert_eq!(summary.done, None);
    let json = serde_json::to_value(&summary).expect("serialise");
    assert!(
        json.get("done").is_none(),
        "the key is omitted, not sent as false"
    );
}

// --------------------------------------------------------------- persistence

/// D9: the flag is written through on the gesture, not at shutdown.
#[tokio::test]
async fn filing_a_session_writes_it_to_the_store() {
    let (path, store) = temp_store("write-through");
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    assert!(path.exists(), "the gesture wrote the database");
    assert_eq!(stored_ids(&store).await, vec!["s-1".to_string()]);

    // And un-doing removes the row, rather than leaving a `done = 0` tombstone to be rehydrated next
    // boot.
    h.manager
        .handle(set_done("s-1", false), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(stored_ids(&store).await, Vec::<String>::new());
    store.close().await.expect("close");
}

/// **The point of the whole store**: a *mirrored* session's id is derived from its transcript, so it
/// is the same id after a restart, and this is the path on which the flag comes back.
///
/// `register_deferred_mirror` is the restart shape rather than an artificial one: on a real boot
/// discovery re-registers every transcript it finds, and it does so synchronously under the state
/// lock — which is exactly why the metadata is read from the database *before* this and never during
/// it.
///
/// The first store is **closed** before the second is opened, so what is under test is the file
/// rather than a shared connection. (An earlier version shared one handle; pointed out by an
/// independent review.)
#[tokio::test]
async fn a_filed_mirror_is_still_filed_after_a_restart() {
    let path = temp_db("restart");

    // Daemon one: file the mirror away.
    {
        let store = open_store(&path);
        let h = Harness::build(HarnessOptions {
            session_meta_store: Some(meta(&store)),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        register_mirror(&h, "mirror-1", "/x");
        // No `mark_status` needed: nothing is executing this transcript, so its derived state is
        // already `dead`. That is the ordinary condition of the sessions this feature is for.
        h.manager
            .handle(set_done("mirror-1", true), &quiet_ctx("c-a", Some(ALICE)))
            .await;
        assert_eq!(summary_of(&h, "mirror-1").done, Some(true));
        store.close().await.expect("close");
    }

    // Daemon two: a fresh manager over a freshly opened database, the same transcript re-discovered.
    let store = open_store(&path);
    let next = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        session_ids: vec!["s-2"],
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    register_mirror(&next, "mirror-1", "/x");
    assert_eq!(
        summary_of(&next, "mirror-1").done,
        Some(true),
        "the flag came back from the table"
    );
    store.close().await.expect("close");
}

/// Rehydration is a *read at boot*, so a session registered before it would come back un-filed.
///
/// What this pins is the seam, not the composition root: rehydration happens where a summary is
/// built, so a summary built first is never revisited. `cadred::daemon::start` calling
/// `hydrate_session_meta` before mirror discovery is the *consequence*, and nothing here can fail if
/// that call moves — said out loud because an earlier docstring claimed otherwise.
#[tokio::test]
async fn a_summary_built_before_the_metadata_is_read_is_not_filed() {
    let (_, store) = temp_store("ordering");
    meta(&store)
        .save(&[SessionMetaRecord {
            session_id: "mirror-1".to_string(),
            name: None,
            done: true,
            updated_at: common::T.to_string(),
            kept: false,
            branched_from: None,
            pending_branch_seed: None,
            suspension: None,
            rewind_ledger: None,
        }])
        .await
        .expect("save");

    let h = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    });
    register_mirror(&h, "mirror-1", "/x");
    assert_eq!(
        summary_of(&h, "mirror-1").done,
        None,
        "nothing was read yet"
    );

    // Reading it afterwards does *not* retro-fit the row: rehydration happens where a summary is
    // built, and this one already was. That is why the boot order in `cadred::daemon::start` matters.
    h.manager.hydrate_session_meta().await;
    assert_eq!(
        summary_of(&h, "mirror-1").done,
        None,
        "an existing row is not revisited"
    );
    store.close().await.expect("close");
}

/// **An unreadable store costs the metadata, not the boot.** The opposite of `JsonProjectStore`,
/// which refuses — see `cadre_daemon_support::session_meta::SessionMetaStoreError` for why the two
/// differ.
///
/// Provoked with a `cadre.db` that is not a database, which is the SQLite equivalent of the malformed
/// JSON file the previous store was fenced against.
#[tokio::test]
async fn an_unreadable_store_costs_the_metadata_and_not_the_boot() {
    let (path, store) = temp_store("malformed");
    std::fs::write(&path, "this is not a sqlite file").expect("write");

    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;
    h.manager.hydrate_session_meta().await;

    // Booted, and serving.
    assert_eq!(summary_of(&h, "s-1").done, None);
    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies))
        .await;
    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "the gesture is not refused"
    );
    assert_eq!(summary_of(&h, "s-1").done, Some(true));
}

/// A manager wired with no store keeps both fields in memory, exactly as `session.rename` used to
/// keep a name everywhere. Absent is a supported configuration, not a degraded one.
#[tokio::test]
async fn without_a_store_the_flag_still_works_in_memory() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.hydrate_session_meta().await;
    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies))
        .await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "s-1").done, Some(true));
}

/// **A failed boot read must not become permanent data loss.**
///
/// Every write replaces the whole table, and a failed `load` leaves the set empty — so publishing it
/// would `DELETE` every row the daemon could not read. A transient lock or a permission problem would
/// turn into a wiped table on the very next rename. So a failed read turns writing off for the rest of
/// this daemon's life, and the next boot that can read the table recovers.
///
/// The store below fails only its `load`, which is what separates this from
/// `an_unreadable_store_costs_the_metadata_and_not_the_boot`: a store whose `save` also fails would
/// pass this either way. (Raised by an independent review.)
#[tokio::test]
async fn a_failed_boot_read_stops_writing_rather_than_emptying_the_table() {
    struct UnreadableButWritable {
        saves: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl SessionMetaStore for UnreadableButWritable {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            Err(std::io::Error::other("the database is locked").into())
        }

        async fn save(&self, _records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            self.saves.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }

    let saves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(Arc::new(UnreadableButWritable {
            saves: Arc::clone(&saves),
        })),
        ..HarnessOptions::default()
    })
    .await;
    h.manager.hydrate_session_meta().await;

    let replies = Sink::new();
    h.manager
        .handle(set_done("s-1", true), &ctx("c-a", Some(ALICE), &replies))
        .await;
    h.manager
        .handle(
            rename("s-1", "still usable"),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;

    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "the gestures are not refused"
    );
    let summary = summary_of(&h, "s-1");
    assert_eq!(summary.done, Some(true), "and they apply in memory");
    assert_eq!(summary.name, "still usable");
    assert_eq!(
        saves.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "but nothing was published over rows the daemon could not read"
    );
}

/// …and a manager whose read *succeeded* writes normally, so the suppression above cannot be
/// satisfied by never writing at all.
#[tokio::test]
async fn a_successful_boot_read_leaves_writing_on() {
    let (_, store) = temp_store("hydrate-ok");
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;
    h.manager.hydrate_session_meta().await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(stored_ids(&store).await, vec!["s-1".to_string()]);
    store.close().await.expect("close");
}

/// D5: the command states a value rather than toggling one, so a retry is safe. It is also answered
/// — a caller waiting on the lifecycle must not wait forever — but it does not rewrite the table.
#[tokio::test]
async fn a_retried_command_is_answered_without_rewriting_the_table() {
    let (_, inner) = temp_store("idempotent");
    let saves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let store: Arc<dyn SessionMetaStore> = Arc::new(CountingStore {
        inner: meta(&inner),
        saves: Arc::clone(&saves),
    });
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(store),
        ..HarnessOptions::default()
    })
    .await;

    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(saves.load(std::sync::atomic::Ordering::SeqCst), 1);
    h.out.clear();

    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    assert_eq!(
        broadcast_summaries(&h.out)
            .iter()
            .map(|s| s.done)
            .collect::<Vec<_>>(),
        vec![Some(true)],
        "the retry is still answered"
    );
    assert_eq!(
        saves.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "and the table was not written a second time"
    );
    inner.close().await.expect("close");
}

/// A store that will not write costs durability and nothing else: the change is already applied, and
/// the failure is reported into the session's own stream — `open_binding`'s rule, one field over.
#[tokio::test]
async fn a_store_that_refuses_to_write_reports_without_undoing_the_flag() {
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(Arc::new(Broken)),
        ..HarnessOptions::default()
    })
    .await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    assert_eq!(summary_of(&h, "s-1").done, Some(true), "the gesture stands");
    assert!(
        h.out.error_text().contains("could not be saved"),
        "and the failure is reported: {}",
        h.out.error_text()
    );
}

struct Broken;

#[async_trait::async_trait]
impl SessionMetaStore for Broken {
    async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
        Ok(Vec::new())
    }

    async fn save(&self, _records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
        Err(std::io::Error::other("disk is full").into())
    }
}

/// **The last command is the last write.**
///
/// The state mutex orders the two mutations and can order nothing after them: each `save` runs on
/// whatever task delivered its command. So this store *stalls its first write until a second one has
/// finished* — the exact inversion the gate exists to make impossible. Ungated, `done: false` reaches
/// the table first and the stalled `done: true` then overwrites it, leaving rows that say a session
/// is filed when the roster says it is not.
///
/// The stall has to time out rather than wait for ever, because when the gate *is* there the second
/// write cannot start until the first finishes — that is the property under test.
#[tokio::test]
async fn a_stalled_write_cannot_overwrite_a_newer_one() {
    struct StallFirst {
        inner: Arc<dyn SessionMetaStore>,
        second_landed: Arc<tokio::sync::Notify>,
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl SessionMetaStore for StallFirst {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            self.inner.load().await
        }

        async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            let nth = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if nth == 0 {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(200),
                    self.second_landed.notified(),
                )
                .await;
                return self.inner.save(records).await;
            }
            let out = self.inner.save(records).await;
            self.second_landed.notify_waiters();
            out
        }
    }

    let (_, inner) = temp_store("race");
    let store: Arc<dyn SessionMetaStore> = Arc::new(StallFirst {
        inner: meta(&inner),
        second_landed: Arc::new(tokio::sync::Notify::new()),
        calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(store),
        ..HarnessOptions::default()
    })
    .await;

    let first = quiet_ctx("c-a", Some(ALICE));
    let second = quiet_ctx("c-b", Some(ALICE));
    futures::join!(
        h.manager.handle(set_done("s-1", true), &first),
        h.manager.handle(set_done("s-1", false), &second),
    );

    let on_disk = stored_ids(&inner).await;
    let live = summary_of(&h, "s-1").done;
    assert_eq!(live, None, "the last command wins in memory");
    assert!(
        !on_disk.contains(&"s-1".to_string()),
        "the table ({on_disk:?}) disagrees with the roster ({live:?})"
    );
    inner.close().await.expect("close");
}

/// The cap: ids are minted without bound over a daemon's life, so the table has one.
///
/// Eviction is least-recently-seen-or-changed first (see the neighbouring case for the "seen" half)
/// and costs **durability only** — the evicted session keeps its in-memory metadata, because clearing
/// it would un-file a session in front of the user as a side effect of somebody else filing theirs.
#[tokio::test]
async fn the_cap_evicts_the_oldest_flag_from_the_table_but_not_from_the_roster() {
    let (_, store) = temp_store("cap");
    let h = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        session_meta_cap: Some(1),
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager
        .handle(common::spawn_command(), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.settle().await;
    h.manager.mark_status("s-1", SessionStatus::Ended);
    h.manager.mark_status("s-2", SessionStatus::Ended);

    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.manager
        .handle(set_done("s-2", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    assert_eq!(
        stored_ids(&store).await,
        vec!["s-2".to_string()],
        "the table holds one"
    );
    assert_eq!(
        summary_of(&h, "s-1").done,
        Some(true),
        "the evicted row is not un-filed live"
    );
    assert_eq!(summary_of(&h, "s-2").done, Some(true));
    store.close().await.expect("close");
}

/// **Issue #369: the cap prunes by "nobody has seen this session", not by age of write.**
///
/// Nothing deletes a row whose session is gone, so the cap is the only pressure on the table — and
/// ordering it by write age is backwards: a name typed months ago on a session still in use was
/// evicted by 512 newer rows while rows for long-deleted transcripts survived in front of it.
///
/// The shape below is the one a real boot has. Two rows come back from the table, the *live* one
/// written first so write order alone would take it next; discovery re-registers the transcript
/// that still exists and never registers the one whose file was deleted while the daemon was off.
/// A third session then gets a name, which is what pushes the table over its cap.
///
/// **Nothing here deletes a row for a session merely because it has not been seen.** The unseen row
/// keeps its place until something has to go, which is what makes "not adopted today" safe to act
/// on: discovery lists at most 200 transcripts and only those modified in the last 24 hours, so
/// absence is a weak signal and is used only to *order* the queue, never to empty it.
#[tokio::test]
async fn the_cap_evicts_a_session_nobody_has_seen_before_one_that_is_still_here() {
    let (_, store) = temp_store("cap-unseen");
    meta(&store)
        .save(&[
            stored_name("mirror-live", "the deploy one"),
            stored_name("mirror-gone", "the deleted one"),
        ])
        .await
        .expect("save");

    let h = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        session_meta_cap: Some(2),
        ..HarnessOptions::default()
    });
    h.manager.hydrate_session_meta().await;
    register_mirror(&h, "mirror-live", "/repos/x");

    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager
        .handle(
            rename("s-1", "a third session"),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;

    assert_eq!(
        stored_ids(&store).await,
        vec!["mirror-live".to_string(), "s-1".to_string()],
        "the row for the transcript that is gone is what the cap took"
    );
    assert_eq!(
        summary_of(&h, "mirror-live").name,
        "the deploy one",
        "and the name on the session that is still here survived"
    );
    store.close().await.expect("close");
}

/// **The failure mode the fix must not have**: a row for a session that still exists but has not
/// been registered yet is not deleted, and a boot that registers nothing writes nothing.
///
/// "Seen" is a weak signal by construction — discovery lists at most 200 transcripts and only those
/// modified in the last 24 hours — so acting on its absence in any way other than queue position
/// would lose names for sessions that are perfectly alive. Below the cap that means: everything
/// survives, the unseen row keeps its name, and the only visible effect of the touch is where the
/// seen row sits in the queue. (Prompted by an independent review, which asked what protects a
/// session nobody has registered yet.)
#[tokio::test]
async fn a_row_for_a_session_nobody_has_registered_is_kept_and_not_rewritten() {
    let (_, store) = temp_store("unseen-kept");
    meta(&store)
        .save(&[
            stored_name("mirror-seen", "the deploy one"),
            stored_name("mirror-unseen", "the other one"),
        ])
        .await
        .expect("save");

    let h = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    });
    h.manager.hydrate_session_meta().await;
    register_mirror(&h, "mirror-seen", "/repos/x");
    assert_eq!(
        stored_ids(&store).await,
        vec!["mirror-seen".to_string(), "mirror-unseen".to_string()],
        "reading the table and registering a session writes nothing at all"
    );

    // Now something does write. Every row survives -- the cap is nowhere near -- and the only change
    // is that the session the daemon found has moved behind the one it did not.
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager
        .handle(
            rename("s-1", "a third session"),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;

    let rows = meta(&store).load().await.expect("load");
    assert_eq!(
        rows.iter()
            .map(|r| r.session_id.clone())
            .collect::<Vec<_>>(),
        vec![
            "mirror-unseen".to_string(),
            "mirror-seen".to_string(),
            "s-1".to_string()
        ],
        "the unseen row is only ahead in the queue, never gone"
    );
    assert_eq!(
        rows[0].name.as_deref(),
        Some("the other one"),
        "and it still carries the name a person typed"
    );
    store.close().await.expect("close");
}

fn stored_name(session_id: &str, name: &str) -> SessionMetaRecord {
    SessionMetaRecord {
        session_id: session_id.to_string(),
        name: Some(name.to_string()),
        done: false,
        updated_at: "2026-08-22T00:00:00.000Z".to_string(),
        kept: false,
        branched_from: None,
        pending_branch_seed: None,
        suspension: None,
        rewind_ledger: None,
    }
}

// ------------------------------------------------------------ session.rename

/// **The bug this change exists for.** A rename used to live in memory and nowhere else, so
/// `discovered_summary`'s hardcoded `basename(cwd)` silently replaced it on the next boot.
///
/// The mirror path is the one that matters: a mirrored session's id is derived from its transcript, so
/// it is the same id after a restart, and discovery re-registers it synchronously under the state
/// lock.
#[tokio::test]
async fn a_renamed_mirror_keeps_its_name_after_a_restart() {
    let path = temp_db("rename-restart");

    {
        let store = open_store(&path);
        let h = Harness::build(HarnessOptions {
            session_meta_store: Some(meta(&store)),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        register_mirror(&h, "mirror-1", "/repos/x");
        assert_eq!(
            summary_of(&h, "mirror-1").name,
            "x",
            "precondition: the directory basename"
        );
        h.manager
            .handle(
                rename("mirror-1", "the deploy one"),
                &quiet_ctx("c-a", Some(ALICE)),
            )
            .await;
        assert_eq!(summary_of(&h, "mirror-1").name, "the deploy one");
        store.close().await.expect("close");
    }

    let store = open_store(&path);
    let next = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    register_mirror(&next, "mirror-1", "/repos/x");
    assert_eq!(
        summary_of(&next, "mirror-1").name,
        "the deploy one",
        "the stored name beats basename(cwd)"
    );
    store.close().await.expect("close");
}

/// …and it beats a **spawn-provided** name too, which is the other half of the same bug:
/// `spawned_summary` takes `name.unwrap_or_else(|| basename(cwd))` and `resolve_and_start` always
/// supplies one (the worktree ref, or the basename), so this exercises the `Some(..)` branch rather
/// than the fallback.
///
/// A rename is the more recent statement of intent than a name chosen when the spawn was written, so
/// the stored value has to win.
#[tokio::test]
async fn a_stored_name_beats_the_one_a_spawn_supplies() {
    let path = temp_db("rename-spawn");

    {
        let store = open_store(&path);
        let h = Harness::build(HarnessOptions {
            session_meta_store: Some(meta(&store)),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
        assert_eq!(
            summary_of(&h, "s-1").name,
            "x",
            "precondition: the spawn's own name"
        );
        h.manager
            .handle(
                rename("s-1", "Refactor scheduler"),
                &quiet_ctx("c-a", Some(ALICE)),
            )
            .await;
        h.manager.stop_all().await;
        store.close().await.expect("close");
    }

    // A fresh manager whose id generator mints the same `s-1`, then the same spawn again.
    let store = open_store(&path);
    let next = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    next.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&next, "s-1").name, "Refactor scheduler");
    next.manager.stop_all().await;
    store.close().await.expect("close");
}

/// The gate that **follows from** persisting the rename: while the write was per-process and forgotten
/// on restart, an observer typing a name cost nothing anybody else would ever see. Now it would stick
/// for everybody, so `refuse_observer` applies here exactly as it does to `session.setDone` (design
/// D3).
#[tokio::test]
async fn an_observer_cannot_rename_and_the_name_does_not_move() {
    let (_, store) = temp_store("rename-observer");
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;
    grant_observer(&h).await;

    let replies = Sink::new();
    h.manager
        .handle(
            rename("s-1", "mine now"),
            &ctx("c-obs", Some(OBS), &replies),
        )
        .await;

    assert_eq!(
        replies.errors(),
        vec!["observer role is read-only".to_string()]
    );
    assert_eq!(summary_of(&h, "s-1").name, "x", "the name is untouched");
    assert_eq!(
        stored_ids(&store).await,
        Vec::<String>::new(),
        "and nothing was written"
    );
    store.close().await.expect("close");
}

/// **Every rename refusal names the rename that caused it**, through the optional `requestId`
/// `SessionRename` carries alongside `SessionSetDone`'s.
///
/// This is the observer gate's problem specifically, and it is not cosmetic. The name a person typed
/// exists in exactly one place — their own client, because the row reverts the instant the rename is
/// submitted — and handing the right one back requires knowing *which* rename was turned down. With
/// an unattributed error a client with two renames in flight can only guess, and the spec's answer to
/// guessing is the draft it loses.
///
/// Both refusal paths are checked, because they are separate `reply_error` calls: the observer gate
/// lives in shared code (`State::refuse_observer`) and the unknown-session refusal in the arm itself,
/// so one carrying the key proves nothing about the other. The success path is included for the same
/// reason — `emit_lifecycle` is a third call.
#[tokio::test]
async fn a_refused_rename_is_attributed_to_the_request_that_caused_it() {
    let (_, store) = temp_store("rename-attributed");
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;
    grant_observer(&h).await;

    let replies = Sink::new();
    let observer = ctx("c-obs", Some(OBS), &replies);
    h.manager
        .handle(rename_as("s-1", "mine now", Some("req-obs")), &observer)
        .await;
    h.manager
        .handle(
            rename_as("s-nope", "whatever", Some("req-unknown")),
            &observer,
        )
        .await;

    let errors = replies.session_events(cadre_protocol::generated::EventKind::Error);
    assert_eq!(
        errors
            .iter()
            .map(|e| e.request_id.clone())
            .collect::<Vec<_>>(),
        vec![Some("req-obs".to_string()), Some("req-unknown".to_string())],
        "a refused rename arrived with no id to attribute it to",
    );

    // And the accepted one, whose answer is the lifecycle broadcast rather than an error.
    h.out.clear();
    h.manager
        .handle(
            rename_as("s-1", "the deploy one", Some("req-ok")),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    let lifecycles: Vec<Option<String>> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionLifecycle(l) => Some(l.request_id),
            _ => None,
        })
        .collect();
    assert_eq!(
        lifecycles,
        vec![Some("req-ok".to_string())],
        "the accepted rename lost its id"
    );
    store.close().await.expect("close");
}

/// A rename is written through on the gesture, and re-sending the same name does not write again —
/// the same idempotence `session.setDone` has, for the same reason: the command crosses a relay.
#[tokio::test]
async fn renaming_writes_through_once_per_distinct_name() {
    let (_, inner) = temp_store("rename-write-through");
    let saves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let store: Arc<dyn SessionMetaStore> = Arc::new(CountingStore {
        inner: meta(&inner),
        saves: Arc::clone(&saves),
    });
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(store),
        ..HarnessOptions::default()
    })
    .await;

    h.manager
        .handle(
            rename("s-1", "the deploy one"),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    assert_eq!(saves.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(
        meta(&inner).load().await.expect("load")[0].name.as_deref(),
        Some("the deploy one")
    );

    h.out.clear();
    h.manager
        .handle(
            rename("s-1", "the deploy one"),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    assert_eq!(
        broadcast_summaries(&h.out)
            .iter()
            .map(|s| s.name.clone())
            .collect::<Vec<_>>(),
        vec!["the deploy one".to_string()],
        "the re-send is still answered"
    );
    assert_eq!(
        saves.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "and the table was not written a second time"
    );
    inner.close().await.expect("close");
}

/// One row, two fields: filing a renamed session and un-filing it again must not cost the name. Two
/// stores would have made this an interaction nobody had to think about.
#[tokio::test]
async fn filing_and_un_filing_a_renamed_session_keeps_the_name() {
    let (_, store) = temp_store("rename-and-done");
    let h = ended_session(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    })
    .await;

    h.manager
        .handle(
            rename("s-1", "the deploy one"),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.manager
        .handle(set_done("s-1", false), &quiet_ctx("c-a", Some(ALICE)))
        .await;

    let summary = summary_of(&h, "s-1");
    assert_eq!(summary.name, "the deploy one");
    assert_eq!(summary.done, None);
    let rows = meta(&store).load().await.expect("load");
    assert_eq!(
        rows.len(),
        1,
        "the row survives because it still says something"
    );
    assert_eq!(rows[0].name.as_deref(), Some("the deploy one"));
    assert!(!rows[0].done);
    store.close().await.expect("close");
}

/// Renaming an unknown session is answered rather than dropped — unchanged by the rewrite, and worth
/// keeping pinned because the existence check moved.
#[tokio::test]
async fn renaming_an_unknown_session_is_answered_rather_than_dropped() {
    let h = Harness::build(HarnessOptions::default());
    let asker = Sink::new();
    h.manager
        .handle(
            rename("s-nope", "whatever"),
            &ctx("c-a", Some(ALICE), &asker),
        )
        .await;
    assert_eq!(asker.errors(), vec!["unknown session s-nope".to_string()]);
}

/// A rename is allowed while an agent is running, unlike `done: true`. Filing a live conversation
/// hides work in progress (design D4); naming one describes it, which is if anything most useful
/// while it runs.
#[tokio::test]
async fn renaming_a_live_session_is_allowed() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);

    let replies = Sink::new();
    h.manager
        .handle(
            rename("s-1", "watching this one"),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(summary_of(&h, "s-1").name, "watching this one");
}

// ------------------------------------------------------- writing un-files

fn say(session_id: &str, user: (&str, &str), text: &str) -> ClientCommand {
    ClientCommand::SessionInput(cadre_protocol::generated::SessionInput {
        r#type: cadre_protocol::generated::SessionInput::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: user.0.to_string(),
        text: text.to_string(),
        client_msg_id: "m-1".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

/// **Sending a message in an archived conversation takes it out of the archive.**
///
/// The archive page opens a filed conversation, and the person who then types into it is continuing
/// it -- so it belongs back in the chat list, without a separate Unarchive first. The case is the
/// common one end to end: a mirrored transcript nobody is executing, filed, then awakened by a
/// message. The flag has to clear on the roster, on the broadcast every viewer reads, and in the
/// table, or the next restart would file it again.
#[tokio::test]
async fn sending_a_message_takes_a_filed_conversation_out_of_the_archive() {
    let (_path, store) = temp_store("unfile-on-send");
    let h = Harness::build(HarnessOptions {
        session_meta_store: Some(meta(&store)),
        ..HarnessOptions::default()
    });
    register_mirror(&h, "mirror-1", "/x");
    h.manager
        .handle(set_done("mirror-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    assert_eq!(
        summary_of(&h, "mirror-1").done,
        Some(true),
        "precondition: filed"
    );
    assert_eq!(stored_ids(&store).await, vec!["mirror-1".to_string()]);
    h.out.clear();

    let replies = Sink::new();
    h.manager
        .handle(
            say("mirror-1", ALICE, "one more thing"),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;
    h.settle().await;

    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "the send was accepted"
    );
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["one more thing".to_string()],
        "and the message still reached the agent"
    );
    assert_eq!(summary_of(&h, "mirror-1").done, None, "no longer filed");
    assert!(
        broadcast_summaries(&h.out)
            .iter()
            .any(|s| s.session_id == "mirror-1" && s.done.is_none()),
        "every viewer is told it came back"
    );
    // The row itself can stay -- awakening a mirror records that a person kept it (#977) -- so the
    // question is the flag on it, not whether it exists.
    let filed: Vec<String> = store
        .load()
        .await
        .expect("load")
        .into_iter()
        .filter(|record| record.done)
        .map(|record| record.session_id)
        .collect();
    assert_eq!(
        filed,
        Vec::<String>::new(),
        "and the table forgets the flag, so a restart does not file it again"
    );
    store.close().await.expect("close");
}

/// A send the daemon refuses is not somebody continuing the conversation, so it leaves the archive
/// alone. An observer's message is the refusal that matters: un-filing is a write to shared state,
/// and D3 refuses it from them by `session.setDone` -- typing must not be a way round that.
#[tokio::test]
async fn a_refused_send_leaves_the_archive_alone() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    // Alive, so the send reaches the role check rather than an awakening.
    h.manager.mark_status("s-1", SessionStatus::Running);
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);
    grant_observer(&h).await;

    let replies = Sink::new();
    h.manager
        .handle(
            say("s-1", OBS, "let me in"),
            &ctx("c-obs", Some(OBS), &replies),
        )
        .await;

    assert_eq!(
        replies.errors(),
        vec!["observer role is read-only".to_string()]
    );
    assert_eq!(summary_of(&h, "s-1").done, Some(true), "still filed");
}

/// Sending into a conversation that was never filed broadcasts nothing about the archive: the
/// un-file is a no-op, not a lifecycle event on every message.
#[tokio::test]
async fn an_ordinary_send_says_nothing_about_the_archive() {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager.mark_status("s-1", SessionStatus::Running);
    h.out.clear();

    h.manager
        .handle(say("s-1", ALICE, "hello"), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.settle().await;

    assert!(
        broadcast_summaries(&h.out).is_empty(),
        "no lifecycle broadcast for a send into an unfiled conversation"
    );
}

/// File `s-1` and then wake it, so a send meets a conversation that is archived *and* alive -- the
/// shape the held and queued paths need, since both run only for a live agent.
async fn filed_and_alive() -> Harness {
    let h = ended_session(HarnessOptions::default()).await;
    h.manager
        .handle(set_done("s-1", true), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.manager.mark_status("s-1", SessionStatus::Running);
    assert_eq!(summary_of(&h, "s-1").state, SessionState::Alive);
    assert_eq!(
        summary_of(&h, "s-1").done,
        Some(true),
        "precondition: filed"
    );
    h
}

/// A message that names a colleague is held for them and never reaches the agent, but it is still
/// somebody writing in the conversation -- so it brings an archived one back too.
#[tokio::test]
async fn a_held_mention_takes_a_filed_conversation_out_of_the_archive() {
    let h = filed_and_alive().await;
    const BOB: (&str, &str) = ("u-b", "Bob");
    // Bob has to be in the room before he can be mentioned; an attach is what puts him there.
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &quiet_ctx("c-b", Some(BOB)),
        )
        .await;

    let mut command = say("s-1", ALICE, "@Bob ping");
    if let ClientCommand::SessionInput(input) = &mut command {
        input.mentions = vec![cadre_protocol::generated::MentionRef {
            user_id: BOB.0.to_string(),
            name: BOB.1.to_string(),
            relay_url: None,
            start: 0,
            len: 4,
        }];
    }
    h.manager
        .handle(command, &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.settle().await;

    assert!(
        h.adapter.last_session().unwrap().sent().is_empty(),
        "precondition: the message was held, not delivered"
    );
    assert_eq!(summary_of(&h, "s-1").done, None, "no longer filed");
}

/// A message queued behind a running turn has been accepted, so it brings an archived
/// conversation back now rather than when the turn ends.
#[tokio::test]
async fn a_queued_message_takes_a_filed_conversation_out_of_the_archive() {
    let h = filed_and_alive().await;
    // Mid-turn, so the send queues instead of going straight through.
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push(cadre_daemon::NormalizedEvent::new(
            cadre_protocol::generated::EventKind::AssistantText,
            serde_json::json!({ "text": "working" }),
        ));
    h.settle().await;

    let mut command = say("s-1", ALICE, "also check the win path");
    if let ClientCommand::SessionInput(input) = &mut command {
        input.queue_when_busy = true;
    }
    h.manager
        .handle(command, &quiet_ctx("c-a", Some(ALICE)))
        .await;
    h.settle().await;

    assert!(
        h.adapter.last_session().unwrap().sent().is_empty(),
        "precondition: the message was queued, not delivered"
    );
    assert_eq!(summary_of(&h, "s-1").done, None, "no longer filed");
}
