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

/// One discovered conversation in `C:/work/cadre`, registered exactly as discovery registers it:
/// summary only, no tailer, and **no title** — deriving one costs a transcript read that the
/// daemon's boot deliberately does not pay.
fn discovered(h: &Harness, session_id: &str) {
    h.manager.register_deferred_mirror(
        session_id,
        "local",
        Vendor::Claude,
        "C:/work/cadre",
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
