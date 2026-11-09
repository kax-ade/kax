//! The authorization seam checks the object pinned before the final decision.
use super::*;
use cadre_fs::{FsProtectedRoot, FsRootGrant, FsRootKind};
use cadre_protocol::generated::PluginContextRef;
use std::{fs::File, sync::Mutex};

struct Sessions(Arc<Mutex<String>>);
impl SessionWorkspaces for Sessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        Some(self.0.lock().unwrap().clone())
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    root: std::path::PathBuf,
    protected: std::path::PathBuf,
    grants: Arc<Mutex<Vec<FsRootGrant>>>,
    role: Arc<Mutex<Option<Role>>>,
    cwd: Arc<Mutex<String>>,
    auth: StudioAuthorizer,
    caller: FsRequester,
    context: PluginContextRef,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir_in(std::env::temp_dir().canonicalize().unwrap()).unwrap();
        let root = temp.path().join("project");
        let protected = temp.path().join("private");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&protected).unwrap();
        let grants = Arc::new(Mutex::new(vec![FsRootGrant::new(
            "project",
            FsRootKind::Project,
            root.to_string_lossy(),
        )]));
        let role = Arc::new(Mutex::new(Some(Role::Owner)));
        let cwd = Arc::new(Mutex::new(root.to_string_lossy().into_owned()));
        let fs = FsAuthorizer::new(
            {
                let grants = grants.clone();
                Arc::new(move || grants.lock().unwrap().clone())
            },
            {
                let role = role.clone();
                Arc::new(move |_| *role.lock().unwrap())
            },
        )
        .with_protected_roots(vec![FsProtectedRoot::new(protected.to_string_lossy())]);
        Self {
            root,
            protected,
            grants,
            role,
            auth: StudioAuthorizer::new(Arc::new(Sessions(cwd.clone())), Arc::new(fs)),
            cwd,
            _temp: temp,
            caller: FsRequester::local("owner"),
            context: PluginContextRef {
                machine_id: "machine".into(),
                session_id: Some("session".into()),
                workspace_path: None,
            },
        }
    }

    async fn allowed(&self, pinned: &File) -> bool {
        self.auth
            .resolve_pinned_context(&self.context, &self.caller, pinned)
            .await
            .is_ok()
    }
}

#[tokio::test]
async fn pinned_workspace_requires_current_owner_grant_and_matching_context() {
    let fixture = Fixture::new();
    let pinned = File::open(&fixture.root).unwrap();
    assert!(fixture.allowed(&pinned).await);
    for role in [None, Some(Role::Observer), Some(Role::Collaborator)] {
        *fixture.role.lock().unwrap() = role;
        assert!(!fixture.allowed(&pinned).await, "{role:?}");
    }
    *fixture.role.lock().unwrap() = Some(Role::Owner);
    fixture.grants.lock().unwrap().clear();
    assert!(!fixture.allowed(&pinned).await);
    fixture.grants.lock().unwrap().push(FsRootGrant::new(
        "parent",
        FsRootKind::Project,
        fixture._temp.path().to_string_lossy(),
    ));
    assert!(fixture.allowed(&pinned).await);
    let elsewhere = fixture._temp.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    *fixture.cwd.lock().unwrap() = elsewhere.to_string_lossy().into_owned();
    assert!(!fixture.allowed(&pinned).await);
}

#[tokio::test]
async fn pinned_workspace_refuses_symlink_and_ordinary_directory_substitution() {
    for symbolic in [false, true] {
        let fixture = Fixture::new();
        // Both objects are granted. Identity must still match the session root.
        fixture.grants.lock().unwrap().push(FsRootGrant::new(
            "parent",
            FsRootKind::Project,
            fixture._temp.path().to_string_lossy(),
        ));
        let pinned = File::open(&fixture.root).unwrap();
        let moved = fixture._temp.path().join("original");
        std::fs::rename(&fixture.root, &moved).unwrap();
        if symbolic {
            let other = fixture._temp.path().join("other");
            std::fs::create_dir(&other).unwrap();
            std::os::unix::fs::symlink(other, &fixture.root).unwrap();
        } else {
            std::fs::create_dir(&fixture.root).unwrap();
        }
        assert!(!fixture.allowed(&pinned).await, "symbolic={symbolic}");
        *fixture.cwd.lock().unwrap() = moved.to_string_lossy().into_owned();
        assert!(fixture.allowed(&pinned).await);
    }
}

#[tokio::test]
async fn pinned_workspace_cannot_use_a_grant_to_override_the_protected_floor() {
    let fixture = Fixture::new();
    let pinned = File::open(&fixture.root).unwrap();
    fixture.grants.lock().unwrap().push(FsRootGrant::new(
        "parent",
        FsRootKind::Project,
        fixture._temp.path().to_string_lossy(),
    ));
    let moved = fixture.protected.join("moved");
    std::fs::rename(&fixture.root, &moved).unwrap();
    *fixture.cwd.lock().unwrap() = moved.to_string_lossy().into_owned();
    assert!(!fixture.allowed(&pinned).await);
    let error = fixture
        .auth
        .resolve_pinned_context(&fixture.context, &fixture.caller, &pinned)
        .await
        .unwrap_err();
    assert!(!error.message.contains(&moved.to_string_lossy().to_string()));
    let file = fixture._temp.path().join("file");
    std::fs::write(&file, "not a workspace").unwrap();
    assert!(!fixture.allowed(&File::open(file).unwrap()).await);
}

#[tokio::test]
async fn pinned_workspace_rechecks_the_session_anchor_after_async_authorization() {
    struct ChangingSession {
        reads: std::sync::atomic::AtomicUsize,
        root: String,
        other: String,
    }
    impl SessionWorkspaces for ChangingSession {
        fn cwd_of(&self, _: &str) -> Option<String> {
            Some(
                if self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 2 {
                    self.root.clone()
                } else {
                    self.other.clone()
                },
            )
        }
    }
    let fixture = Fixture::new();
    let pinned = File::open(&fixture.root).unwrap();
    let root = fixture.root.to_string_lossy().into_owned();
    let grants = Arc::new(move || {
        vec![FsRootGrant::new(
            "project",
            FsRootKind::Project,
            root.clone(),
        )]
    });
    let auth = StudioAuthorizer::new(
        Arc::new(ChangingSession {
            reads: std::sync::atomic::AtomicUsize::new(0),
            root: fixture.root.to_string_lossy().into_owned(),
            other: fixture.protected.to_string_lossy().into_owned(),
        }),
        Arc::new(FsAuthorizer::new(grants, Arc::new(|_| Some(Role::Owner)))),
    );
    assert!(auth
        .resolve_pinned_context(&fixture.context, &fixture.caller, &pinned)
        .await
        .is_err());
}
