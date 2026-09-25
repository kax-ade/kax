//! #893: a session started in an over-broad folder keeps running, gets no `fs.*` write root, and
//! is told so once in its own event stream. (The grant list itself is `cadred`'s; see `fs.rs`.)

mod common;

use cadre_protocol::generated::EventKind;
use common::{quiet_ctx, Harness, HarnessOptions};

fn notices(h: &Harness) -> Vec<serde_json::Value> {
    h.out
        .session_events(EventKind::Status)
        .into_iter()
        .filter_map(|e| e.event.data)
        .filter(|d| d["phase"] == cadre_daemon::FS_WRITES_DISABLED_PHASE)
        .collect()
}

/// The root of the file system the temp directory is on: `/`, or a drive root such as `C:\` on
/// Windows, where a bare `/` is not an absolute path.
fn fs_root() -> std::path::PathBuf {
    std::env::temp_dir()
        .ancestors()
        .last()
        .expect("a root")
        .to_path_buf()
}

#[tokio::test]
async fn a_session_started_at_the_file_system_root_is_told_writes_are_disabled() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn_in(&fs_root(), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;

    let notices = notices(&h);
    assert_eq!(notices.len(), 1, "one notice: {notices:?}");
    let reason = notices[0]["reason"].as_str().expect("a reason");
    assert!(reason.contains("the root of a file system"), "{reason}");
    // It still started: the notice is not a refusal.
    assert_eq!(h.adapter.starts().len(), 1);
}

#[tokio::test]
async fn a_session_in_the_home_directory_is_told_too() {
    let home = tempfile::tempdir().expect("home");
    let h = Harness::build(HarnessOptions {
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.spawn_in(home.path(), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;

    let notices = notices(&h);
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(
        notices[0]["reason"]
            .as_str()
            .is_some_and(|r| r.contains("your home directory")),
        "{notices:?}"
    );
}

#[tokio::test]
async fn an_ordinary_folder_gets_no_notice() {
    let home = tempfile::tempdir().expect("home");
    let project = home.path().join("project");
    std::fs::create_dir_all(&project).expect("project");
    let h = Harness::build(HarnessOptions {
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.spawn_in(&project, &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;

    assert_eq!(notices(&h), Vec::<serde_json::Value>::new());
}

fn attach(session_id: &str) -> cadre_protocol::generated::ClientCommand {
    cadre_protocol::generated::ClientCommand::SessionAttach(
        cadre_protocol::generated::SessionAttach {
            r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
            session_id: session_id.to_string(),
            from_seq: 0,
        },
    )
}

fn detach(session_id: &str) -> cadre_protocol::generated::ClientCommand {
    cadre_protocol::generated::ClientCommand::SessionDetach(
        cadre_protocol::generated::SessionDetach {
            r#type: cadre_protocol::generated::SessionDetach::TYPE.to_string(),
            session_id: session_id.to_string(),
        },
    )
}

/// A mirrored conversation in an over-broad folder is told on its first materialisation, and a
/// mirror evicted for the live-tailer cap and opened again replays the notice exactly once: the
/// carried seed already says so, so it is neither lost nor repeated.
#[tokio::test]
async fn a_mirror_is_told_once_across_eviction() {
    use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
    use cadre_daemon::{AgentAdapter, SpawnOptions};
    let h = Harness::build(HarnessOptions {
        max_live_mirrors: 1,
        ..HarnessOptions::default()
    });
    let tail = FakeAdapter::new(FakeAdapterOptions {
        id: "tail".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let root = fs_root().to_string_lossy().into_owned();
    for id in ["mirror-1", "mirror-2"] {
        let tail = tail.clone();
        h.manager.register_deferred_mirror(
            id,
            "local",
            cadre_protocol::generated::Vendor::Claude,
            &root,
            std::sync::Arc::new(move |_offset| {
                let tail = tail.clone();
                Box::pin(async move { tail.start(SpawnOptions::default()).await })
            }),
            None,
            None,
            None,
            None,
            None,
            cadre_protocol::generated::SessionStatus::Running,
        );
    }
    let alice = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager.handle(attach("mirror-1"), &alice).await;
    h.settle().await;
    assert_eq!(notices(&h).len(), 1, "told on first materialisation");

    h.manager.handle(detach("mirror-1"), &alice).await;
    h.manager
        .handle(attach("mirror-2"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    assert!(
        h.manager.is_deferred_mirror("mirror-1"),
        "fixture: mirror-1 was not evicted"
    );

    let reopened = common::Sink::new();
    h.manager
        .handle(
            attach("mirror-1"),
            &common::ctx("c-3", Some(("u-3", "Cara")), &reopened),
        )
        .await;
    h.settle().await;
    let replayed = reopened
        .session_events(EventKind::Status)
        .into_iter()
        .filter(|e| e.session_id == "mirror-1")
        .filter_map(|e| e.event.data)
        .filter(|d| d["phase"] == cadre_daemon::FS_WRITES_DISABLED_PHASE)
        .count();
    assert_eq!(replayed, 1, "the reopened mirror replays the notice once");
}
