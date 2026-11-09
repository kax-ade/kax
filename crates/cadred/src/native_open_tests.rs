//! `fs.openNative`'s checks, against a real authorizer over real directories. Nothing is opened: the
//! launcher records what it was handed.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_fs::{FsAuthorizer, FsProtectedRoot, FsRequester, FsRootGrant, FsRootKind, ReplyContext};
use cadre_protocol::generated::{DaemonEvent, FsNativeAction, FsOpenNativeCmd, Role};

use super::{answer, decide, is_network_path, Launcher, NativeAction};

struct Wire {
    id: String,
    replies: Mutex<Vec<DaemonEvent>>,
}

impl Wire {
    fn local() -> Self {
        Self {
            id: "local-socket-1".into(),
            replies: Mutex::new(Vec::new()),
        }
    }
    fn relay() -> Self {
        Self {
            id: "relay:machine:user-1".into(),
            replies: Mutex::new(Vec::new()),
        }
    }
}

impl ReplyContext for Wire {
    fn connection_id(&self) -> &str {
        &self.id
    }
    fn reply(&self, event: DaemonEvent) {
        self.replies.lock().unwrap().push(event);
    }
}

#[derive(Default)]
struct Recorder(Mutex<Vec<(NativeAction, PathBuf)>>);

impl Launcher for Recorder {
    fn launch(&self, action: NativeAction, path: &Path) -> Result<(), String> {
        self.0.lock().unwrap().push((action, path.to_path_buf()));
        Ok(())
    }
}

/// A scratch tree: `project/` (granted), `project-evil/` and `outside/` (not), and a session cwd.
struct Tree {
    _dir: tempfile::TempDir,
    root: PathBuf,
}

impl Tree {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        // Canonical up front: on macOS the temp dir is a link (`/var` -> `/private/var`). Without
        // the `\\?\` Windows' `canonicalize` adds, which `cadre-fs` refuses as a verbatim path: a
        // client sends `C:\...`, and so do these tests.
        let root = PathBuf::from(cadre_fs::paths::strip_verbatim(
            &dir.path().canonicalize().unwrap().to_string_lossy(),
        ));
        for sub in ["project/src", "project-evil", "outside", "session", "state"] {
            std::fs::create_dir_all(root.join(sub)).unwrap();
        }
        for file in [
            "project/src/walk_loop.gif",
            "project/README.md",
            "project/build.sh",
            "project/setup.EXE",
            "project-evil/secret.txt",
            "outside/secret.txt",
            "session/notes.txt",
            "state/user.json",
        ] {
            std::fs::write(root.join(file), b"x").unwrap();
        }
        Self { _dir: dir, root }
    }

    fn path(&self, relative: &str) -> String {
        self.root.join(relative).to_string_lossy().into_owned()
    }

    /// The daemon's policy shape: projects and sessions granted, the owner allowed to read anywhere
    /// outside them, and the state directory protected.
    fn authorizer(&self, role: Option<Role>) -> FsAuthorizer {
        let project = self.path("project");
        let session = self.path("session");
        FsAuthorizer::new(
            Arc::new(move || {
                vec![
                    FsRootGrant::new("p1", FsRootKind::Project, project.clone()),
                    FsRootGrant::new("s1", FsRootKind::Session, session.clone()),
                ]
            }),
            Arc::new(move |_: &FsRequester| role),
        )
        .with_unscoped_owner_reads(true)
        .with_protected_roots(vec![FsProtectedRoot::new(self.path("state"))])
    }
}

fn cmd(path: &str, action: FsNativeAction) -> FsOpenNativeCmd {
    FsOpenNativeCmd {
        action,
        allow_executable: None,
        machine_id: "m1".into(),
        path: path.into(),
        request_id: "r1".into(),
        session_id: None,
        r#type: FsOpenNativeCmd::TYPE.into(),
    }
}

fn denied_reason(
    result: Result<(NativeAction, PathBuf), Box<cadre_protocol::generated::FsError>>,
) -> String {
    let error = result.expect_err("expected a refusal");
    error
        .denied
        .map(|reason| reason.to_string())
        .unwrap_or_else(|| format!("not a denial: {}", error.code))
}

#[tokio::test]
async fn reveals_a_file_inside_a_project_by_its_canonical_path() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    let launcher = Recorder::default();
    let spelled = format!("{}/../project/src/walk_loop.gif", tree.path("project"));
    answer(
        &cmd(&spelled, FsNativeAction::Reveal),
        &wire,
        true,
        Some(&authz),
        &launcher,
    )
    .await;

    let launched = launcher.0.lock().unwrap().clone();
    // What is launched is the canonical path, which on Windows is the verbatim spelling.
    assert_eq!(
        launched,
        vec![(
            NativeAction::Reveal,
            tree.root
                .join("project/src/walk_loop.gif")
                .canonicalize()
                .unwrap()
        )]
    );
    let replies = wire.replies.lock().unwrap();
    let DaemonEvent::FsOpenNativeResult(result) = &replies[0] else {
        panic!("expected fs.openNative.result, got {:?}", replies[0]);
    };
    assert_eq!(result.error, None);
    assert_eq!(result.request_id, "r1");
}

/// The containment the task is about: `cadred` lets the owner **read** outside every root, and
/// this must not inherit that. `authorize` alone answers "allowed" for this path.
#[tokio::test]
async fn refuses_a_file_the_owner_may_read_but_no_root_contains() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let outside = tree.path("outside/secret.txt");
    assert!(
        authz
            .authorize(
                &FsRequester::local("local-socket-1"),
                &outside,
                cadre_fs::FsAccess::Read
            )
            .await
            .is_allowed(),
        "precondition: the unscoped owner read allows this path"
    );
    let wire = Wire::local();
    let launcher = Recorder::default();
    answer(
        &cmd(&outside, FsNativeAction::Open),
        &wire,
        true,
        Some(&authz),
        &launcher,
    )
    .await;
    assert!(
        launcher.0.lock().unwrap().is_empty(),
        "nothing may be opened"
    );
    let replies = wire.replies.lock().unwrap();
    let DaemonEvent::FsOpenNativeResult(result) = &replies[0] else {
        panic!("expected fs.openNative.result");
    };
    let detail = result.error_detail.as_ref().expect("a refusal");
    assert_eq!(
        detail.denied.as_ref().map(ToString::to_string).as_deref(),
        Some("outside-roots")
    );
}

#[tokio::test]
async fn refuses_a_sibling_that_shares_the_project_prefix() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    let result = decide(
        &cmd(
            &tree.path("project-evil/secret.txt"),
            FsNativeAction::Reveal,
        ),
        &wire,
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "outside-roots");
}

#[tokio::test]
async fn refuses_a_dot_dot_escape() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    let escape = format!("{}/../outside/secret.txt", tree.path("project"));
    let result = decide(
        &cmd(&escape, FsNativeAction::Reveal),
        &wire,
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "outside-roots");
}

#[cfg(unix)]
#[tokio::test]
async fn refuses_a_link_inside_the_project_that_points_out_of_it() {
    let tree = Tree::new();
    std::os::unix::fs::symlink(
        tree.root.join("outside/secret.txt"),
        tree.root.join("project/link.txt"),
    )
    .unwrap();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    let result = decide(
        &cmd(&tree.path("project/link.txt"), FsNativeAction::Open),
        &wire,
        true,
        Some(&authz),
    )
    .await;
    assert!(
        result.is_err(),
        "a link out of the project must not be opened: {result:?}"
    );
}

#[tokio::test]
async fn refuses_the_protected_state_directory_even_inside_a_grant() {
    let tree = Tree::new();
    let state = tree.path("state");
    let authz = FsAuthorizer::new(
        Arc::new(move || vec![FsRootGrant::new("p1", FsRootKind::Project, state.clone())]),
        Arc::new(|_: &FsRequester| Some(Role::Owner)),
    )
    .with_protected_roots(vec![FsProtectedRoot::new(tree.path("state"))]);
    let wire = Wire::local();
    let result = decide(
        &cmd(&tree.path("state/user.json"), FsNativeAction::Reveal),
        &wire,
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "outside-roots");
}

#[tokio::test]
async fn a_session_directory_counts_only_for_the_session_that_named_the_path() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    let notes = tree.path("session/notes.txt");

    let without = decide(
        &cmd(&notes, FsNativeAction::Reveal),
        &wire,
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(without), "outside-roots");

    let mut other = cmd(&notes, FsNativeAction::Reveal);
    other.session_id = Some("s2".into());
    assert_eq!(
        denied_reason(decide(&other, &wire, true, Some(&authz)).await),
        "outside-roots"
    );

    let mut own = cmd(&notes, FsNativeAction::Reveal);
    own.session_id = Some("s1".into());
    assert!(decide(&own, &wire, true, Some(&authz)).await.is_ok());
}

#[tokio::test]
async fn refuses_a_relay_caller_and_a_socket_the_transport_did_not_measure_as_local() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let gif = tree.path("project/src/walk_loop.gif");
    let relay = decide(
        &cmd(&gif, FsNativeAction::Reveal),
        &Wire::relay(),
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(relay), "not-local");
    let remote = decide(
        &cmd(&gif, FsNativeAction::Reveal),
        &Wire::local(),
        false,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(remote), "not-local");
}

#[tokio::test]
async fn refuses_a_caller_that_is_not_the_owner() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Collaborator));
    let result = decide(
        &cmd(&tree.path("project/README.md"), FsNativeAction::Open),
        &Wire::local(),
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "no-role");
}

#[tokio::test]
async fn refuses_without_a_policy() {
    let result = decide(
        &cmd("/tmp/x", FsNativeAction::Open),
        &Wire::local(),
        true,
        None,
    )
    .await;
    assert_eq!(denied_reason(result), "no-policy");
}

#[tokio::test]
async fn refuses_network_paths_before_touching_the_filesystem() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    for path in [
        r"\\server\share\evil.exe",
        "//server/share/evil.exe",
        r"\\?\UNC\server\share\evil.exe",
        r"\\.\PhysicalDrive0",
    ] {
        let result = decide(
            &cmd(path, FsNativeAction::Reveal),
            &Wire::local(),
            true,
            Some(&authz),
        )
        .await;
        assert_eq!(denied_reason(result), "outside-roots", "{path}");
    }
    assert!(!is_network_path(r"\\?\C:\Users\me\project\a.txt"));
    assert!(!is_network_path("C:/Users/me/project/a.txt"));
    assert!(!is_network_path("/home/me/project/a.txt"));
}

#[tokio::test]
async fn opening_an_executable_needs_the_person_s_confirmation() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    for file in ["project/build.sh", "project/setup.EXE"] {
        let unconfirmed = decide(
            &cmd(&tree.path(file), FsNativeAction::Open),
            &wire,
            true,
            Some(&authz),
        )
        .await;
        assert_eq!(denied_reason(unconfirmed), "executable", "{file}");
        let mut confirmed = cmd(&tree.path(file), FsNativeAction::Open);
        confirmed.allow_executable = Some(true);
        assert!(
            decide(&confirmed, &wire, true, Some(&authz)).await.is_ok(),
            "{file}"
        );
        // Revealing one runs nothing, so it needs no confirmation.
        assert!(decide(
            &cmd(&tree.path(file), FsNativeAction::Reveal),
            &wire,
            true,
            Some(&authz)
        )
        .await
        .is_ok());
    }
    // A document opens without being asked.
    assert!(decide(
        &cmd(&tree.path("project/README.md"), FsNativeAction::Open),
        &wire,
        true,
        Some(&authz)
    )
    .await
    .is_ok());
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_with_an_executable_bit_and_no_telling_extension_needs_confirmation() {
    use std::os::unix::fs::PermissionsExt;
    let tree = Tree::new();
    let tool = tree.root.join("project/tool");
    std::fs::write(&tool, b"#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let authz = tree.authorizer(Some(Role::Owner));
    let result = decide(
        &cmd(&tool.to_string_lossy(), FsNativeAction::Open),
        &Wire::local(),
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "executable");
}

#[tokio::test]
async fn a_missing_file_is_a_miss_not_a_launch() {
    let tree = Tree::new();
    let authz = tree.authorizer(Some(Role::Owner));
    let launcher = Recorder::default();
    let wire = Wire::local();
    answer(
        &cmd(&tree.path("project/never.txt"), FsNativeAction::Reveal),
        &wire,
        true,
        Some(&authz),
        &launcher,
    )
    .await;
    assert!(launcher.0.lock().unwrap().is_empty());
    let replies = wire.replies.lock().unwrap();
    let DaemonEvent::FsOpenNativeResult(result) = &replies[0] else {
        panic!("expected fs.openNative.result");
    };
    assert_eq!(
        result.error_detail.as_ref().map(|e| e.code.as_str()),
        Some("ENOENT")
    );
}

/// Review finding 4: a link inside the project whose target is a share is refused **before** the
/// grant check or `canonicalize` follow it, because following it is already the SMB connection.
#[cfg(unix)]
#[tokio::test]
async fn refuses_a_link_to_a_network_path_without_following_it() {
    let tree = Tree::new();
    std::os::unix::fs::symlink(
        "//attacker/share/preview.png",
        tree.root.join("project/preview.png"),
    )
    .unwrap();
    assert!(super::links_to_a_network_path(
        &tree.root.join("project/preview.png")
    ));
    let authz = tree.authorizer(Some(Role::Owner));
    let result = decide(
        &cmd(&tree.path("project/preview.png"), FsNativeAction::Reveal),
        &Wire::local(),
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "outside-roots");
    // A chain of two links ending at a share is caught at the second hop, not followed.
    std::os::unix::fs::symlink(
        tree.root.join("project/preview.png"),
        tree.root.join("project/first.png"),
    )
    .unwrap();
    assert!(super::links_to_a_network_path(
        &tree.root.join("project/first.png")
    ));
    // ...and so is a directory link in the middle of a path, reached through a local one.
    std::os::unix::fs::symlink("//attacker/share", tree.root.join("project/mnt")).unwrap();
    std::os::unix::fs::symlink(tree.root.join("project/mnt"), tree.root.join("project/via"))
        .unwrap();
    assert!(super::links_to_a_network_path(
        &tree.root.join("project/via/x.png")
    ));
    // An ordinary local link is not mistaken for one.
    std::os::unix::fs::symlink(
        tree.root.join("project/README.md"),
        tree.root.join("project/readme-link"),
    )
    .unwrap();
    assert!(!super::links_to_a_network_path(
        &tree.root.join("project/readme-link")
    ));
}

/// Review finding 2: a Finder alias is a plain file `open` follows anywhere, an app included. The
/// header is the one `URL.writeBookmarkData` wrote on macOS for an alias to Calculator.app:
/// `book\0\0\0\0mark\0\0\0\0`.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_finder_alias_needs_confirmation_whatever_its_name() {
    let tree = Tree::new();
    let mut bytes = b"book\0\0\0\0mark\0\0\0\0".to_vec();
    bytes.extend_from_slice(&[0u8; 32]);
    std::fs::write(tree.root.join("project/preview"), &bytes).unwrap();
    let authz = tree.authorizer(Some(Role::Owner));
    let result = decide(
        &cmd(&tree.path("project/preview"), FsNativeAction::Open),
        &Wire::local(),
        true,
        Some(&authz),
    )
    .await;
    assert_eq!(denied_reason(result), "executable");
}

/// Review findings 3 and 6: the added run-on-open types ask; a dotted folder does not.
#[tokio::test]
async fn new_run_types_ask_and_dotted_folders_do_not() {
    let tree = Tree::new();
    for file in ["demo.wsb", "update.msu", "cache.pyc"] {
        std::fs::write(tree.root.join("project").join(file), b"x").unwrap();
    }
    for dir in ["assets.v2", "report.rtfd"] {
        std::fs::create_dir_all(tree.root.join("project").join(dir)).unwrap();
    }
    let authz = tree.authorizer(Some(Role::Owner));
    let wire = Wire::local();
    for file in ["demo.wsb", "update.msu", "cache.pyc"] {
        let result = decide(
            &cmd(&tree.path(&format!("project/{file}")), FsNativeAction::Open),
            &wire,
            true,
            Some(&authz),
        )
        .await;
        assert_eq!(denied_reason(result), "executable", "{file}");
    }
    for dir in ["assets.v2", "report.rtfd"] {
        let result = decide(
            &cmd(&tree.path(&format!("project/{dir}")), FsNativeAction::Open),
            &wire,
            true,
            Some(&authz),
        )
        .await;
        assert!(result.is_ok(), "{dir}: {result:?}");
    }
}
