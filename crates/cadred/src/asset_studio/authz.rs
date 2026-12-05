use std::sync::Arc;

use cadre_fs::{can_write, FsAccess, FsAuthorizer, FsDecision, FsRequester};
use cadre_protocol::generated::Role;

use super::{StudioError, StudioResult};

#[cfg(all(test, target_os = "macos"))]
mod pinned_tests;

pub trait SessionWorkspaces: Send + Sync {
    fn cwd_of(&self, session_id: &str) -> Option<String>;
}

#[derive(Clone)]
pub struct ManagerSessions(pub cadre_daemon::SessionManager);

impl SessionWorkspaces for ManagerSessions {
    fn cwd_of(&self, session_id: &str) -> Option<String> {
        self.0
            .list_session_summaries()
            .into_iter()
            .find(|session| session.session_id == session_id)
            .map(|session| session.cwd)
    }
}

#[derive(Clone, Debug)]
pub struct Workspace {
    pub root: String,
    pub role: Role,
}

impl Workspace {
    #[must_use]
    pub fn can_write(&self) -> bool {
        can_write(Some(self.role))
    }
}

pub struct StudioAuthorizer {
    sessions: Arc<dyn SessionWorkspaces>,
    fs: Arc<FsAuthorizer>,
}

impl StudioAuthorizer {
    /// A synchronous final session identity fence after asynchronous authorization.
    /// The role and canonical native cwd must still match the authorized workspace.
    pub(crate) fn check_session_root(
        &self,
        session_id: &str,
        requester: &FsRequester,
        expected_root: &str,
    ) -> StudioResult<()> {
        let expected = cadre_fs::paths::strip_verbatim(expected_root);
        let expected_path = std::path::Path::new(&expected);
        if self.fs.role_of(requester) != Some(Role::Owner)
            || self
                .sessions
                .cwd_of(session_id)
                .and_then(|cwd| std::fs::canonicalize(cwd).ok())
                .and_then(|path| path.to_str().map(cadre_fs::paths::strip_verbatim))
                .map(std::path::PathBuf::from)
                .as_deref()
                != Some(expected_path)
        {
            return Err(StudioError::recoverable(
                "WORKSPACE_CHANGED",
                "The native chat or its workspace changed. No generation was admitted.",
            ));
        }
        Ok(())
    }

    pub fn role_of(&self, requester: &FsRequester) -> Option<Role> {
        self.fs.role_of(requester)
    }

    #[must_use]
    pub fn new(sessions: Arc<dyn SessionWorkspaces>, fs: Arc<FsAuthorizer>) -> Self {
        Self { sessions, fs }
    }

    pub async fn resolve(
        &self,
        session_id: &str,
        requester: &FsRequester,
        access: FsAccess,
    ) -> StudioResult<Workspace> {
        if self.fs.role_of(requester).is_none() {
            return Err(StudioError::denied(
                "no-role",
                "You have no role on this machine.",
            ));
        }
        let Some(cwd) = self.sessions.cwd_of(session_id) else {
            return Err(StudioError {
                denial: Some("session-unknown".into()),
                ..StudioError::recoverable(
                    "WORKSPACE_REQUIRED",
                    "This daemon does not know that session.",
                )
            });
        };
        if cwd.trim().is_empty() {
            return Err(StudioError {
                denial: Some("session-unsupported".into()),
                ..StudioError::recoverable(
                    "WORKSPACE_REQUIRED",
                    "That session has no workspace on this machine.",
                )
            });
        }
        self.resolve_path(&cwd, requester, access).await
    }

    pub async fn resolve_context(
        &self,
        context: &cadre_protocol::generated::PluginContextRef,
        requester: &FsRequester,
        access: FsAccess,
    ) -> StudioResult<Workspace> {
        use cadre_protocol::generated::PluginScopeLevel;
        // Check identity before looking up a directory, including session-backed requests.
        if self.fs.role_of(requester).is_none() {
            return Err(StudioError::denied(
                "no-role",
                "You have no role on this machine.",
            ));
        }
        match cadre_protocol::plugin_anchors::plugin_level_of(context) {
            // The session's own directory is authoritative; a `workspace_path` sent beside it is
            // not compared, so a path-normalisation difference cannot become a refusal.
            PluginScopeLevel::Session => {
                self.resolve(
                    context.session_id.as_deref().unwrap_or_default(),
                    requester,
                    access,
                )
                .await
            }
            PluginScopeLevel::Project => {
                self.resolve_path(
                    context.workspace_path.as_deref().unwrap_or_default(),
                    requester,
                    access,
                )
                .await
            }
            // Refused upstream by `plugins::scope_refusal` for every bundled service; this is the
            // defensive answer for a router reached some other way.
            PluginScopeLevel::Machine | PluginScopeLevel::App => Err(StudioError::recoverable(
                "WORKSPACE_REQUIRED",
                "This call needs a project directory or a chat.",
            )),
        }
    }

    /// Authorize the exact pinned directory a native surface will capture.
    /// Checking its kernel path as well as the context prevents a pathname
    /// replacement between ordinary authorization and opening the directory.
    #[cfg(target_os = "macos")]
    pub async fn resolve_pinned_context(
        &self,
        context: &cadre_protocol::generated::PluginContextRef,
        requester: &FsRequester,
        directory: &std::fs::File,
    ) -> StudioResult<Workspace> {
        let refused = || {
            StudioError::denied(
                "workspace-changed",
                "The pinned workspace or its owner permission changed.",
            )
        };
        if self.fs.role_of(requester) != Some(Role::Owner) {
            return Err(refused());
        }
        let session_anchor = context
            .session_id
            .as_deref()
            .map(|id| (id, self.sessions.cwd_of(id)));
        let pinned = directory.metadata().map_err(|_| refused())?;
        if !pinned.is_dir() {
            return Err(refused());
        }
        let path = rustix::fs::getpath(directory).map_err(|_| refused())?;
        let path = path.to_str().map_err(|_| refused())?;
        // The descriptor's current kernel path must independently satisfy the
        // protected-path floor and current workspace grants.
        if !matches!(
            self.fs.authorize(requester, path, FsAccess::Write).await,
            FsDecision::Allowed { .. }
        ) {
            return Err(refused());
        }
        let workspace = self
            .resolve_context(context, requester, FsAccess::Write)
            .await?;
        if workspace.role != Role::Owner || self.fs.role_of(requester) != Some(Role::Owner) {
            return Err(refused());
        }
        let current = tokio::fs::metadata(&workspace.root)
            .await
            .map_err(|_| refused())?;
        use std::os::unix::fs::MetadataExt;
        let after = rustix::fs::getpath(directory).map_err(|_| refused())?;
        if self.fs.role_of(requester) != Some(Role::Owner)
            || session_anchor.is_some_and(|(id, before)| self.sessions.cwd_of(id) != before)
            || after.to_str().map_err(|_| refused())? != path
            || current.dev() != pinned.dev()
            || current.ino() != pinned.ino()
        {
            return Err(refused());
        }
        Ok(workspace)
    }

    /// Recheck each pinned entry before a preview reads it, under the original workspace.
    #[cfg(target_os = "macos")]
    pub(crate) async fn authorize_capture_entry(
        &self,
        requester: &FsRequester,
        root: &std::fs::File,
        entry: std::os::fd::BorrowedFd<'_>,
    ) -> std::io::Result<()> {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt, path::Path};
        let refused = || {
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "preview entry is outside its current workspace grant",
            )
        };
        let root_path = rustix::fs::getpath(root)?;
        let path = rustix::fs::getpath(entry)?;
        if !Path::new(OsStr::from_bytes(path.as_bytes()))
            .starts_with(OsStr::from_bytes(root_path.as_bytes()))
            || self.fs.role_of(requester) != Some(Role::Owner)
        {
            return Err(refused());
        }
        let text = path.to_str().map_err(|_| refused())?;
        if !matches!(
            self.fs.authorize(requester, text, FsAccess::Read).await,
            FsDecision::Allowed { .. }
        ) || self.fs.role_of(requester) != Some(Role::Owner)
            || rustix::fs::getpath(entry)? != path
            || rustix::fs::getpath(root)? != root_path
        {
            return Err(refused());
        }
        Ok(())
    }

    /// Authorize the exact pinned directory a native surface will capture on Windows.
    /// Checking `GetFinalPathNameByHandleW` and physical volume/file-id prevents pathname
    /// replacement between ordinary authorization and opening the directory.
    #[cfg(windows)]
    pub async fn resolve_pinned_context(
        &self,
        context: &cadre_protocol::generated::PluginContextRef,
        requester: &FsRequester,
        directory: &std::fs::File,
    ) -> StudioResult<Workspace> {
        let refused = || {
            StudioError::denied(
                "workspace-changed",
                "The pinned workspace or its owner permission changed.",
            )
        };
        if self.fs.role_of(requester) != Some(Role::Owner) {
            return Err(refused());
        }
        let session_anchor = context
            .session_id
            .as_deref()
            .map(|id| (id, self.sessions.cwd_of(id)));
        let pinned =
            cadre_daemon_support::win_fs::handle_identity(directory).map_err(|_| refused())?;
        if !pinned.is_dir || pinned.is_reparse_point {
            return Err(refused());
        }
        let raw_path =
            cadre_daemon_support::win_fs::final_path(directory).map_err(|_| refused())?;
        let path = cadre_fs::paths::strip_verbatim(&raw_path.to_string_lossy());
        if !matches!(
            self.fs.authorize(requester, &path, FsAccess::Write).await,
            FsDecision::Allowed { .. }
        ) {
            return Err(refused());
        }
        let workspace = self
            .resolve_context(context, requester, FsAccess::Write)
            .await?;
        if workspace.role != Role::Owner || self.fs.role_of(requester) != Some(Role::Owner) {
            return Err(refused());
        }
        let current =
            cadre_daemon_support::win_fs::physical_identity(std::path::Path::new(&workspace.root))
                .map_err(|_| refused())?;
        let after = cadre_daemon_support::win_fs::final_path(directory).map_err(|_| refused())?;
        if self.fs.role_of(requester) != Some(Role::Owner)
            || session_anchor.is_some_and(|(id, before)| self.sessions.cwd_of(id) != before)
            || after != raw_path
            || current.volume != pinned.volume
            || current.file_id != pinned.file_id
        {
            return Err(refused());
        }
        Ok(workspace)
    }

    /// Recheck each pinned entry before a preview reads it, under the original workspace.
    #[cfg(windows)]
    pub(crate) async fn authorize_capture_entry(
        &self,
        requester: &FsRequester,
        root: &std::fs::File,
        entry: &std::fs::File,
    ) -> std::io::Result<()> {
        let refused = || {
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "preview entry is outside its current workspace grant",
            )
        };
        let root_path = cadre_daemon_support::win_fs::final_path(root)?;
        let path = cadre_daemon_support::win_fs::final_path(entry)?;
        if !path.starts_with(&root_path) || self.fs.role_of(requester) != Some(Role::Owner) {
            return Err(refused());
        }
        let text = cadre_fs::paths::strip_verbatim(&path.to_string_lossy());
        if !matches!(
            self.fs.authorize(requester, &text, FsAccess::Read).await,
            FsDecision::Allowed { .. }
        ) || self.fs.role_of(requester) != Some(Role::Owner)
            || cadre_daemon_support::win_fs::final_path(entry)? != path
            || cadre_daemon_support::win_fs::final_path(root)? != root_path
        {
            return Err(refused());
        }
        Ok(())
    }

    /// Reauthorize an exact retained directory through a current grant's own spelling.
    /// This preserves lexical grant checks when a legitimate root was registered via an alias.
    pub async fn resolve_retained_root(
        &self,
        canonical: &std::path::Path,
        requester: &FsRequester,
        access: FsAccess,
    ) -> StudioResult<Workspace> {
        for grant in self.fs.roots_for(requester) {
            let Ok(granted) = std::fs::canonicalize(&grant.path) else {
                continue;
            };
            if let Ok(relative) = canonical.strip_prefix(&granted) {
                let spelled = std::path::Path::new(&grant.path).join(relative);
                let workspace = self
                    .resolve_path(&spelled.to_string_lossy(), requester, access)
                    .await?;
                if std::fs::canonicalize(&workspace.root).is_ok_and(|root| root == canonical) {
                    return Ok(workspace);
                }
            }
        }
        Err(StudioError::denied(
            "no-workspace",
            "The original project is no longer granted to you.",
        ))
    }

    async fn resolve_path(
        &self,
        cwd: &str,
        requester: &FsRequester,
        access: FsAccess,
    ) -> StudioResult<Workspace> {
        let Some(role) = self.fs.role_of(requester) else {
            return Err(StudioError::denied(
                "no-role",
                "You have no role on this machine.",
            ));
        };
        match self.fs.authorize(requester, cwd, access).await {
            FsDecision::Allowed { path, .. } => Ok(Workspace { root: path, role }),
            FsDecision::Denied { reason, .. } => {
                use cadre_fs::FsDenialReason;
                let (denial, message) = match reason {
                    FsDenialReason::NoRole => ("no-role", "You have no role on this machine."),
                    FsDenialReason::ReadOnlyRole => {
                        ("read-only-role", "Your role on this machine is read-only.")
                    }
                    FsDenialReason::OutsideRoots | FsDenialReason::SymlinkEscape => (
                        "no-workspace",
                        "That directory is not a workspace granted to you.",
                    ),
                    _ => (
                        "no-policy",
                        "This daemon has no plugin policy for that directory.",
                    ),
                };
                Err(StudioError::denied(denial, message))
            }
        }
    }
}

#[cfg(test)]
mod project_tests {
    use super::*;
    use cadre_fs::{FsRootSources, RootSource};
    use cadre_protocol::generated::PluginContextRef;

    struct NoSessions;
    impl SessionWorkspaces for NoSessions {
        fn cwd_of(&self, _: &str) -> Option<String> {
            None
        }
    }

    #[tokio::test]
    async fn retained_root_reauthorizes_containing_grants_with_alias_spellings() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("repo");
        std::fs::create_dir(&project).unwrap();
        let grant = dir.path().to_string_lossy().into_owned();
        let roots = FsRootSources::new()
            .projects(move || vec![RootSource::new("parent", grant.clone())])
            .build();
        let auth = StudioAuthorizer::new(
            Arc::new(NoSessions),
            Arc::new(FsAuthorizer::new(roots, Arc::new(|_| Some(Role::Owner)))),
        );
        let canonical = project.canonicalize().unwrap();
        let caller = FsRequester::local("owner");
        assert!(auth
            .resolve_retained_root(&canonical, &caller, FsAccess::Write)
            .await
            .is_ok());
        assert!(auth
            .resolve_retained_root(
                &dir.path().parent().unwrap().canonicalize().unwrap(),
                &caller,
                FsAccess::Write
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn projects_without_sessions_use_the_existing_grants_and_write_roles() {
        let root =
            std::env::temp_dir().join(format!("cadre-project-plugin-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.to_string_lossy().to_string();
        let context = PluginContextRef {
            machine_id: "m1".into(),
            session_id: None,
            workspace_path: Some(path.clone()),
        };
        for role in [Some(Role::Owner), Some(Role::Observer), None] {
            let grant = path.clone();
            let roots = FsRootSources::new()
                .projects(move || vec![RootSource::new("p1", grant.clone())])
                .build();
            let auth = StudioAuthorizer::new(
                Arc::new(NoSessions),
                Arc::new(FsAuthorizer::new(roots, Arc::new(move |_| role))),
            );
            let caller = FsRequester::local("connection");
            assert_eq!(
                auth.resolve_context(&context, &caller, FsAccess::Read)
                    .await
                    .is_ok(),
                role.is_some()
            );
            assert_eq!(
                auth.resolve_context(&context, &caller, FsAccess::Write)
                    .await
                    .is_ok(),
                role == Some(Role::Owner)
            );
            let mut forged = context.clone();
            forged.workspace_path = Some(
                root.join("../outside-plugin-root")
                    .to_string_lossy()
                    .into_owned(),
            );
            assert!(auth
                .resolve_context(&forged, &caller, FsAccess::Read)
                .await
                .is_err());
            // A session beside the directory makes this a *session* call: the session decides the
            // directory, and this daemon knows no such session -- so the granted path is never read.
            forged = context.clone();
            forged.session_id = Some("also-a-session".into());
            let refused = auth.resolve_context(&forged, &caller, FsAccess::Read).await;
            assert_eq!(
                refused.as_ref().err().and_then(|e| e.denial.as_deref()),
                if role.is_some() {
                    Some("session-unknown")
                } else {
                    Some("no-role")
                }
            );
            #[cfg(unix)]
            {
                let link = root.join("escape");
                let _ = std::os::unix::fs::symlink(std::env::temp_dir(), &link);
                forged.session_id = None;
                forged.workspace_path = Some(link.to_string_lossy().into_owned());
                assert!(auth
                    .resolve_context(&forged, &caller, FsAccess::Read)
                    .await
                    .is_err());
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
