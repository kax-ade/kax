//! Ported from `packages/daemon/src/conversation/store.test.ts` and `vault.test.ts`. Cases the
//! TypeScript does not have are marked **new**.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use cadre_protocol::generated::{BindingSpec, SessionMode, Vendor};

use super::store::NewConversation;
use super::*;
use crate::testing::TempDir;

fn spec(mode: SessionMode) -> BindingSpec {
    BindingSpec {
        vendor: Vendor::Claude,
        mode,
        model: None,
        profile_id: None,
        // Never persisted -- see the read in `store.rs` for why an awakened binding starts asking.
        permission_mode: None,
        endpoint: None,
        mcp: None,
        cols: None,
        rows: None,
    }
}

fn conversation(id: &str) -> NewConversation {
    NewConversation {
        id: id.into(),
        at: "T0".into(),
        ..NewConversation::default()
    }
}

/// A store under a *nested* path, so "creates the directory it needs" is exercised by every case
/// rather than by one.
fn temp_store() -> (TempDir, std::path::PathBuf, SqliteConversationStore) {
    let dir = TempDir::new("cadre-conv");
    let path = dir.join("nested").join("cadre.db");
    let store = SqliteConversationStore::new(&path);
    (dir, path, store)
}

// ── SqliteConversationStore ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn creates_no_database_until_something_is_written() {
    // A host constructed and thrown away — every test that builds one — must not leave a file in a
    // real home directory.
    let (_dir, path, _store) = temp_store();
    assert!(!path.exists());
}

#[tokio::test]
async fn keeps_exactly_one_live_binding_per_conversation_across_a_rebind() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "T1")
        .await
        .unwrap();
    store
        .open_binding(
            "c-1",
            BindingSpec {
                model: Some("opus".into()),
                ..spec(SessionMode::Pty)
            },
            "T2",
        )
        .await
        .unwrap();

    assert_eq!(
        store.live_binding("c-1").await.unwrap(),
        Some(BindingSpec {
            model: Some("opus".into()),
            ..spec(SessionMode::Pty)
        })
    );
    let history = store.binding_history("c-1").await.unwrap();
    assert_eq!(
        history
            .iter()
            .map(|row| (row.spec.mode, row.ended_at.clone()))
            .collect::<Vec<_>>(),
        vec![
            (SessionMode::Sdk, Some("T2".into())),
            (SessionMode::Pty, None)
        ]
    );
    assert_eq!(history.iter().filter(|r| r.ended_at.is_none()).count(), 1);
}

#[tokio::test]
async fn round_trips_the_whole_binding_including_the_mcp_name_set() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    let binding = BindingSpec {
        model: Some("opus".into()),
        endpoint: Some("https://p.test".into()),
        mcp: Some(vec!["a".into(), "b".into()]),
        ..spec(SessionMode::Sdk)
    };
    store
        .open_binding("c-1", binding.clone(), "T1")
        .await
        .unwrap();
    assert_eq!(store.live_binding("c-1").await.unwrap(), Some(binding));
}

#[tokio::test]
async fn round_trips_a_pty_bindings_terminal_size() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    let binding = BindingSpec {
        cols: Some(120),
        rows: Some(40),
        profile_id: Some("work".into()),
        ..spec(SessionMode::Pty)
    };
    store
        .open_binding("c-1", binding.clone(), "T1")
        .await
        .unwrap();
    assert_eq!(
        store.live_binding("c-1").await.unwrap(),
        Some(binding.clone())
    );
    assert_eq!(
        store
            .binding_history("c-1")
            .await
            .unwrap()
            .last()
            .unwrap()
            .spec
            .profile_id
            .as_deref(),
        Some("work")
    );
}

/// **new.** The same rule as the test below, for the column that was missed by it.
///
/// `conversation.cwd` is declared *inside* `CREATE TABLE IF NOT EXISTS conversation` and was not in
/// `MIGRATIONS`, so a `cadre.db` written before that column existed kept the five-column shape and
/// every `create_conversation` failed with `table conversation has no column named cwd` — which is
/// every spawn, because a spawn records its conversation before it starts anything. Measured on a
/// real daemon whose database predated the column: it could not launch a single session.
///
/// The test below did not catch it because its "P1 shape" already spells `cwd TEXT`. A legacy
/// fixture that already has the column under test cannot fail, so this one states the real thing —
/// `id, project_id, title, created_at, updated_at`, exactly what `PRAGMA table_info` reported on the
/// database that was stuck.
#[tokio::test]
async fn adds_the_cwd_column_to_a_database_written_before_it_existed() {
    let dir = TempDir::new("cadre-conv-cwd");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT, title TEXT,
                   created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE binding (conversation_id TEXT NOT NULL, vendor TEXT NOT NULL, mode TEXT NOT NULL,
                   model TEXT, endpoint TEXT, mcp TEXT, started_at TEXT NOT NULL, ended_at TEXT);
                 INSERT INTO conversation VALUES ('c-old', NULL, NULL, 'T0', 'T0');",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    // The failure was here, on the INSERT, before any binding was opened.
    store
        .create_conversation(NewConversation {
            id: "c-1".into(),
            cwd: Some("/home/you/cadre-mm".into()),
            at: "T1".into(),
            ..NewConversation::default()
        })
        .await
        .unwrap();

    // And it has to be readable, not merely writable: the migrated column is the one every resume
    // path reads back.
    let record = store.get_conversation("c-1").await.unwrap().unwrap();
    assert_eq!(record.cwd.as_deref(), Some("/home/you/cadre-mm"));

    // The row that predates the column reads back with no cwd rather than failing.
    let old = store.get_conversation("c-old").await.unwrap().unwrap();
    assert_eq!(old.cwd, None);
    store.close().await.unwrap();

    // **And again on the next boot**, which is the run that exercises the swallowed failure: SQLite
    // has no `ADD COLUMN IF NOT EXISTS`, so the second daemon start re-issues the same `ALTER` and
    // must treat `duplicate column name: cwd` as success. Opening once would leave that predicate
    // untested and a database that works exactly once. (Raised by an independent review.)
    let reopened = SqliteConversationStore::new(&path);
    reopened
        .create_conversation(NewConversation {
            id: "c-2".into(),
            cwd: Some("/second/boot".into()),
            at: "T2".into(),
            ..NewConversation::default()
        })
        .await
        .unwrap();
    assert_eq!(
        reopened
            .get_conversation("c-2")
            .await
            .unwrap()
            .unwrap()
            .cwd
            .as_deref(),
        Some("/second/boot")
    );
    assert_eq!(
        reopened
            .get_conversation("c-1")
            .await
            .unwrap()
            .unwrap()
            .cwd
            .as_deref(),
        Some("/home/you/cadre-mm"),
        "the first boot's row must survive the second boot's migration"
    );
    reopened.close().await.unwrap();
}

/// The actual P1 shape, created here rather than by the current store: `CREATE TABLE IF NOT
/// EXISTS` does nothing to a file that already exists, so without `MIGRATIONS` a P1 `cadre.db`
/// keeps the old columns and every `open_binding` fails with `no such column: term_cols`. A test
/// that builds the database through *this* store never has the old shape to migrate.
///
/// This is also the case that proves the port reads the TypeScript's file: the legacy database is
/// written with plain SQL, exactly as `node:sqlite` wrote it.
#[tokio::test]
async fn adds_the_size_columns_to_a_database_written_by_the_previous_schema() {
    let dir = TempDir::new("cadre-conv");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, cwd TEXT,
                   created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE binding (conversation_id TEXT NOT NULL, vendor TEXT NOT NULL, mode TEXT NOT NULL,
                   model TEXT, endpoint TEXT, mcp TEXT, started_at TEXT NOT NULL, ended_at TEXT);
                 INSERT INTO binding VALUES ('c-1', 'claude', 'sdk', NULL, NULL, NULL, 'T1', 'T2');",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .open_binding(
            "c-1",
            BindingSpec {
                cols: Some(100),
                rows: Some(30),
                ..spec(SessionMode::Pty)
            },
            "T3",
        )
        .await
        .unwrap();
    let live = store.live_binding("c-1").await.unwrap().unwrap();
    assert_eq!((live.cols, live.rows), (Some(100), Some(30)));
    // The pre-existing row survives, and reads back with no size rather than failing.
    let history = store.binding_history("c-1").await.unwrap();
    assert_eq!(
        history.iter().map(|row| row.spec.mode).collect::<Vec<_>>(),
        vec![SessionMode::Sdk, SessionMode::Pty]
    );
    assert_eq!(history[0].spec.cols, None);
    store.close().await.unwrap();
}

/// **The eviction queue round-trips.** `SessionMetaSet` is capped and evicts from the front, so the
/// order `load` hands back is not decoration: a restart that re-read the rows in some other order
/// would evict a different session than the daemon that wrote them would have.
///
/// Written so that **no other plausible ordering passes**: the ids are not in `session_id` order, and
/// the newest `updated_at` sits in the middle, so a timestamp sort would move it to the end.
#[tokio::test]
async fn reads_session_meta_back_in_the_order_it_was_written() {
    use crate::session_meta::{SessionMetaRecord, SessionMetaStore};

    let (_dir, _path, store) = temp_store();
    let row = |id: &str, at: &str| SessionMetaRecord {
        session_id: id.into(),
        name: None,
        done: true,
        updated_at: at.into(),
        kept: false,
        branched_from: None,
        pending_branch_seed: None,
        suspension: None,
        rewind_ledger: None,
    };
    store
        .save(&[row("z", "T1"), row("a", "T2"), row("m", "T1")])
        .await
        .unwrap();

    assert_eq!(
        store
            .load()
            .await
            .unwrap()
            .iter()
            .map(|r| r.session_id.clone())
            .collect::<Vec<_>>(),
        ["z".to_string(), "a".to_string(), "m".to_string()]
    );
    store.close().await.unwrap();
}

/// **A new *table* is idempotent on an existing database where a new *column* is not** — proved,
/// not assumed.
///
/// `session_meta` and `daemon_meta` are declared in `SCHEMA` and appear in no `MIGRATIONS` entry,
/// because `CREATE TABLE IF NOT EXISTS` does create a missing table on a database that already
/// exists — the thing `ALTER TABLE` cannot do for a column. That asymmetry is exactly what was got
/// wrong once (see the two cases above and the comment beside `live_session`), so the claim is
/// fenced here: a `cadre.db` written before `session_meta` existed must gain it and be usable, not
/// fail with `no such table`.
#[tokio::test]
async fn upgrades_a_database_written_before_session_meta_existed() {
    use crate::session_meta::{SessionMetaRecord, SessionMetaStore};

    let dir = TempDir::new("cadre-conv-meta");
    let path = dir.join("cadre.db");
    {
        // The shape shipped alongside `~/.cadre/done.json`: everything but the two new tables.
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, cwd TEXT,
                   created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE binding (conversation_id TEXT NOT NULL, vendor TEXT NOT NULL, mode TEXT NOT NULL,
                   model TEXT, endpoint TEXT, mcp TEXT, term_cols INTEGER, term_rows INTEGER,
                   started_at TEXT NOT NULL, ended_at TEXT);
                 CREATE TABLE live_session (native_session_id TEXT PRIMARY KEY, pid INTEGER NOT NULL,
                   cwd TEXT NOT NULL, started_at TEXT NOT NULL);
                 INSERT INTO conversation VALUES ('c-old', NULL, NULL, NULL, 'T0', 'T0');",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    // Empty rather than `no such table`, which is the failure this fences.
    assert_eq!(store.load().await.unwrap(), Vec::new());
    store
        .save(&[SessionMetaRecord {
            session_id: "s-1".into(),
            name: Some("the deploy one".into()),
            done: true,
            updated_at: "T1".into(),
            kept: false,
            branched_from: Some(r#"{"sessionId":"src"}"#.into()),
            pending_branch_seed: Some("frozen handover history".into()),
            suspension: None,
            rewind_ledger: None,
        }])
        .await
        .unwrap();
    let rows = store.load().await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name.as_deref(), Some("the deploy one"));
    assert!(rows[0].done);
    assert_eq!(
        rows[0].pending_branch_seed.as_deref(),
        Some("frozen handover history")
    );
    // #1027: the column a database from before branching gains, round-tripped.
    assert_eq!(
        rows[0].branched_from.as_deref(),
        Some(r#"{"sessionId":"src"}"#)
    );
    // The migration marker table came with it, and the row that predates both survives.
    assert!(!store.migration_flag("done.json").await.unwrap());
    store.set_migration_flag("done.json", "T1").await.unwrap();
    assert!(store.migration_flag("done.json").await.unwrap());
    assert!(store.get_conversation("c-old").await.unwrap().is_some());
    store.close().await.unwrap();

    // And again on the next boot, which is the run that would notice a non-idempotent `CREATE`.
    let reopened = SqliteConversationStore::new(&path);
    assert_eq!(
        reopened.load().await.unwrap().len(),
        1,
        "the rows survive a reopen"
    );
    assert!(reopened.migration_flag("done.json").await.unwrap());
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn re_running_the_migration_on_an_already_migrated_database_is_not_an_error() {
    let (_dir, path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .open_binding(
            "c-1",
            BindingSpec {
                cols: Some(80),
                rows: Some(24),
                ..spec(SessionMode::Pty)
            },
            "T1",
        )
        .await
        .unwrap();
    store.close().await.unwrap();

    let reopened = SqliteConversationStore::new(&path);
    let live = reopened.live_binding("c-1").await.unwrap().unwrap();
    assert_eq!((live.cols, live.rows), (Some(80), Some(24)));
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn records_and_forgets_the_pty_processes_the_daemon_owns() {
    let (_dir, _path, store) = temp_store();
    let live = store.as_live_sessions().expect("sqlite has live sessions");
    live.record_live_session(LiveSessionRecord {
        native_session_id: "n-1".into(),
        pid: 4242,
        cwd: "/work".into(),
        started_at: "T1".into(),
    })
    .await
    .unwrap();
    live.record_live_session(LiveSessionRecord {
        native_session_id: "n-2".into(),
        pid: 4243,
        cwd: "/other".into(),
        started_at: "T2".into(),
    })
    .await
    .unwrap();
    assert_eq!(
        live.live_sessions().await.unwrap(),
        vec![
            LiveSessionRecord {
                native_session_id: "n-1".into(),
                pid: 4242,
                cwd: "/work".into(),
                started_at: "T1".into()
            },
            LiveSessionRecord {
                native_session_id: "n-2".into(),
                pid: 4243,
                cwd: "/other".into(),
                started_at: "T2".into()
            },
        ]
    );
    // Re-recording the same session updates rather than duplicating: a rebind relaunches the PTY.
    live.record_live_session(LiveSessionRecord {
        native_session_id: "n-1".into(),
        pid: 5555,
        cwd: "/work".into(),
        started_at: "T3".into(),
    })
    .await
    .unwrap();
    assert_eq!(
        live.live_sessions()
            .await
            .unwrap()
            .iter()
            .find(|row| row.native_session_id == "n-1")
            .map(|row| row.pid),
        Some(5555)
    );
    live.clear_live_session("n-1").await.unwrap();
    assert_eq!(
        live.live_sessions()
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.native_session_id)
            .collect::<Vec<_>>(),
        vec!["n-2".to_string()]
    );
}

#[tokio::test]
async fn reports_no_live_binding_once_it_is_closed() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "T1")
        .await
        .unwrap();
    store.close_binding("c-1", "T2").await.unwrap();
    assert_eq!(store.live_binding("c-1").await.unwrap(), None);
}

#[tokio::test]
async fn keeps_conversations_independent() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .create_conversation(conversation("c-2"))
        .await
        .unwrap();
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "T1")
        .await
        .unwrap();
    store
        .open_binding(
            "c-2",
            BindingSpec {
                vendor: Vendor::Codex,
                ..spec(SessionMode::Sdk)
            },
            "T1",
        )
        .await
        .unwrap();
    assert_eq!(
        store.live_binding("c-1").await.unwrap().map(|b| b.vendor),
        Some(Vendor::Claude)
    );
    assert_eq!(
        store.live_binding("c-2").await.unwrap().map(|b| b.vendor),
        Some(Vendor::Codex)
    );
}

fn artifact(vendor: Vendor, native: &str, path: &str) -> ArtifactRecord {
    ArtifactRecord {
        conversation_id: "c-1".into(),
        vendor,
        native_session_id: native.into(),
        machine_id: "m".into(),
        path: path.into(),
        project_key: None,
        subpath: None,
        seq_from: None,
        seq_to: None,
        owned: true,
    }
}

#[tokio::test]
async fn dedups_artifacts_by_native_session_id_so_rediscovery_is_idempotent() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .record_artifact(artifact(Vendor::Claude, "n-1", "/one.jsonl"))
        .await
        .unwrap();
    store
        .record_artifact(artifact(Vendor::Claude, "n-1", "/two.jsonl"))
        .await
        .unwrap();
    let rows = store.artifacts_for("c-1").await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].path, "/two.jsonl");
    assert_eq!(
        store.conversation_for_native_id("n-1").await.unwrap(),
        Some("c-1".into())
    );
    assert_eq!(
        store.conversation_for_native_id("nope").await.unwrap(),
        None
    );
}

/// #1476: the repair's candidates are every conversation a vendor ran in with a `cwd`, each with
/// every binding span and whether a transcript of that vendor is filed under it already.
#[tokio::test]
async fn lists_the_conversations_a_vendor_ran_in_and_which_have_a_transcript_filed() {
    let (_dir, _path, store) = temp_store();
    for (id, cwd) in [
        ("c-1", Some("C:\\work\\wt-1")),
        ("c-2", Some("/work/wt-2")),
        ("c-3", None),
    ] {
        store
            .create_conversation(NewConversation {
                id: id.into(),
                cwd: cwd.map(Into::into),
                at: "T0".into(),
                ..NewConversation::default()
            })
            .await
            .unwrap();
    }
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "2026-10-26T01:00:00.000Z")
        .await
        .unwrap();
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "2026-10-26T02:00:00.000Z")
        .await
        .unwrap();
    store
        .open_binding("c-2", spec(SessionMode::Sdk), "2026-10-26T01:00:00.000Z")
        .await
        .unwrap();
    store
        .open_binding("c-3", spec(SessionMode::Sdk), "2026-10-26T01:00:00.000Z")
        .await
        .unwrap();
    store
        .record_artifact(ArtifactRecord {
            conversation_id: "c-2".into(),
            ..artifact(Vendor::Claude, "n-2", "/n-2.jsonl")
        })
        .await
        .unwrap();

    let bound = store.conversations_bound_to(Vendor::Claude).await.unwrap();
    assert_eq!(
        bound,
        vec![
            BoundConversation {
                id: "c-1".into(),
                cwd: "C:\\work\\wt-1".into(),
                bindings: vec![
                    (
                        "2026-10-26T01:00:00.000Z".into(),
                        Some("2026-10-26T02:00:00.000Z".into())
                    ),
                    ("2026-10-26T02:00:00.000Z".into(), None),
                ],
                filed: false,
            },
            BoundConversation {
                id: "c-2".into(),
                cwd: "/work/wt-2".into(),
                bindings: vec![("2026-10-26T01:00:00.000Z".into(), None)],
                filed: true,
            },
        ]
    );
    // No Codex binding ran anywhere, so there is no Codex transcript to look for.
    assert!(store
        .conversations_bound_to(Vendor::Codex)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn namespaces_artifact_ids_by_vendor_so_two_vendors_ids_cannot_collide() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .record_artifact(artifact(Vendor::Claude, "same", "/claude.jsonl"))
        .await
        .unwrap();
    store
        .record_artifact(artifact(Vendor::Codex, "same", "/codex.jsonl"))
        .await
        .unwrap();
    let mut rows: Vec<(Vendor, String)> = store
        .artifacts_for("c-1")
        .await
        .unwrap()
        .into_iter()
        .map(|row| (row.vendor, row.path))
        .collect();
    rows.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        rows,
        vec![
            (Vendor::Claude, "/claude.jsonl".to_string()),
            (Vendor::Codex, "/codex.jsonl".to_string())
        ]
    );
}

#[tokio::test]
async fn records_the_conversations_cwd_which_every_resume_path_needs() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(NewConversation {
            cwd: Some("C:/work/repo".into()),
            ..conversation("c-1")
        })
        .await
        .unwrap();
    assert_eq!(
        store
            .get_conversation("c-1")
            .await
            .unwrap()
            .and_then(|row| row.cwd),
        Some("C:/work/repo".into())
    );
}

#[tokio::test]
async fn preserves_owned_false_so_cadre_never_gcs_or_copies_a_humans_own_files() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .record_artifact(ArtifactRecord {
            owned: false,
            ..artifact(Vendor::Codex, "n-2", "/mirror.jsonl")
        })
        .await
        .unwrap();
    assert!(!store.artifacts_for("c-1").await.unwrap()[0].owned);
}

#[tokio::test]
async fn survives_being_reopened_the_point_of_persisting_at_all() {
    let (_dir, path, store) = temp_store();
    store
        .create_conversation(NewConversation {
            project_id: Some("p-1".into()),
            ..conversation("c-1")
        })
        .await
        .unwrap();
    store
        .open_binding(
            "c-1",
            BindingSpec {
                model: Some("opus".into()),
                ..spec(SessionMode::Sdk)
            },
            "T1",
        )
        .await
        .unwrap();
    store.close().await.unwrap();

    let reopened = SqliteConversationStore::new(&path);
    let row = reopened.get_conversation("c-1").await.unwrap().unwrap();
    assert_eq!(row.id, "c-1");
    assert_eq!(row.project_id.as_deref(), Some("p-1"));
    assert_eq!(
        reopened.live_binding("c-1").await.unwrap(),
        Some(BindingSpec {
            model: Some("opus".into()),
            ..spec(SessionMode::Sdk)
        })
    );
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn reopens_lazily_after_close_so_a_stop_start_cycle_needs_no_new_instance() {
    let (_dir, _path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store.close().await.unwrap();
    store
        .create_conversation(conversation("c-2"))
        .await
        .unwrap();
    assert!(store.get_conversation("c-1").await.unwrap().is_some());
    assert!(store.get_conversation("c-2").await.unwrap().is_some());
}

/// **new** — invariant I1 is a *database* constraint, not a code convention, and the whole reason
/// the schema carries a partial unique index. A second live binding inserted behind the store's
/// back must be refused by SQLite itself.
#[tokio::test]
async fn the_database_refuses_a_second_live_binding_even_when_the_code_does_not() {
    let (_dir, path, store) = temp_store();
    store
        .create_conversation(conversation("c-1"))
        .await
        .unwrap();
    store
        .open_binding("c-1", spec(SessionMode::Sdk), "T1")
        .await
        .unwrap();
    store.close().await.unwrap();

    let raw = rusqlite::Connection::open(&path).unwrap();
    let err = raw
        .execute(
            "INSERT INTO binding (conversation_id, vendor, mode, started_at, ended_at) \
             VALUES ('c-1', 'claude', 'pty', 'T2', NULL)",
            [],
        )
        .expect_err("two live bindings for one conversation");
    assert!(err.to_string().to_lowercase().contains("unique"), "{err}");
}

// ── Vault ─────────────────────────────────────────────────────────────────────────────────────

const DAY: i64 = 86_400_000;

#[test]
fn reads_a_usable_retention_setting_and_rejects_everything_else() {
    assert_eq!(
        read_cleanup_period_days(&serde_json::json!({ "cleanupPeriodDays": 45 })),
        Some(45.0)
    );
    assert_eq!(read_cleanup_period_days(&serde_json::json!({})), None);
    assert_eq!(
        read_cleanup_period_days(&serde_json::json!({ "cleanupPeriodDays": 0 })),
        None
    );
    assert_eq!(
        read_cleanup_period_days(&serde_json::json!({ "cleanupPeriodDays": "45" })),
        None
    );
    assert_eq!(read_cleanup_period_days(&serde_json::Value::Null), None);
}

#[test]
fn counts_down_to_the_vendors_own_sweep() {
    let now = 100 * DAY;
    assert_eq!(
        cleanup_threat(vault::CleanupInput {
            cleanup_period_days: Some(30.0),
            modified_at_ms: now - 25 * DAY,
            now_ms: now,
            warn_within_days: None,
        }),
        CleanupThreat {
            days_left: 5.0,
            threatened: true
        }
    );
    assert_eq!(
        cleanup_threat(vault::CleanupInput {
            cleanup_period_days: Some(30.0),
            modified_at_ms: now - DAY,
            now_ms: now,
            warn_within_days: None,
        }),
        CleanupThreat {
            days_left: 29.0,
            threatened: false
        }
    );
}

#[test]
fn never_reports_a_negative_countdown_for_a_transcript_already_past_the_window() {
    let now = 100 * DAY;
    assert_eq!(
        cleanup_threat(vault::CleanupInput {
            cleanup_period_days: Some(30.0),
            modified_at_ms: now - 90 * DAY,
            now_ms: now,
            warn_within_days: None,
        })
        .days_left,
        0.0
    );
}

#[test]
fn falls_back_to_the_vendors_default_when_settings_say_nothing() {
    let now = 100 * DAY;
    assert_eq!(
        cleanup_threat(vault::CleanupInput {
            cleanup_period_days: None,
            modified_at_ms: now,
            now_ms: now,
            warn_within_days: None,
        })
        .days_left,
        DEFAULT_CLEANUP_PERIOD_DAYS
    );
}

#[tokio::test]
async fn appends_only_what_is_new_using_the_copys_own_size_as_the_offset() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write("src.jsonl", "{\"a\":1}\n");
    let vault = TranscriptVault::new(dir.join("vault"));

    let first = vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    assert_eq!(first.copied, 8);
    std::fs::write(&source, "{\"a\":1}\n{\"b\":2}\n").unwrap();
    let second = vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    assert_eq!(second.copied, 8);
    assert_eq!(
        std::fs::read_to_string(vault.copy_path(Vendor::Claude, "n-1")).unwrap(),
        "{\"a\":1}\n{\"b\":2}\n"
    );
}

#[tokio::test]
async fn copies_nothing_when_the_vendor_has_written_nothing_new() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write("src.jsonl", "{\"a\":1}\n");
    let vault = TranscriptVault::new(dir.join("vault"));
    vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    assert_eq!(
        vault
            .capture(Vendor::Claude, "n-1", &source)
            .await
            .unwrap()
            .copied,
        0
    );
}

/// A source shorter than the copy was swept and recreated, not rewritten. The copy is the durable
/// one — following it backwards would destroy the very history it exists to keep.
#[tokio::test]
async fn never_truncates_the_copy_when_the_vendor_file_shrank() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write("src.jsonl", "{\"a\":1}\n{\"b\":2}\n");
    let vault = TranscriptVault::new(dir.join("vault"));
    vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    std::fs::write(&source, "{\"c\":3}\n").unwrap();

    let result = vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    assert_eq!(result.copied, 0);
    assert!(result.source_shrank);
    assert_eq!(
        std::fs::read_to_string(vault.copy_path(Vendor::Claude, "n-1")).unwrap(),
        "{\"a\":1}\n{\"b\":2}\n"
    );
}

/// A source that was swept and recreated grows past the copy's size again. Appending its tail from
/// the stale offset would join two unrelated histories in one file, which no size check can
/// notice — so the bytes at the boundary are compared.
#[tokio::test]
async fn refuses_to_splice_a_recreated_transcript_onto_the_copy() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write("src.jsonl", "{\"a\":1}\n{\"b\":2}\n");
    let vault = TranscriptVault::new(dir.join("vault"));
    vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    std::fs::write(&source, "{\"x\":9}\n{\"y\":9}\n{\"z\":9}\n").unwrap();

    let result = vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    assert_eq!(result.copied, 0);
    assert!(result.source_shrank);
    assert_eq!(
        std::fs::read_to_string(vault.copy_path(Vendor::Claude, "n-1")).unwrap(),
        "{\"a\":1}\n{\"b\":2}\n"
    );
}

/// The final pass at teardown gets one chance; a chunked copy that stopped after one read would
/// lose the tail it was supposed to save.
#[tokio::test]
async fn copies_a_delta_larger_than_one_read_chunk_in_a_single_pass() {
    let dir = TempDir::new("cadre-vault");
    let line = format!("{}\n", "x".repeat(4095));
    let source = dir.write("src.jsonl", line.repeat(600)); // ~2.4 MiB, over the 1 MiB chunk
    let vault = TranscriptVault::new(dir.join("vault"));
    let result = vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    let expected = (line.len() * 600) as u64;
    assert_eq!(result.copied, expected);
    assert_eq!(result.size, expected);
    assert_eq!(
        std::fs::metadata(vault.copy_path(Vendor::Claude, "n-1"))
            .unwrap()
            .len(),
        expected,
        "the copy on disk is short of what capture reported"
    );
}

#[test]
fn keeps_vendors_in_separate_directories_matching_their_own_naming() {
    let dir = TempDir::new("cadre-vault");
    let vault = TranscriptVault::new(dir.join("vault"));
    assert!(vault
        .copy_path(Vendor::Claude, "n-1")
        .ends_with(std::path::Path::new("claude").join("n-1.jsonl")));
    assert!(vault
        .copy_path(Vendor::Codex, "n-1")
        .ends_with(std::path::Path::new("codex").join("n-1.jsonl")));
}

/// Durability layer 3: plain `claude --resume` then works on a conversation older than the
/// vendor's own retention window.
#[tokio::test]
async fn materializes_a_swept_transcript_back_into_the_vendor_directory() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write(
        std::path::Path::new("vendor").join("n-1.jsonl"),
        "{\"a\":1}\n",
    );
    let vault = TranscriptVault::new(dir.join("vault"));
    vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();

    std::fs::remove_file(&source).unwrap();
    assert!(vault.restore(Vendor::Claude, "n-1", &source).await.unwrap());
    assert_eq!(std::fs::read_to_string(&source).unwrap(), "{\"a\":1}\n");
}

#[tokio::test]
async fn never_overwrites_a_transcript_the_vendor_still_has() {
    let dir = TempDir::new("cadre-vault");
    let source = dir.write("n-1.jsonl", "{\"a\":1}\n");
    let vault = TranscriptVault::new(dir.join("vault"));
    vault.capture(Vendor::Claude, "n-1", &source).await.unwrap();
    std::fs::write(&source, "{\"a\":1}\n{\"newer\":true}\n").unwrap();

    assert!(!vault.restore(Vendor::Claude, "n-1", &source).await.unwrap());
    assert!(std::fs::read_to_string(&source).unwrap().contains("newer"));
}

#[tokio::test]
async fn does_nothing_when_there_is_no_copy_to_restore_from() {
    let dir = TempDir::new("cadre-vault");
    let vault = TranscriptVault::new(dir.join("vault"));
    let dest = dir.join("dest.jsonl");
    assert!(!vault
        .restore(Vendor::Claude, "missing", &dest)
        .await
        .unwrap());
    assert!(!dest.exists());
}

fn counting_pass(
    counter: Arc<AtomicUsize>,
    fail: bool,
) -> Arc<dyn Fn() -> futures::future::BoxFuture<'static, ()> + Send + Sync> {
    Arc::new(move || {
        let counter = Arc::clone(&counter);
        Box::pin(async move {
            counter.fetch_add(1, Ordering::SeqCst);
            // "Durability must never take the live session down with it" — in Rust that is the
            // pass owning its own failure, since there is no rejected promise to swallow.
            if fail {
                let _: Result<(), &str> = Err("disk full");
            }
        })
    })
}

#[tokio::test]
async fn runs_one_final_pass_on_stop_so_the_last_turn_is_not_lost_to_teardown() {
    let passes = Arc::new(AtomicUsize::new(0));
    // Never-firing timer: this isolates the final pass from the periodic one.
    let loop_ = CaptureLoop::new(
        counting_pass(Arc::clone(&passes), false),
        Duration::from_secs(1_000_000),
    );
    loop_.start();
    assert_eq!(passes.load(Ordering::SeqCst), 0);
    loop_.stop().await;
    assert_eq!(passes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn survives_a_failing_pass_rather_than_taking_the_session_down() {
    let passes = Arc::new(AtomicUsize::new(0));
    let loop_ = CaptureLoop::new(
        counting_pass(Arc::clone(&passes), true),
        Duration::from_secs(1_000_000),
    );
    loop_.start();
    loop_.stop().await;
    assert_eq!(passes.load(Ordering::SeqCst), 1);
}

/// #1476: a poke runs the next pass now, on the loop's own task, rather than at the end of the
/// interval — how the daemon files a chat's artifact as soon as the agent names its transcript.
#[tokio::test]
async fn a_poke_runs_the_next_pass_without_waiting_for_the_timer() {
    let passes = Arc::new(AtomicUsize::new(0));
    let loop_ = CaptureLoop::new(
        counting_pass(Arc::clone(&passes), false),
        Duration::from_secs(1_000_000),
    );
    loop_.start();
    loop_.poke();
    for _ in 0..200 {
        if passes.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(passes.load(Ordering::SeqCst), 1, "the poke ran no pass");
    loop_.stop().await;
    assert_eq!(passes.load(Ordering::SeqCst), 2);
}

/// **new** — `start()` after `stop()` must stay stopped. The TypeScript guards it with a
/// `stopped` flag and nothing exercises the guard, so a rebind that re-started the old loop would
/// give one binding two capture writers, which is the corruption §2.2 is shaped to prevent.
#[tokio::test]
async fn a_stopped_loop_cannot_be_restarted() {
    let passes = Arc::new(AtomicUsize::new(0));
    let loop_ = CaptureLoop::new(
        counting_pass(Arc::clone(&passes), false),
        Duration::from_millis(5),
    );
    loop_.stop().await;
    loop_.start();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        passes.load(Ordering::SeqCst),
        1,
        "a stopped capture loop started ticking again"
    );
}

// ── mirror_title ──────────────────────────────────────────────────────────────────────────────

/// A derived title survives the daemon that derived it, which is the whole point of the table.
///
/// Asserted through a **second store over the same file** rather than the handle that wrote it,
/// because "the row is in memory" and "the row is on disk" are two different claims and only the
/// second one is what a restart inherits.
#[tokio::test]
async fn a_derived_title_is_read_back_after_a_restart() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let dir = TempDir::new("cadre-mirror-title");
    let path = dir.join("cadre.db");
    let record = MirrorTitleRecord {
        session_id: "s-1".into(),
        title: "Repair the relay handshake".into(),
        size: 4_096,
        updated_at: "2026-08-27T00:00:00.000Z".into(),
        cwd: Some("C:/work/registered".into()),
    };
    MirrorTitleStore::put(
        &SqliteConversationStore::new(&path),
        &record,
        DEFAULT_MIRROR_TITLE_CAP,
    )
    .await
    .unwrap();

    let reopened = SqliteConversationStore::new(&path);
    assert_eq!(
        MirrorTitleStore::load(&reopened).await.unwrap(),
        vec![record]
    );
}

/// Re-deriving the same session **replaces** its row rather than adding one.
///
/// The key is the session, not the derivation: Claude rewrites its `ai-title` as a conversation
/// grows, so a long-running session is re-derived on every sweep that sees it grow. Appending would
/// make the table's size a function of how long the daemon has been watching.
#[tokio::test]
async fn a_re_derived_title_replaces_the_row_it_supersedes() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let (_dir, _path, store) = temp_store();
    let row = |title: &str, size: u64| MirrorTitleRecord {
        session_id: "s-1".into(),
        title: title.into(),
        size,
        updated_at: "2026-08-27T00:00:00.000Z".into(),
        cwd: Some("C:/work/registered".into()),
    };
    MirrorTitleStore::put(
        &store,
        &row("Opening question", 1_024),
        DEFAULT_MIRROR_TITLE_CAP,
    )
    .await
    .unwrap();
    MirrorTitleStore::put(
        &store,
        &row("What it became about", 9_001),
        DEFAULT_MIRROR_TITLE_CAP,
    )
    .await
    .unwrap();

    let rows = MirrorTitleStore::load(&store).await.unwrap();
    assert_eq!(rows.len(), 1, "one session, one row");
    assert_eq!(rows[0].title, "What it became about");
    assert_eq!(
        rows[0].size, 9_001,
        "the size moved with the title it belongs to"
    );
}

/// The cap is enforced on write, so the table cannot grow without bound.
///
/// A row is written for every transcript discovery ever adopts, with no gesture from anybody, and
/// nothing deletes the row of a transcript that has been removed — so without this the table is a
/// durable leak. The newest survive: an evicted row costs one re-derivation, and the rows worth
/// keeping are the ones a client is about to ask for.
#[tokio::test]
async fn the_table_is_pruned_to_the_cap_newest_first() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore};

    let (_dir, _path, store) = temp_store();
    for i in 0..6 {
        MirrorTitleStore::put(
            &store,
            &MirrorTitleRecord {
                session_id: format!("s-{i}"),
                title: format!("title {i}"),
                size: 10,
                // Ascending, so the highest `i` is the newest and must be the survivor.
                updated_at: format!("2026-08-27T00:00:0{i}.000Z"),
                cwd: Some("C:/work/registered".into()),
            },
            3,
        )
        .await
        .unwrap();
    }

    let mut kept: Vec<String> = MirrorTitleStore::load(&store)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.session_id)
        .collect();
    kept.sort();
    assert_eq!(
        kept,
        ["s-3", "s-4", "s-5"],
        "the three newest survived the cap of 3"
    );
}

/// A `cadre.db` written before `mirror_title` existed gains the table rather than failing.
///
/// The same claim `upgrades_a_database_written_before_session_meta_existed` makes, re-made for this
/// table, because it is the claim that was got wrong once already (see the comment beside
/// `live_session`): "a new table needs no MIGRATIONS entry" holds only if `CREATE TABLE IF NOT
/// EXISTS` really does run against a database that already exists.
#[tokio::test]
async fn upgrades_a_database_written_before_mirror_title_existed() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let dir = TempDir::new("cadre-mirror-title-upgrade");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, cwd TEXT,
                   created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    // Empty rather than `no such table`, which is the failure this fences.
    assert_eq!(MirrorTitleStore::load(&store).await.unwrap(), Vec::new());
    let record = MirrorTitleRecord {
        session_id: "s-1".into(),
        title: "Still works".into(),
        size: 1,
        updated_at: "2026-08-27T00:00:00.000Z".into(),
        cwd: Some("C:/work/registered".into()),
    };
    MirrorTitleStore::put(&store, &record, DEFAULT_MIRROR_TITLE_CAP)
        .await
        .unwrap();
    assert_eq!(MirrorTitleStore::load(&store).await.unwrap(), vec![record]);
}

/// **A `cadre.db` written between #471 and #485 gains the `cwd` column rather than failing.**
///
/// This is the migration the "a whole new table needs no MIGRATIONS entry" rule does *not* cover, and
/// the failure mode is the quiet one: `CREATE TABLE IF NOT EXISTS` leaves an existing four-column
/// table exactly as it found it, so every `put` would fail with `no such column: cwd` — and a lost
/// title costs only one re-derivation, so nothing would break loudly. Every daemon upgraded in that
/// window would simply stop remembering titles. Precisely the trap the `conversation.cwd` comment in
/// `store.rs` records having been walked into once already.
///
/// The legacy table is written with the real four-column shape from #471, so this fails if the
/// `MIGRATIONS` line is removed.
#[tokio::test]
async fn upgrades_a_mirror_title_table_written_before_the_cwd_column() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let dir = TempDir::new("cadre-mirror-title-cwd-upgrade");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE mirror_title (session_id TEXT PRIMARY KEY, title TEXT NOT NULL,
                   size INTEGER NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO mirror_title VALUES ('s-legacy', 'what they typed', 12,
                   '2026-08-27T00:00:00.000Z');",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    // The pre-existing row reads back with **no** cwd, which is what marks it for the boot purge.
    let rows = MirrorTitleStore::load(&store).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].session_id, "s-legacy");
    assert_eq!(
        rows[0].cwd, None,
        "a row from before the column cannot answer the scope question"
    );

    // And a write still lands, which is the half that would have failed with `no such column`.
    let record = MirrorTitleRecord {
        session_id: "s-new".into(),
        title: "Still works".into(),
        size: 1,
        updated_at: "2026-08-27T00:00:01.000Z".into(),
        cwd: Some("C:/work/registered".into()),
    };
    MirrorTitleStore::put(&store, &record, DEFAULT_MIRROR_TITLE_CAP)
        .await
        .unwrap();
    let after = MirrorTitleStore::load(&store).await.unwrap();
    assert_eq!(
        after.iter().find(|r| r.session_id == "s-new"),
        Some(&record)
    );
}

/// `delete` removes exactly the named rows and leaves the rest — the disk half of the #485 purge.
#[tokio::test]
async fn delete_removes_only_the_named_titles() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let (_dir, _path, store) = temp_store();
    for id in ["s-keep", "s-drop-a", "s-drop-b"] {
        MirrorTitleStore::put(
            &store,
            &MirrorTitleRecord {
                session_id: id.into(),
                title: format!("title for {id}"),
                size: 10,
                updated_at: "2026-08-27T00:00:00.000Z".into(),
                cwd: Some("C:/work/registered".into()),
            },
            DEFAULT_MIRROR_TITLE_CAP,
        )
        .await
        .unwrap();
    }

    MirrorTitleStore::delete(&store, &["s-drop-a".to_string(), "s-drop-b".to_string()])
        .await
        .unwrap();

    let kept: Vec<String> = MirrorTitleStore::load(&store)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.session_id)
        .collect();
    assert_eq!(kept, ["s-keep"]);
}

/// An id that is not in the table is not an error, and neither is an empty list.
///
/// Both are the *normal* case for the #485 purge after its first run: it fires on every boot, finds
/// nothing, and must be silent about it. The empty case is also asserted not to have created the
/// database file — `with_db` opens lazily on purpose, and a purge that touched the disk on every boot
/// of a store nobody else used would defeat that.
#[tokio::test]
async fn deleting_nothing_is_not_an_error_and_does_not_open_the_database() {
    use crate::mirror_title::{MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP};

    let dir = TempDir::new("cadre-mirror-title-delete-noop");
    let path = dir.join("cadre.db");
    let store = SqliteConversationStore::new(&path);
    MirrorTitleStore::delete(&store, &[]).await.unwrap();
    assert!(
        !path.exists(),
        "an empty delete must not create the database"
    );

    MirrorTitleStore::put(
        &store,
        &MirrorTitleRecord {
            session_id: "s-1".into(),
            title: "kept".into(),
            size: 1,
            updated_at: "2026-08-27T00:00:00.000Z".into(),
            cwd: Some("C:/work/registered".into()),
        },
        DEFAULT_MIRROR_TITLE_CAP,
    )
    .await
    .unwrap();
    MirrorTitleStore::delete(&store, &["s-absent".to_string()])
        .await
        .unwrap();
    assert_eq!(MirrorTitleStore::load(&store).await.unwrap().len(), 1);
}

// ── transactions ──────────────────────────────────────────────────────────────────────────────

/// **A `COMMIT` that fails leaves the connection usable.** Issue #515.
///
/// SQLite leaves the transaction *active* when `COMMIT` returns `SQLITE_BUSY`, and the documented
/// recovery is `ROLLBACK`. Three of the four transaction sites in `store.rs` rolled back when the
/// transaction *body* failed and did nothing when the commit itself failed — so a busy commit
/// returned its error to one caller and left an open transaction on the handle every store trait
/// shares. The next writer then failed with `cannot start a transaction within a transaction`, and
/// kept failing until the daemon restarted, reported nowhere near the cause.
///
/// The failure is induced rather than mocked, and it is deterministic in this configuration: the
/// store sets no pragmas, so SQLite is in rollback-journal mode with `busy_timeout` 0. A second
/// connection holding a read transaction owns a SHARED lock; `BEGIN IMMEDIATE` may still take
/// RESERVED alongside it, but `COMMIT` needs EXCLUSIVE and cannot get it. That is a real busy commit,
/// on a real file, through the same code path the daemon uses.
///
/// The **second** `in_transaction` is the assertion. The first one failing is expected either way.
#[test]
fn a_busy_commit_does_not_wedge_the_connection() {
    use super::store::in_transaction;

    let dir = TempDir::new("cadre-busy-commit");
    let path = dir.join("cadre.db");

    let writer = rusqlite::Connection::open(&path).expect("writer");
    writer
        .execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        .expect("schema");

    let blocked = {
        // A reader holding SHARED for the length of this block.
        let reader = rusqlite::Connection::open(&path).expect("reader");
        reader.execute_batch("BEGIN").expect("reader begin");
        reader
            .query_row("SELECT count(*) FROM t", [], |row| row.get::<_, i64>(0))
            .expect("read");

        let outcome = in_transaction(&writer, |db| {
            db.execute("INSERT INTO t (id) VALUES (1)", [])?;
            Ok(())
        });
        // Not asserted as *the* error: what matters is that it failed at commit time and cleaned up.
        // A future SQLite that let this commit through would make the setup wrong, not the fix, and
        // the assertion below would then pass trivially — so the outcome is recorded and checked.
        reader.execute_batch("ROLLBACK").expect("reader rollback");
        outcome
    };
    assert!(
        blocked.is_err(),
        "the commit was expected to be refused while a reader held SHARED"
    );

    // The connection must still be usable. Without the rollback on the commit path this fails with
    // `cannot start a transaction within a transaction`, which is the wedge.
    in_transaction(&writer, |db| {
        db.execute("INSERT INTO t (id) VALUES (2)", [])?;
        Ok(())
    })
    .expect("the connection is still usable after a failed commit");

    let rows: i64 = writer
        .query_row("SELECT count(*) FROM t", [], |row| row.get(0))
        .expect("count");
    assert_eq!(
        rows, 1,
        "the refused transaction applied nothing; the later one applied once"
    );
}

/// A failing **body** rolls back and leaves the connection usable — the half that already worked.
///
/// Here so the test above cannot be the only thing standing between this file and a rewrite that
/// drops the body path while fixing the commit path.
#[test]
fn a_failing_body_rolls_back_and_leaves_the_connection_usable() {
    use super::store::in_transaction;

    let dir = TempDir::new("cadre-failing-body");
    let path = dir.join("cadre.db");
    let db = rusqlite::Connection::open(&path).expect("db");
    db.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        .expect("schema");

    let outcome = in_transaction(&db, |db| {
        db.execute("INSERT INTO t (id) VALUES (1)", [])?;
        // A duplicate primary key, so the *body* fails after a successful write.
        db.execute("INSERT INTO t (id) VALUES (1)", [])?;
        Ok(())
    });
    assert!(outcome.is_err());

    in_transaction(&db, |db| {
        db.execute("INSERT INTO t (id) VALUES (2)", [])?;
        Ok(())
    })
    .expect("usable");

    let ids: Vec<i64> = db
        .prepare("SELECT id FROM t ORDER BY id")
        .expect("prepare")
        .query_map([], |row| row.get(0))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows");
    assert_eq!(
        ids,
        vec![2],
        "the first transaction's partial write was rolled back whole"
    );
}

/// `mirror_entry` rows written before the subagent columns carry no `rules`, which is what makes
/// every cached refusal re-locate once on the first boot after the upgrade — the rule change those
/// columns arrived with (`crate::mirror_entry::LOCATE_RULES`). A row this build writes carries its
/// parent and its rules, and reads back with both.
#[tokio::test]
async fn upgrades_a_mirror_entry_table_written_before_the_subagent_columns() {
    use crate::mirror_entry::{MirrorEntryRecord, MirrorEntryStore, LOCATE_RULES};

    let dir = TempDir::new("cadre-conv-mirror-entry");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE mirror_entry (path TEXT PRIMARY KEY, vendor TEXT NOT NULL, session_id TEXT,
                   resume_id TEXT, cwd TEXT, size INTEGER NOT NULL, modified_ms INTEGER NOT NULL,
                   created_ms INTEGER, updated_at TEXT NOT NULL);
                 INSERT INTO mirror_entry VALUES ('/p/agent-1.jsonl', 'claude', NULL, NULL, NULL, 10, 20, NULL, 'T0');",
            )
            .unwrap();
    }

    let store = SqliteConversationStore::new(&path);
    let rows = store.load().await.unwrap();
    assert_eq!(rows.len(), 1, "the eight-column row is still readable");
    assert_eq!(rows[0].rules, None, "and is stale under this build's rules");
    assert!(!rows[0].matches(10, 20));

    store
        .put(
            &MirrorEntryRecord {
                path: "/p/agent-1.jsonl".into(),
                vendor: "claude".into(),
                session_id: Some("agent-1".into()),
                resume_id: Some("agent-1".into()),
                cwd: Some("/repo".into()),
                size: 10,
                modified_ms: 20,
                updated_at: "T1".into(),
                parent_session_id: Some("s-parent".into()),
                parent_tool_call_id: Some("toolu_1".into()),
                subagent_path: None,
                rules: Some(LOCATE_RULES),
                spawn_source: Some("claude-sdk".into()),
                spawn_source_detail: Some("sdk-cli".into()),
            },
            100,
        )
        .await
        .unwrap();
    let rows = store.load().await.unwrap();
    assert_eq!(rows.len(), 1);
    // #977's two columns, added to a database written before them.
    assert_eq!(rows[0].spawn_source.as_deref(), Some("claude-sdk"));
    assert_eq!(rows[0].spawn_source_detail.as_deref(), Some("sdk-cli"));
    assert_eq!(rows[0].parent_session_id.as_deref(), Some("s-parent"));
    assert_eq!(rows[0].parent_tool_call_id.as_deref(), Some("toolu_1"));
    assert_eq!(rows[0].rules, Some(LOCATE_RULES));
    assert!(rows[0].matches(10, 20));
    store.close().await.unwrap();
}

/// A delivered turn's attribution survives the daemon that delivered it (#1133), read back through
/// a second store over the same file, oldest first, and pruned to the cap oldest-first.
#[tokio::test]
async fn a_turn_attribution_is_read_back_after_a_restart_and_pruned_oldest_first() {
    use crate::turn_attribution::{text_hash, TurnAttributionRecord, TurnAttributionStore};

    let dir = TempDir::new("cadre-turn-attribution");
    let path = dir.join("cadre.db");
    let row = |text: &str| TurnAttributionRecord {
        vendor: "claude".into(),
        native_session_id: "s-1".into(),
        text_hash: text_hash(text),
        sent_hash: text_hash(text),
        sent_at: "2026-10-24T10:00:00.000Z".into(),
        attribution: r#"{"origin":"plugin","pluginOrigin":{"pluginId":"cadre.example"}}"#.into(),
    };
    let writer = SqliteConversationStore::new(&path);
    for text in ["a", "b", "c"] {
        TurnAttributionStore::put(&writer, &row(text), 2)
            .await
            .unwrap();
    }
    writer.close().await.unwrap();

    let reopened = SqliteConversationStore::new(&path);
    assert_eq!(
        TurnAttributionStore::load(&reopened).await.unwrap(),
        vec![row("b"), row("c")],
        "the oldest row is the one the cap dropped"
    );
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn upgrades_an_existing_session_meta_table_and_retains_rewind_recovery_after_reopen() {
    use crate::session_meta::SessionMetaStore;
    let dir = TempDir::new("cadre-rewind-meta-upgrade");
    let path = dir.join("cadre.db");
    {
        let legacy = rusqlite::Connection::open(&path).unwrap();
        legacy.execute_batch("CREATE TABLE session_meta (
            session_id TEXT PRIMARY KEY, name TEXT, done INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL, kept INTEGER NOT NULL DEFAULT 0,
            branched_from TEXT, pending_branch_seed TEXT, suspension TEXT);
            INSERT INTO session_meta VALUES ('source', 'source title', 0, 'T1', 0, NULL, NULL, NULL);").unwrap();
    }
    let store = SqliteConversationStore::new(&path);
    let mut rows = store.load().await.unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0].rewind_ledger.is_none());
    let ledger =
        r#"{"generation":1,"operations":[{"requestId":"op","recovery":{"prompt":"unsent"}}]}"#;
    rows[0].rewind_ledger = Some(ledger.into());
    store.save(&rows).await.unwrap();
    store.close().await.unwrap();
    let reopened = SqliteConversationStore::new(&path);
    let loaded = reopened.load().await.unwrap();
    assert_eq!(loaded, rows);
    assert_eq!(loaded[0].rewind_ledger.as_deref(), Some(ledger));
    reopened.close().await.unwrap();
}
