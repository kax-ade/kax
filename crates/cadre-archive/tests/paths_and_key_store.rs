//! Ports of `paths.test.ts` and `key-store.test.ts`.
//!
//! Both files are small, and both are about shapes another program depends on: the vendor CLIs
//! discover transcripts by path, and the key store's `set` refusal is what stops a second key
//! from orphaning already-sealed chunks.

use cadre_archive::key_store::SessionKeyStore;
use cadre_archive::paths::{
    claude_project_hash_for, reconstruct_claude_path, reconstruct_codex_path, ClaudePathOptions,
    CodexPathOptions, CodexRolloutTime,
};
use time::macros::utc_datetime;

fn temp_root(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("cadre-paths-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

#[tokio::test]
async fn reconstructs_claude_project_transcript_paths_from_cwd() {
    let root = temp_root("claude");
    let path = reconstruct_claude_path(
        "s-new",
        "C:\\foo.bar/baz",
        &ClaudePathOptions {
            projects_root: Some(root.clone()),
        },
    )
    .await
    .expect("path");

    assert_eq!(path, root.join("C--foo-bar-baz").join("s-new.jsonl"));
    assert!(path.parent().unwrap().is_dir());
}

#[test]
fn the_project_hash_replaces_exactly_four_characters() {
    // `:` `\` `/` `.` — and nothing else. A tilde or a space survives, which is what Claude
    // Code's own naming does.
    assert_eq!(claude_project_hash_for("~/a b.c:d\\e"), "~-a b-c-d-e");
}

#[tokio::test]
async fn reconstructs_codex_rollout_paths_matching_locate_codex() {
    let root = temp_root("codex");
    let session_id = "11111111-2222-4333-8444-555555555555";
    let now = utc_datetime!(2026-06-26 01:02:03.004);

    let path = reconstruct_codex_path(
        session_id,
        now.into(),
        &CodexPathOptions {
            sessions_root: Some(root.clone()),
        },
    )
    .await
    .expect("path");

    assert_eq!(
        path,
        root.join("2026").join("06").join("26").join(format!(
            "rollout-2026-06-26T01-02-03-004Z-{session_id}.jsonl"
        ))
    );
    assert!(path.parent().unwrap().is_dir());
}

#[tokio::test]
async fn reconstructs_codex_rollout_paths_with_signed_years_and_leap_seconds() {
    let root = tempfile::tempdir().expect("temp dir");
    let options = CodexPathOptions {
        sessions_root: Some(root.path().to_owned()),
    };
    let cases = [
        (
            utc_datetime!(0000-01-02 03:04:05).into(),
            "0/01/02/rollout-0000-01-02T03-04-05-000Z-s-new.jsonl",
        ),
        (
            utc_datetime!(-0001-01-02 03:04:05).into(),
            "-1/01/02/rollout--0001-01-02T03-04-05-000Z-s-new.jsonl",
        ),
        (
            utc_datetime!(+10000-01-02 03:04:05).into(),
            "10000/01/02/rollout-+10000-01-02T03-04-05-000Z-s-new.jsonl",
        ),
        (
            CodexRolloutTime::from_leap_second(utc_datetime!(2016-12-31 23:59:59.987654321))
                .expect("second 59"),
            "2016/12/31/rollout-2016-12-31T23-59-60-987Z-s-new.jsonl",
        ),
    ];

    for (stamp, expected) in cases {
        let path = reconstruct_codex_path("s-new", stamp, &options)
            .await
            .expect("path");
        assert_eq!(path, root.path().join(expected));
        assert!(path.parent().unwrap().is_dir());
    }
    assert!(CodexRolloutTime::from_leap_second(utc_datetime!(2016-12-31 23:59:58)).is_none());
}

#[test]
fn creates_a_key_on_first_ensure_and_returns_the_same_one() {
    let store = SessionKeyStore::new();
    let first = store.ensure("S1");
    assert_eq!(store.ensure("S1"), first);
    assert_eq!(store.get("S1"), Some(first));
}

#[test]
fn returns_none_for_an_unknown_session() {
    assert_eq!(SessionKeyStore::new().get("missing"), None);
}

#[test]
fn set_is_idempotent_and_refuses_a_different_value() {
    let store = SessionKeyStore::new();
    store.set("S1", "K").expect("first set");
    assert_eq!(store.get("S1").as_deref(), Some("K"));
    store.set("S1", "K").expect("idempotent");
    assert!(store.set("S1", "OTHER").is_err());
}

#[test]
fn replaces_an_existing_key_only_through_rotate() {
    let store = SessionKeyStore::new();
    store.set("S1", "K1").expect("first set");
    store.rotate("S1", "K2", None);
    assert_eq!(store.get("S1").as_deref(), Some("K2"));
    assert!(store.set("S1", "K3").is_err());
}

#[test]
fn drops_a_key_and_its_epoch_together() {
    let store = SessionKeyStore::new();
    store.ensure("A");
    store.ensure("B");
    let mut ids: Vec<String> = store.entries().into_iter().map(|(id, _)| id).collect();
    ids.sort();
    assert_eq!(ids, vec!["A".to_owned(), "B".to_owned()]);

    store.set_key_id("A", 3);
    assert!(store.has_key_id("A"));
    store.drop_session("A");
    assert_eq!(
        store
            .entries()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        vec!["B".to_owned()]
    );
    // The epoch must go with the key: a stale epoch for a session whose key was dropped would
    // stamp the next grant with an epoch that never sealed it.
    assert!(!store.has_key_id("A"));
}

/// Grants must not be published before the epoch is known — publishing at the default 0 would
/// claim the new key belongs to epoch 0, which the *old* key sealed.
#[test]
fn distinguishes_an_unknown_epoch_from_epoch_zero() {
    let store = SessionKeyStore::new();
    assert!(!store.has_key_id("S"));
    assert_eq!(store.key_id_of("S"), 0);
    store.set_key_id("S", 0);
    assert!(store.has_key_id("S"));
    assert_eq!(store.key_id_of("S"), 0);
}

#[test]
fn rotate_can_move_the_epoch_with_the_key() {
    let store = SessionKeyStore::new();
    store.set("S", "K1").expect("set");
    store.rotate("S", "K2", Some(5));
    assert_eq!(store.key_id_of("S"), 5);
    // …and leaves it alone when no epoch is supplied, because an epoch that no longer matches
    // its key is worse than one that is merely stale.
    store.rotate("S", "K3", None);
    assert_eq!(store.key_id_of("S"), 5);
}
