//! What a conversation is *called*, and the order the four answers are tried in. Issue #436.
//!
//! #435 removed the two bounds that were hiding history, which took one project on the reporting
//! machine from 6 listed conversations to 323 — and every one of them was named after its folder, so
//! the list went from truncated to indistinguishable. The fix is a chain, and the chain is the thing
//! worth testing:
//!
//! 1. **a name a person typed** (`session.rename`, remembered in `session_meta`);
//! 2. **the vendor's own title**, where the vendor writes one;
//! 3. **the first thing the human said**;
//! 4. **the folder**, which is where this started.
//!
//! Tiers 2 and 3 reach the daemon by the same door — `SessionManager::mark_title`, called by
//! discovery's title pass — so from here they are one tier, and which of the two produced a given
//! string is `cadre-adapter`'s business (`claude_title`, `codex_title`).
//!
//! Two orderings the chain has to survive, because a title arrives **behind** the roster and a
//! rename can land on either side of it: a rename before the title must not be overwritten, and a
//! rename after it must win. Both are below, and both would pass against an implementation that
//! simply always preferred one of the two — which is why the third case, clearing, is here as well:
//! it is the only one that proves the losing tier was *kept* rather than discarded.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::FakeAdapter;
use cadre_daemon::{AgentAdapter, SpawnOptions};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionRename, SessionSummary, Vendor,
};
use common::{quiet_ctx, Harness, HarnessOptions};

const ALICE: (&str, &str) = ("u-a", "Alice");

fn rename(session_id: &str, name: &str) -> ClientCommand {
    ClientCommand::SessionRename(SessionRename {
        r#type: SessionRename::TYPE.to_string(),
        session_id: session_id.to_string(),
        name: name.to_string(),
        request_id: None,
    })
}

fn mirror_factory(adapter: Arc<FakeAdapter>) -> cadre_daemon::MirrorFactory {
    Arc::new(move |_offset| {
        let adapter = adapter.clone();
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

/// The directory every mirror in this file runs in, and the one its remembered rows record.
///
/// Named rather than repeated because #485 made the cwd part of the stored row: `remember_mirror_title`
/// now writes it, and a test that passed a *different* directory from the one `discovered` registers
/// would be storing a row for a conversation that does not exist.
const CWD: &str = "C:/work/cadre";

/// One discovered conversation in [`CWD`], registered exactly as discovery registers it: summary
/// only, no tailer, and **no title** — deriving one costs a transcript read that the daemon's boot
/// deliberately does not pay.
fn discovered(h: &Harness, session_id: &str) {
    h.manager.register_deferred_mirror(
        session_id,
        "local",
        Vendor::Claude,
        CWD,
        mirror_factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
    );
}

fn summary_of(h: &Harness, session_id: &str) -> SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == session_id)
        .expect("summary")
}

fn lifecycle_count(h: &Harness, session_id: &str) -> usize {
    h.out
        .events()
        .into_iter()
        .filter(|e| {
            matches!(e, DaemonEvent::SessionLifecycle(l) if l.session_id == session_id)
        })
        .count()
}

async fn harness() -> Harness {
    let h = Harness::build(HarnessOptions::default());
    discovered(&h, "s-mirror");
    h.out.clear();
    h
}

/// Tier 4 → tier 2: the folder is what a row says until the title pass has read the file.
#[tokio::test]
async fn a_derived_title_replaces_the_folder_name() {
    let h = harness().await;
    assert_eq!(summary_of(&h, "s-mirror").name, "cadre", "the folder, to begin with");
    assert_eq!(summary_of(&h, "s-mirror").title, None);

    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");

    let row = summary_of(&h, "s-mirror");
    assert_eq!(row.name, "Replace SSH key on remote host");
    assert_eq!(row.title.as_deref(), Some("Replace SSH key on remote host"));
    assert_eq!(lifecycle_count(&h, "s-mirror"), 1, "the row is re-broadcast, or nobody sees it");
}

/// Tier 1 beats tier 2, whichever order they arrive in — half one.
///
/// The title lands *after* the rename, which is the ordering the deferred pass makes ordinary: a row
/// is listed, somebody names it, and only then does the title pass reach that file.
#[tokio::test]
async fn a_derived_title_never_overwrites_a_name_a_person_chose() {
    let h = harness().await;
    h.manager.handle(rename("s-mirror", "the deploy one"), &quiet_ctx("c-a", Some(ALICE))).await;

    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");

    let row = summary_of(&h, "s-mirror");
    assert_eq!(row.name, "the deploy one", "a derived title took the name a person typed");
    assert_eq!(
        row.title.as_deref(),
        Some("Replace SSH key on remote host"),
        "and it is still recorded, because clearing the name has to fall back to it"
    );
}

/// Half two: the rename lands after the title, and wins.
#[tokio::test]
async fn a_rename_beats_a_title_that_arrived_first() {
    let h = harness().await;
    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");

    h.manager.handle(rename("s-mirror", "the deploy one"), &quiet_ctx("c-a", Some(ALICE))).await;

    let row = summary_of(&h, "s-mirror");
    assert_eq!(row.name, "the deploy one");
    assert_eq!(row.title.as_deref(), Some("Replace SSH key on remote host"));
}

/// Clearing a name falls **down the chain**, not to blank.
///
/// This is the case that proves tier 2 was kept rather than folded into tier 1 and forgotten. It is
/// also the answer to "what does clearing do": the row goes back to what the conversation is about.
#[tokio::test]
async fn clearing_a_name_falls_back_to_the_derived_title() {
    let h = harness().await;
    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");
    h.manager.handle(rename("s-mirror", "the deploy one"), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(summary_of(&h, "s-mirror").name, "the deploy one");

    h.manager.handle(rename("s-mirror", "   "), &quiet_ctx("c-a", Some(ALICE))).await;

    assert_eq!(summary_of(&h, "s-mirror").name, "Replace SSH key on remote host");
}

/// And with nothing derived, clearing goes all the way to the folder — never to the empty string.
///
/// A blank `name` on the wire is the failure this rules out: the client renders it as a placeholder,
/// so a row cleared that way would read "Untitled session" for ever, which is the very sentence this
/// issue exists to remove from the list.
#[tokio::test]
async fn clearing_a_name_with_nothing_derived_falls_back_to_the_folder() {
    let h = harness().await;
    h.manager.handle(rename("s-mirror", "the deploy one"), &quiet_ctx("c-a", Some(ALICE))).await;

    h.manager.handle(rename("s-mirror", ""), &quiet_ctx("c-a", Some(ALICE))).await;

    assert_eq!(summary_of(&h, "s-mirror").name, "cadre");
}

/// A title the row already has costs nothing.
///
/// Discovery re-derives on growth, and a live conversation grows constantly, so the same string
/// arriving again must not put the whole row back on the wire — over a roster of hundreds that is a
/// broadcast storm for no change at all.
#[tokio::test]
async fn an_unchanged_title_is_not_re_broadcast() {
    let h = harness().await;
    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");
    assert_eq!(lifecycle_count(&h, "s-mirror"), 1);

    h.manager.mark_title("s-mirror", "Replace SSH key on remote host");

    assert_eq!(lifecycle_count(&h, "s-mirror"), 1, "the same title was broadcast twice");

    h.manager.mark_title("s-mirror", "Rotate the deploy key instead");
    assert_eq!(lifecycle_count(&h, "s-mirror"), 2, "a changed title is a real update");
}

/// A title for a session nothing knows about is dropped, not stored against nothing.
#[tokio::test]
async fn a_title_for_an_unknown_session_is_ignored() {
    let h = harness().await;
    h.manager.mark_title("s-nobody", "Replace SSH key on remote host");
    assert!(h.out.events().is_empty(), "{:?}", h.out.events().len());
}

// ── surviving a restart ───────────────────────────────────────────────────────────────────────

/// **The folder never appears.** Issue #436's tail: a title derived by one daemon is on the roster
/// the *instant* the next one registers the transcript, not a sweep later.
///
/// This is the case a user actually reports. The chain above already ends at the right answer, but
/// it gets there behind the roster — discovery lists a row, then reads the file, then broadcasts.
/// Every client that connects in that window sees a project whose every row reads the same word, and
/// on a machine with 481 sessions that window is the whole of a cold boot. A remembered title
/// collapses it: `apply_session_meta` finds the stored answer while the summary is still being built.
///
/// Asserted **before anything else runs** on the second daemon — no title pass, no sweep, no
/// `mark_title` — because "it is right eventually" is the behaviour that was already there and is
/// not what this fixes. The first store is dropped before the second opens, so what is under test is
/// the file rather than a shared connection.
#[tokio::test]
async fn a_remembered_title_is_on_the_first_roster_after_a_restart() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::MirrorTitleStore;

    let dir = std::env::temp_dir()
        .join(format!("cadre-title-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    // Daemon one: discover the transcript and derive its title, exactly as the sweep does.
    {
        let store = Arc::new(SqliteConversationStore::new(&path));
        let h = Harness::build(HarnessOptions {
            mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_mirror_titles().await;
        discovered(&h, "s-mirror");
        assert_eq!(summary_of(&h, "s-mirror").name, "cadre", "the folder, to begin with");

        h.manager.mark_title("s-mirror", "Repair the relay handshake");
        h.manager.remember_mirror_title("s-mirror", "Repair the relay handshake", 4_096, CWD).await;
        assert_eq!(summary_of(&h, "s-mirror").name, "Repair the relay handshake");
    }

    // Daemon two: a fresh manager over a freshly opened database, the same transcript rediscovered.
    let store = Arc::new(SqliteConversationStore::new(&path));
    let next = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_mirror_titles().await;
    discovered(&next, "s-mirror");

    let summary = summary_of(&next, "s-mirror");
    assert_eq!(
        summary.name, "Repair the relay handshake",
        "the very first summary carried the remembered title, not the folder"
    );
    assert_eq!(summary.title.as_deref(), Some("Repair the relay handshake"));

    // And the memo came back with it, so the next sweep does not re-read a file it already knows.
    assert_eq!(next.manager.mirror_title_size("s-mirror"), Some(4_096));
}

/// A name a **person** typed still beats a remembered title, in that order and after a restart.
///
/// The stored title is seeded into `summary.title`, which is tier 2 — so this is really a claim
/// about where the seeding happens: put it any later than `apply_session_meta`'s own read of
/// `session_meta` and it would overwrite the rename instead of losing to it.
#[tokio::test]
async fn a_rename_still_beats_a_remembered_title() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::MirrorTitleStore;
    use cadre_daemon_support::session_meta::SessionMetaStore;

    let dir = std::env::temp_dir()
        .join(format!("cadre-title-rename-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    {
        let store = Arc::new(SqliteConversationStore::new(&path));
        let h = Harness::build(HarnessOptions {
            mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
            session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        h.manager.hydrate_mirror_titles().await;
        discovered(&h, "s-mirror");
        h.manager.mark_title("s-mirror", "What the file says");
        h.manager.remember_mirror_title("s-mirror", "What the file says", 4_096, CWD).await;
        h.manager.handle(rename("s-mirror", "What I call it"), &quiet_ctx("c-a", Some(ALICE))).await;
        assert_eq!(summary_of(&h, "s-mirror").name, "What I call it");
    }

    let store = Arc::new(SqliteConversationStore::new(&path));
    let next = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    next.manager.hydrate_mirror_titles().await;
    discovered(&next, "s-mirror");

    let summary = summary_of(&next, "s-mirror");
    assert_eq!(summary.name, "What I call it", "the person's name outranks the file's");
    assert_eq!(
        summary.title.as_deref(),
        Some("What the file says"),
        "and the title is still kept underneath it, so clearing the name falls back to it"
    );
}

// ── the boot purge ────────────────────────────────────────────────────────────────────────────

/// **A title stored for a folder nobody registered is gone after the next boot.** Issue #485, part
/// two, end to end through the real database.
///
/// `derive_titles` no longer *writes* such rows, but that does nothing about the ones already there —
/// and it cannot, because the whole purpose of the table is that an unchanged transcript is never
/// re-read, so these rows are exactly the ones no future sweep will ever visit. Without a boot pass
/// they sit in `cadre.db` for ever. On the machine this was reported from, 197 of 483.
///
/// Written through `remember_mirror_title` rather than the store directly, so the row under test is
/// the shape the daemon actually produces, and asserted **on the second daemon** so what is proved is
/// the file rather than a shared in-memory set.
#[tokio::test]
async fn a_title_outside_every_registered_folder_is_purged_at_boot() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::MirrorTitleStore;

    let dir = std::env::temp_dir().join(format!("cadre-title-purge-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    // Daemon one, before the scope was tightened: both titles stored, as #471 did.
    {
        let store = Arc::new(SqliteConversationStore::new(&path));
        let h = Harness::build(HarnessOptions {
            mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_mirror_titles().await;
        h.manager.remember_mirror_title("s-in", "Repair the relay handshake", 4_096, CWD).await;
        h.manager
            .remember_mirror_title("s-out", "my p4 password is hunter2", 512, "D:/games/mod")
            .await;
        assert_eq!(MirrorTitleStore::load(&*store).await.unwrap().len(), 2);
    }

    // Daemon two, with a registry that knows only about `CWD`.
    let store = Arc::new(SqliteConversationStore::new(&path));
    let next = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_mirror_titles().await;
    next.manager.purge_unpublishable_mirror_titles(Some(&|cwd: &str| cwd == CWD)).await;

    let rows = MirrorTitleStore::load(&*store).await.unwrap();
    assert_eq!(rows.len(), 1, "the out-of-scope row was deleted from the table");
    assert_eq!(rows[0].session_id, "s-in");
    // And the in-memory set agrees, which is what `apply_session_meta` reads while building a summary.
    assert_eq!(next.manager.mirror_title_size("s-in"), Some(4_096));
    assert_eq!(
        next.manager.mirror_title_size("s-out"),
        None,
        "and it cannot reach a roster either, purge order being memory-then-disk"
    );
}

/// **The pre-#485 table clears itself**, because its rows carry no cwd to test.
///
/// The legacy row is written as a `cwd: None` record through the store trait rather than as raw SQL
/// against the four-column table #471 shipped. That half — the `ALTER TABLE`, and a real `NULL`
/// reading back as `None` — is covered where `rusqlite` is in scope, by
/// `upgrades_a_mirror_title_table_written_before_the_cwd_column` in `cadre-daemon-support`. What is
/// under test *here* is the daemon-level consequence: such a row does not survive a boot.
///
/// The cost is one cold derive of the corpus — 695 ms for 481, measured, off the boot path — which is
/// what every boot paid before #471 existed.
#[tokio::test]
async fn a_row_with_no_recorded_folder_is_cleared_at_boot() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::{MirrorTitleRecord, MirrorTitleStore};

    let dir = std::env::temp_dir().join(format!("cadre-title-legacy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    let store = Arc::new(SqliteConversationStore::new(&path));
    MirrorTitleStore::put(
        &*store,
        &MirrorTitleRecord {
            session_id: "s-legacy".into(),
            title: "what they typed".into(),
            size: 12,
            updated_at: "2026-08-27T00:00:00.000Z".into(),
            cwd: None,
        },
        cadre_daemon_support::mirror_title::DEFAULT_MIRROR_TITLE_CAP,
    )
    .await
    .unwrap();
    let h = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        ..HarnessOptions::default()
    });
    h.manager.hydrate_mirror_titles().await;
    // A scope that would accept anything it *could* ask about. The row goes anyway: there is no
    // directory on it, so this is not the scope refusing it, it is the row having no answer.
    h.manager.purge_unpublishable_mirror_titles(Some(&|_: &str| true)).await;

    assert!(MirrorTitleStore::load(&*store).await.unwrap().is_empty());

    // And it is **self-limiting**: the row written after the purge carries a cwd, so a second boot
    // over the same registry finds nothing to do. Without this the daemon would re-derive the whole
    // corpus on every boot for ever, which is worse than the defect being fixed.
    h.manager.remember_mirror_title("s-in", "Repair the relay handshake", 4_096, CWD).await;
    h.manager.purge_unpublishable_mirror_titles(Some(&|cwd: &str| cwd == CWD)).await;
    assert_eq!(MirrorTitleStore::load(&*store).await.unwrap().len(), 1, "the fresh row survived");
}

/// No registry means nothing is purged — the permissive default, matching `publish_scope`'s own.
///
/// An embedder with no project list has no binding to publish over anyway, so a purge there could
/// only destroy a local convenience to no end. Asserted so the `None` branch is a decision on the
/// record rather than something inferred from an early return.
#[tokio::test]
async fn purges_nothing_when_there_is_no_registry_to_ask() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::MirrorTitleStore;

    let dir = std::env::temp_dir().join(format!("cadre-title-noscope-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    let store = Arc::new(SqliteConversationStore::new(&path));
    let h = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        ..HarnessOptions::default()
    });
    h.manager.hydrate_mirror_titles().await;
    h.manager.remember_mirror_title("s-anywhere", "Something", 1, "D:/games/mod").await;

    h.manager.purge_unpublishable_mirror_titles(None).await;

    assert_eq!(MirrorTitleStore::load(&*store).await.unwrap().len(), 1);
    assert_eq!(h.manager.mirror_title_size("s-anywhere"), Some(1));
}

/// **A row the in-memory cap kept out of the set is still deleted.**
///
/// The purge used to decide from `state.mirror_titles`, and `MirrorTitleSet::from_records` trims to
/// the process's cap — so on a table longer than the cap the overflow rows were invisible to it and
/// would have survived every boot for ever, since nothing else ever revisits them. The purge now
/// re-reads the table instead. (Raised by an independent review.)
///
/// Driven with `mirror_title_cap: Some(1)` so the arithmetic is small and exact: two rows on disk, one
/// slot in the set, and the row that must go is the one the set could not hold.
#[tokio::test]
async fn purges_an_out_of_scope_row_the_cap_evicted_from_the_set() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::mirror_title::{MirrorTitleRecord, MirrorTitleStore};

    let dir = std::env::temp_dir().join(format!("cadre-title-overflow-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    let store = Arc::new(SqliteConversationStore::new(&path));
    // Written with a generous cap so both rows land on disk, oldest first.
    for (id, cwd, at) in [
        ("s-out", "D:/games/mod", "2026-08-27T00:00:00.000Z"),
        ("s-in", CWD, "2026-08-27T00:00:09.000Z"),
    ] {
        MirrorTitleStore::put(
            &*store,
            &MirrorTitleRecord {
                session_id: id.into(),
                title: format!("title for {id}"),
                size: 10,
                updated_at: at.into(),
                cwd: Some(cwd.into()),
            },
            8192,
        )
        .await
        .unwrap();
    }
    assert_eq!(MirrorTitleStore::load(&*store).await.unwrap().len(), 2);

    // A daemon whose cap is 1: hydration keeps the newest row only, so `s-out` is not in the set.
    let h = Harness::build(HarnessOptions {
        mirror_title_store: Some(Arc::clone(&store) as Arc<dyn MirrorTitleStore>),
        mirror_title_cap: Some(1),
        ..HarnessOptions::default()
    });
    h.manager.hydrate_mirror_titles().await;
    assert_eq!(h.manager.mirror_title_size("s-out"), None, "the cap kept it out of the set");

    h.manager.purge_unpublishable_mirror_titles(Some(&|cwd: &str| cwd == CWD)).await;

    let rows = MirrorTitleStore::load(&*store).await.unwrap();
    assert_eq!(rows.len(), 1, "the row the set never held was still deleted from the table");
    assert_eq!(rows[0].session_id, "s-in");
}
