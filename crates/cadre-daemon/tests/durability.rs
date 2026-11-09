//! `manager.durability.test.ts`, plus `manager.pty.test.ts`'s "reading live_session back (§2.2)"
//! block — the two halves of §2.2 that live in the manager.
//!
//! # Mutation log
//!
//! Each mutation below was applied to the source and the suite re-run; what went red is recorded
//! verbatim.
//!
//! | mutation | tests that went red |
//! |---|---|
//! | `stop` no longer runs the final capture pass | `mirrors_an_owned_transcript…`, `still_captures_on_shutdown…` |
//! | `restore_transcript` removed from the T1 path | `restores_a_swept_transcript_before_invoking_native_resume` |
//! | the boot bound in `live_session_running` reduced to the pid check | `treats_a_row_from_before_this_machine_booted_as_dead` |
//! | the spawn's `foreign_pty_still_running` gate removed | `refuses_to_resume_a_transcript…`, `lets_the_resume_through…` |
//! | the re-probe in `foreign_pty_still_running` replaced by "trust the boot scan" | `lets_the_resume_through_once_that_process_is_gone` |
//! | `LIVE_SESSION_READ_ATTEMPTS` reduced to 1 | `retries_a_busy_database_rather_than_leaving_the_guard_empty` |
//! | the PTY size read from the request instead of the channel | `records_the_size_the_pty_allocated_not_the_one_requested` |
//! | `retire_pty` clearing only the late name — **the TypeScript's own behaviour** | `clears_the_row_under_the_name_it_was_written_with_not_the_one_learned_later` |
//! | `retire_pty` moved back before the agent stop — **the TypeScript's order** | `clears_the_live_row_only_after_the_process_has_stopped` |
//! | `stop_capture` moved back before the agent stop in `rebind_t1` — **the TypeScript's order** | `a_rebind_captures_what_the_outgoing_process_flushed_on_its_way_out` |
//! | `record_live_pty` not clearing a superseded row | `a_pty_to_sdk_rebind_clears_the_row…`, `a_pty_rebind_that_learns_its_native_id…` |
//!
//! The last four are **divergences from the TypeScript, not ports of it** — four defects found by
//! reading the teardown ordering (three of them by an independent review pass), each reproduced by
//! re-applying the TypeScript's own sequence.
//!
//! **One finding is recorded rather than papered over.** Removing `start_capture`'s
//! `state_of != Alive` guard on its own reds *nothing*, and neither does making `adopt` start a
//! capture loop. `never_copies_a_human_started_mirror` is fenced **twice over** — `adopt` starts no
//! loop, *and* `capture_pass` requires a conversation row a mirror does not have — and it takes
//! breaking both (plus the guard) to make it fail, which was confirmed: the three-part mutation reds
//! that test and only that test. The guard is kept because it is where §2.2's `owned` scope belongs
//! and because it is the *first* thing an awakening changes; it is honest to say it is redundant
//! today rather than to claim a mutation that never went red.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
use cadre_daemon_support::conversation::store::LiveSessionRecord;
use cadre_daemon_support::conversation::vault::TranscriptVault;
use cadre_protocol::generated::{
    ClientCommand, RebindTarget, RebindTier, SessionMode, SessionRebind, SessionSpawn,
    SessionTakeover, SpawnArgs, Vendor,
};
use common::archive::{FakeProbe, FixedLocate, FixedVendorPath, MemoryStore, PtyAdapter, TempDir};
use common::{quiet_ctx, spawn_args, Sink};
use serde_json::Value;

const T: &str = "2026-06-09T00:00:00.000Z";
/// A row timestamp after the injected boot time below, so the pid decides on its own.
const NOW: &str = "2026-08-11T00:00:00.000Z";

fn booted_at() -> i64 {
    chrono::DateTime::parse_from_rfc3339("2026-08-10T00:00:00Z")
        .expect("fixed stamp parses")
        .timestamp_millis()
}

fn claude_args() -> SpawnArgs {
    let mut args = spawn_args();
    args.adapter_id = None;
    args
}

fn spawn_with(args: SpawnArgs) -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor: Vendor::Claude,
        cwd: Some("/work".to_string()),
        args,
        conversation_id: None,
        request_id: None,
        target: None,
    })
}

// ───────────────────────────────────────────────────── layers 2 and 3

struct Durable {
    manager: SessionManager,
    store: Arc<MemoryStore>,
    vault: Arc<TranscriptVault>,
    locate: Arc<FixedLocate>,
    out: Sink,
    dir: TempDir,
}

/// A manager with a vault, a locator, and one `rec` adapter whose sessions know their native id.
fn durable(transcript: Option<&str>, vendor_path: Option<std::path::PathBuf>) -> Durable {
    let dir = TempDir::new("cadre-dur");
    let vault = Arc::new(TranscriptVault::new(dir.join("vault")));
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_string(),
        keep_open: true,
        vendor_session_id: Some("native-1".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let store = MemoryStore::shared();
    let locate = match transcript {
        Some(rel) => FixedLocate::at(dir.join(rel)),
        // The vendor has swept it: nothing to find.
        None => FixedLocate::missing(),
    };
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.conversations = Some(Arc::clone(&store) as Arc<_>);
    deps.vault = Some(Arc::clone(&vault));
    deps.locate_transcript = Some(Arc::clone(&locate) as Arc<_>);
    // Never fires on the timer: the copy under test is the final pass at stop, which is the one that
    // must not lose the session's last turn.
    deps.capture_interval_ms = 1_000_000;
    if let Some(path) = vendor_path {
        deps.vendor_transcript_path = Some(Arc::new(FixedVendorPath(path)));
    }
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Durable {
        manager,
        store,
        vault,
        locate,
        out,
        dir,
    }
}

#[tokio::test]
async fn mirrors_an_owned_transcript_into_the_vault_and_files_it_as_an_artifact() {
    let d = durable(Some("native-1.jsonl"), None);
    d.dir.write("native-1.jsonl", b"{\"turn\":1}\n");
    let vendor_copy = d.dir.join("vendor/native-1.jsonl");

    d.manager
        .handle(
            spawn_with(claude_args()),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    d.manager.stop("s-1").await;

    assert_eq!(
        std::fs::read_to_string(d.vault.copy_path(Vendor::Claude, "native-1")).expect("copied"),
        "{\"turn\":1}\n"
    );
    assert_eq!(
        d.store.artifact_summary(),
        vec![("native-1".to_string(), true)]
    );
    // Nothing was *restored*: the vendor still has the file, so layer 3 must not have run.
    assert!(!vendor_copy.exists());
    // Durability is silent when it works: a copy that reported into the session's stream would put
    // a filesystem detail in front of the user on every turn.
    assert!(d.out.errors().is_empty(), "{}", d.out.error_text());
}

/// `stop_all` used to clear the conversation map the capture pass reads to know what it is copying,
/// so running the final passes after that clear silently skipped every copy on daemon shutdown.
#[tokio::test]
async fn still_captures_on_shutdown_not_only_on_a_single_stop() {
    let d = durable(Some("native-1.jsonl"), None);
    d.dir.write("native-1.jsonl", b"{\"turn\":1}\n");

    d.manager
        .handle(
            spawn_with(claude_args()),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    d.manager.stop_all().await;

    assert_eq!(
        std::fs::read_to_string(d.vault.copy_path(Vendor::Claude, "native-1")).expect("copied"),
        "{\"turn\":1}\n"
    );
}

#[tokio::test]
async fn never_copies_a_human_started_mirror() {
    let d = durable(Some("native-1.jsonl"), None);
    d.dir.write("native-1.jsonl", b"{\"turn\":1}\n");
    let queue = cadre_daemon::testing::EventQueue::new();
    d.manager.adopt(
        "mirror-1",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );

    d.manager.stop("mirror-1").await;

    assert!(!d.vault.copy_path(Vendor::Claude, "mirror-1").exists());
    // Not even looked for: a mirror has no conversation of its own, so no capture pass may run.
    assert!(d.locate.asked().is_empty(), "{:?}", d.locate.asked());
}

/// Durability layer 3 at the seam that matters: the vendor deleted the file, so `--resume` would
/// fail — CADRE puts it back and *then* resumes, unchanged.
#[tokio::test]
async fn restores_a_swept_transcript_before_invoking_native_resume() {
    let dir = TempDir::new("cadre-dur-restore");
    let vendor_path = dir.join("vendor/native-1.jsonl");
    let vault = Arc::new(TranscriptVault::new(dir.join("vault")));
    dir.write("seed.jsonl", b"{\"turn\":1}\n");
    vault
        .capture(Vendor::Claude, "native-1", &dir.join("seed.jsonl"))
        .await
        .expect("seed the vault");

    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_string(),
        keep_open: true,
        vendor_session_id: Some("native-1".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.vault = Some(Arc::clone(&vault));
    deps.locate_transcript = Some(FixedLocate::missing() as Arc<_>);
    deps.vendor_transcript_path = Some(Arc::new(FixedVendorPath(vendor_path.clone())));
    deps.capture_interval_ms = 1_000_000;
    let manager = SessionManager::new(deps);

    manager
        .handle(
            spawn_with(claude_args()),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    permission_mode: None,
                    profile_id: None,
                    endpoint: Some("https://proxy.test".to_string()),
                    model: None,
                    vendor: None,
                    mode: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    assert_eq!(
        std::fs::read_to_string(&vendor_path).expect("restored where the vendor looks"),
        "{\"turn\":1}\n"
    );
    let starts = adapter.starts();
    assert_eq!(starts.len(), 2, "the T1 restarted the process");
    assert_eq!(
        starts[1].args.get("resume"),
        Some(&Value::String("native-1".to_string())),
        "and resumed the transcript it had just put back"
    );
    manager.stop_all().await;
}

// ───────────────────────────────────────────────────── live_session (§2.2)

struct Live {
    manager: SessionManager,
    store: Arc<MemoryStore>,
    probe: Arc<FakeProbe>,
    adapter: Arc<PtyAdapter>,
    out: Sink,
}

fn live_manager(store: Arc<MemoryStore>, probe: Arc<FakeProbe>) -> Live {
    let adapter = PtyAdapter::new("claude", 4242);
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.conversations = Some(Arc::clone(&store) as Arc<_>);
    deps.process_probe = Arc::clone(&probe) as Arc<_>;
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Live {
        manager,
        store,
        probe,
        adapter,
        out,
    }
}

fn row(native: &str, pid: i64, started_at: &str) -> LiveSessionRecord {
    LiveSessionRecord {
        native_session_id: native.to_string(),
        pid,
        cwd: "/b".to_string(),
        started_at: started_at.to_string(),
    }
}

/// `mode: pty`, plus whatever else the caller pins.
fn pty_args(extra: &[(&str, Value)]) -> SpawnArgs {
    let mut args = claude_args();
    args.mode = Some(SessionMode::Pty);
    for (key, value) in extra {
        args.extra.insert((*key).to_string(), value.clone());
    }
    args
}

#[tokio::test]
async fn reaps_the_rows_whose_process_is_gone_and_keeps_the_ones_still_running() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("dead-1", 111, "T0"), row("alive-1", 222, "T0")]);
    let live = live_manager(store, FakeProbe::new(|pid| pid == 222, booted_at()));

    let foreign = live.manager.reconcile_live_sessions().await;

    assert_eq!(foreign, vec![row("alive-1", 222, "T0")]);
    // The reaped row is gone from the *table*, not merely from memory: left there it accumulates and
    // every later reader believes it.
    assert_eq!(live.store.live_keys(), vec!["alive-1".to_string()]);
    live.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_to_resume_a_transcript_a_surviving_terminal_is_still_writing() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("native-1", 222, "T0")]);
    let live = live_manager(store, FakeProbe::new(|_| true, booted_at()));
    live.manager.reconcile_live_sessions().await;

    live.manager
        .handle(
            spawn_with(pty_args(&[(
                "resume",
                Value::String("native-1".to_string()),
            )])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    // `conversation_of` cannot catch this: the conversation belongs to a daemon that no longer
    // exists.
    assert!(live.adapter.starts().is_empty(), "nothing was launched");
    assert!(
        live.out.error_text().contains("still being run by pid 222"),
        "{}",
        live.out.error_text()
    );
    live.manager.stop_all().await;
}

#[tokio::test]
async fn lets_the_resume_through_once_that_process_is_gone() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("native-1", 222, NOW)]);
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));
    live.manager.reconcile_live_sessions().await;
    live.probe.set_alive(|_| false);

    live.manager
        .handle(
            spawn_with(pty_args(&[(
                "resume",
                Value::String("native-1".to_string()),
            )])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    assert!(
        !live.out.error_text().contains("still being run"),
        "{}",
        live.out.error_text()
    );
    assert_eq!(live.adapter.starts().len(), 1);
    // The stale row was *cleared*, not merely overwritten by the new PTY's own record: asserting the
    // key still exists proves nothing, because `record_live_pty` rewrites a key a moment later.
    assert!(store
        .cleared
        .lock()
        .unwrap()
        .contains(&"native-1".to_string()));
    live.manager.stop_all().await;
}

/// The pid-reuse case §3.3 warns about, bounded. Without this a long-lived unrelated process that
/// inherited the number keeps the row alive across every future restart, and the user is told to end
/// a process that has nothing to do with them — with no way out.
#[tokio::test]
async fn treats_a_row_from_before_this_machine_booted_as_dead() {
    let store = MemoryStore::shared();
    store.seed_live(&[
        row("before-boot", 222, "2020-01-01T00:00:00.000Z"),
        row("after-boot", 222, NOW),
        // An unparseable timestamp is not evidence of anything, so the pid alone decides.
        row("unparseable", 222, "T0"),
    ]);
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    let foreign = live.manager.reconcile_live_sessions().await;

    let mut names: Vec<String> = foreign.into_iter().map(|r| r.native_session_id).collect();
    names.sort();
    assert_eq!(
        names,
        vec!["after-boot".to_string(), "unparseable".to_string()]
    );
    assert_eq!(
        store.live_keys(),
        vec!["after-boot".to_string(), "unparseable".to_string()]
    );
    live.manager.stop_all().await;
}

/// The realistic failure is `SQLITE_BUSY` from another process touching `cadre.db`. Giving up on the
/// first one disables the guard silently — the failure mode with no symptom until two CLIs are
/// writing one transcript.
#[tokio::test]
async fn retries_a_busy_database_rather_than_leaving_the_guard_empty() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("native-1", 222, NOW)]);
    *store.live_read_failures.lock().unwrap() = 2;
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    let foreign = live.manager.reconcile_live_sessions().await;

    assert_eq!(
        foreign
            .iter()
            .map(|r| r.native_session_id.clone())
            .collect::<Vec<_>>(),
        vec!["native-1".to_string()]
    );
    assert_eq!(*store.live_reads.lock().unwrap(), 3);
    live.manager.stop_all().await;
}

/// `cadre run` names no session — the daemon mints the id — so a collision is impossible and the
/// guard must not fire on the common case.
#[tokio::test]
async fn never_refuses_a_fresh_wrapper_launch() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("native-1", 222, "T0")]);
    let live = live_manager(store, FakeProbe::new(|_| true, booted_at()));
    live.manager.reconcile_live_sessions().await;

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    assert_eq!(live.out.error_text(), "");
    assert_eq!(live.adapter.starts().len(), 1);
    live.manager.stop_all().await;
}

#[tokio::test]
async fn is_a_no_op_for_a_store_that_cannot_answer_rather_than_a_boot_failure() {
    let bare = live_manager(MemoryStore::bare(), FakeProbe::new(|_| true, booted_at()));
    assert!(bare.manager.reconcile_live_sessions().await.is_empty());
    bare.manager.stop_all().await;

    let broken = MemoryStore::shared();
    broken.seed_live(&[row("native-1", 222, NOW)]);
    // More failures than there are attempts: the guard gives up, and fails *open*.
    *broken.live_read_failures.lock().unwrap() = 99;
    let second = live_manager(broken, FakeProbe::new(|_| true, booted_at()));
    assert!(second.manager.reconcile_live_sessions().await.is_empty());
    second.manager.stop_all().await;
}

/// A surviving foreign PTY makes the conversation read `occupied`, so the roster offers to stop the
/// orphan rather than to write to a terminal nothing is reading.
#[tokio::test]
async fn a_surviving_foreign_pty_occupies_the_conversation_it_is_running() {
    let store = MemoryStore::shared();
    store.seed_live(&[row("native-1", 222, NOW)]);
    let live = live_manager(store, FakeProbe::new(|_| true, booted_at()));
    live.manager.reconcile_live_sessions().await;
    let queue = cadre_daemon::testing::EventQueue::new();
    live.manager.adopt(
        "native-1",
        "m",
        Vendor::Claude,
        "/b",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );

    assert_eq!(
        live.manager.state_of("native-1"),
        cadre_protocol::generated::SessionState::Occupied
    );
    live.manager.stop_all().await;
}

#[tokio::test]
async fn records_a_pty_backed_process_and_clears_the_row_when_it_ends() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(
        store.live.lock().unwrap().get("s-1").map(|r| r.pid),
        Some(4242),
        "the pid of the terminal this daemon owns"
    );

    live.manager.stop("s-1").await;

    assert!(
        store.live_keys().is_empty(),
        "the row goes with the process"
    );
    assert!(store.cleared.lock().unwrap().contains(&"s-1".to_string()));
    live.manager.stop_all().await;
}

/// **Issue #248.** A CLI that exits on its own — `/exit`, or a crash — leaves no row.
///
/// Nobody calls `stop` on this path: the pump's `finish_session` is the whole teardown, and it is
/// the one the TypeScript covered with `void this.retirePty(..)` while the port covered neither
/// half. So the row stood as a durable claim that this daemon was running a terminal it no longer
/// had, for the rest of the daemon's life. A restart then reads it back, and if that dead pid has
/// been reused within the same boot the conversation is refused (`foreign_pty_still_running`) and
/// reported `occupied` by a process that has nothing to do with it (`occupant_of`) — #187's class,
/// state outliving the thing it describes.
#[tokio::test]
async fn a_cli_that_exits_on_its_own_leaves_no_live_row_without_an_explicit_stop() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(
        store.live_keys(),
        vec!["s-1".to_string()],
        "the terminal was recorded"
    );

    // The CLI exits. Its event stream ends, and that is *all* that happens — no `stop`, no shutdown.
    live.adapter.end();
    for _ in 0..64 {
        if store.live_keys().is_empty() {
            break;
        }
        tokio::task::yield_now().await;
    }

    assert!(
        store.live_keys().is_empty(),
        "the row outlived the process it described: {:?}",
        store.live_keys()
    );
    // Cleared, not merely absent from a map: it is the *table* the next daemon reads.
    assert!(store.cleared.lock().unwrap().contains(&"s-1".to_string()));
    // And the session really did end the way this test claims, rather than the row having been
    // cleared by some other path.
    assert_eq!(
        live.manager.state_of("s-1"),
        cadre_protocol::generated::SessionState::Dead
    );
    live.manager.stop_all().await;
}

/// The pump's clear must not outlive its own binding and delete the **successor's** row.
///
/// Raised by review as the one way the #248 fix could regress something: the clear is keyed by
/// session id rather than by epoch, and it runs after the state lock is gone, so if it could overlap
/// the replacement's `record_live_pty` it would delete a row that describes a live process. It
/// cannot, and this pins the reason: every path that registers a replacement under the same session
/// id first awaits the outgoing pump (`stop` at ops.rs, `rebind_t1`, `evict_mirror`), and
/// `pump_finished` is now signalled *after* the retire — so the clear strictly precedes the record.
///
/// Driven through the realistic route: a message typed into a conversation whose CLI has exited
/// awakens it, which is `stop` followed by a fresh `start_managed` on the same id.
#[tokio::test]
async fn an_awakening_after_a_self_exit_keeps_the_row_of_the_binding_that_replaced_it() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(store.live_keys(), vec!["s-1".to_string()]);

    // The CLI exits on its own; the pump clears the row.
    live.adapter.end();
    for _ in 0..64 {
        if store.live_keys().is_empty() {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(store.live_keys().is_empty(), "the exit cleared it");

    // Now bring it back. A take-over of a conversation nothing is executing *is* an awakening —
    // `stop` on the same id, then a fresh `start_managed` that records its own row.
    live.manager
        .handle(
            ClientCommand::SessionTakeover(SessionTakeover {
                r#type: SessionTakeover::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u".to_string(),
                client_msg_id: "m-1".to_string(),
                force: false,
                kill: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    for _ in 0..64 {
        tokio::task::yield_now().await;
    }

    assert_eq!(
        live.adapter.starts().len(),
        2,
        "the awakening started a second binding; errors: {}",
        live.out.error_text()
    );
    assert_eq!(
        store.live.lock().unwrap().get("s-1").map(|r| r.pid),
        Some(4242),
        "the replacement's row stands: a clear from the dead pump did not follow it"
    );
    live.manager.stop_all().await;
}

/*
    **Discovery must not adopt the transcript of a session we are running.**

    A vendor that mints its native id after start -- Codex, and Claude before its first message --
    is unclaimed at spawn: `ops.rs` reads `vendor_session_id()` immediately and gets `None`, so
    nothing goes into `claimed_native_ids`. The transcript is named after that id, so the moment it
    exists on disk, discovery can see it and adopts it as a *second* session. That is the duplicate
    in the chat list: one row CADRE spawned, one row CADRE found.

    The set frozen at spawn cannot answer this, so `is_claimed` asks the live agents too.
*/
#[tokio::test]
async fn a_transcript_written_by_a_session_we_are_running_is_not_discoverable() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    // Nothing knew the native id at spawn, which is the whole premise.
    assert!(!live.manager.is_claimed("thread-1"));

    // The agent mints it, exactly as `set_vendor_session_id`'s other callers model.
    live.adapter.set_vendor_session_id(Some("thread-1"));

    assert!(
        live.manager.is_claimed("thread-1"),
        "the transcript of a session we are running must be exempt from discovery, or it is          adopted a second time and the chat list shows the same conversation twice",
    );
}

// The Codex shape of the same path: the row was written under the session id because the thread id
/// did not exist yet, and the id is learned before the CLI exits. Both names have to go, and the
/// *recorded* one is the one that matters — clearing only the late name leaves the real row behind.
#[tokio::test]
async fn a_cli_that_exits_on_its_own_clears_the_name_its_row_was_written_under() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(store.live_keys(), vec!["s-1".to_string()]);
    live.adapter.set_vendor_session_id(Some("thread-1"));

    live.adapter.end();
    for _ in 0..64 {
        if store.live_keys().is_empty() {
            break;
        }
        tokio::task::yield_now().await;
    }

    assert!(
        store.live_keys().is_empty(),
        "no row survives the process it described"
    );
    let cleared = store.cleared.lock().unwrap().clone();
    assert!(
        cleared.contains(&"s-1".to_string()),
        "the recorded name: {cleared:?}"
    );
    assert!(
        cleared.contains(&"thread-1".to_string()),
        "and the one learned later: {cleared:?}"
    );
    live.manager.stop_all().await;
}

/// A Codex-shaped teardown: the row is written under the session id (the thread id does not exist
/// yet) and the conversation learns the real one later.
///
/// The TypeScript deletes only the name the conversation holds at teardown, so the row written under
/// the session id survives — as a claim that this daemon is running a PTY it no longer has. The next
/// daemon then refuses to resume that conversation until the pid happens to die.
#[tokio::test]
async fn clears_the_row_under_the_name_it_was_written_with_not_the_one_learned_later() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(
        store.live_keys(),
        vec!["s-1".to_string()],
        "written under the id known at start"
    );
    // The thread starts and mints its id, which `stop` will read off the live session.
    live.adapter.set_vendor_session_id(Some("thread-1"));

    live.manager.stop("s-1").await;

    assert!(
        store.live_keys().is_empty(),
        "no row survives the process it described"
    );
    live.manager.stop_all().await;
}

/// The row is the one thing that survives a daemon that dies mid-teardown, so it may not be deleted
/// while the process it describes is still running.
///
/// The TypeScript deletes it first, because `retirePty` there also disposes the terminal *bridge*
/// and that has to precede the lifecycle broadcast. There is no bridge here, so the window buys
/// nothing and costs invariant I1 for exactly as long as the stop takes.
#[tokio::test]
async fn clears_the_live_row_only_after_the_process_has_stopped() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));
    let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let recorder = Arc::clone(&seen);
    let observed = Arc::clone(&store);
    live.adapter.on_stop(move || {
        recorder.lock().unwrap().extend(observed.live_keys());
    });

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    live.manager.stop("s-1").await;

    assert_eq!(
        seen.lock().unwrap().clone(),
        vec!["s-1".to_string()],
        "the row still stood while the CLI was shutting down"
    );
    assert!(store.live_keys().is_empty(), "and is gone once it has");
    live.manager.stop_all().await;
}

/// A `pty → sdk` rebind has no new terminal to overwrite the old row, so the row has to be cleared
/// explicitly — nothing else ever will.
#[tokio::test]
async fn a_pty_to_sdk_rebind_clears_the_row_the_terminal_left_behind() {
    let store = MemoryStore::shared();
    let pty = PtyAdapter::new("claude", 4242);
    let sdk = PtyAdapter::without_pty("claude-sdk");
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&pty) as Arc<_>);
    registry.register(Arc::clone(&sdk) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.conversations = Some(Arc::clone(&store) as Arc<_>);
    deps.process_probe = FakeProbe::new(|_| true, booted_at()) as Arc<_>;
    let manager = SessionManager::new(deps);

    manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(store.live_keys(), vec!["s-1".to_string()]);

    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    permission_mode: None,
                    profile_id: None,
                    mode: Some(SessionMode::Sdk),
                    endpoint: None,
                    model: None,
                    vendor: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    assert_eq!(
        sdk.starts().len(),
        1,
        "the rebind landed on the sdk adapter"
    );
    assert!(
        store.live_keys().is_empty(),
        "the row described a terminal the conversation no longer has"
    );
    manager.stop_all().await;
}

/// A `pty → pty` rebind whose native id was learned in between writes its row under a *new* name,
/// so the old one is not overwritten — it is left beside it, claiming a process that is gone.
///
/// This is the Codex shape again: the first binding started before the thread existed and recorded
/// itself under the session id.
#[tokio::test]
async fn a_pty_rebind_that_learns_its_native_id_clears_the_row_it_wrote_without_one() {
    let store = MemoryStore::shared();
    let live = live_manager(Arc::clone(&store), FakeProbe::new(|_| true, booted_at()));

    live.manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    assert_eq!(store.live_keys(), vec!["s-1".to_string()]);
    live.adapter.set_vendor_session_id(Some("thread-1"));

    live.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    permission_mode: None,
                    profile_id: None,
                    endpoint: Some("https://proxy.test".to_string()),
                    mode: None,
                    model: None,
                    vendor: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    assert_eq!(
        store.live_keys(),
        vec!["thread-1".to_string()],
        "one row, naming the process that is actually running"
    );
    live.manager.stop_all().await;
}

/// The last thing a CLI flushes on its way out belongs to the binding that was running it.
///
/// Ordering `stop_capture` before the agent — which the TypeScript does — leaves those bytes for a
/// later pass, and on a T1 whose restart *fails* there is no later pass at all.
#[tokio::test]
async fn a_rebind_captures_what_the_outgoing_process_flushed_on_its_way_out() {
    let dir = TempDir::new("cadre-dur-flush");
    let transcript = dir.write("native-1.jsonl", b"{\"turn\":1}\n");
    let vault = Arc::new(TranscriptVault::new(dir.join("vault")));
    let adapter = PtyAdapter::new("claude", 4242);
    adapter.set_vendor_session_id(Some("native-1"));
    let flushing = transcript.clone();
    adapter.on_stop(move || {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&flushing)
            .expect("append");
        file.write_all(b"{\"turn\":2}\n")
            .expect("flush the last line");
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.vault = Some(Arc::clone(&vault));
    deps.locate_transcript = Some(FixedLocate::at(transcript) as Arc<_>);
    // Never fires on its own: the pass under test is the one `stop_capture` runs.
    deps.capture_interval_ms = 1_000_000;
    let manager = SessionManager::new(deps);

    manager
        .handle(
            spawn_with(pty_args(&[])),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    permission_mode: None,
                    profile_id: None,
                    endpoint: Some("https://proxy.test".to_string()),
                    mode: None,
                    model: None,
                    vendor: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    assert_eq!(
        std::fs::read_to_string(vault.copy_path(Vendor::Claude, "native-1")).expect("copied"),
        "{\"turn\":1}\n{\"turn\":2}\n",
        "the outgoing binding's own loop mirrored its last turn"
    );
    manager.stop_all().await;
}

/// The size the PTY actually allocated, not the one that was asked for.
///
/// Recording the request would let a later rebind naming the *running* size compute a T1 restart —
/// a restart to change nothing.
#[tokio::test]
async fn records_the_size_the_pty_allocated_not_the_one_requested() {
    let adapter = PtyAdapter::allocating("claude", 4242, 100, 30);
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);

    let mut args = pty_args(&[]);
    args.cols = Some(80);
    args.rows = Some(24);
    manager
        .handle(spawn_with(args), &quiet_ctx("conn", Some(("u", "U"))))
        .await;

    let binding = manager.binding_of("s-1").expect("a live binding");
    assert_eq!((binding.cols, binding.rows), (Some(100), Some(30)));
    manager.stop_all().await;
}
