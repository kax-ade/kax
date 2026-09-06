use std::sync::Arc;

use cadre_fs::{can_write, FsAccess, FsAuthorizer, FsDecision, FsRequester};
use cadre_protocol::generated::Role;

use super::{StudioError, StudioResult};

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
            return Err(StudioError::denied("no-role", "You have no role on this machine."));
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
        &self, context: &cadre_protocol::generated::PluginContextRef,
        requester: &FsRequester, access: FsAccess,
    ) -> StudioResult<Workspace> {
        // Check identity before looking up a directory, including session-backed requests.
        if self.fs.role_of(requester).is_none() {
            return Err(StudioError::denied("no-role", "You have no role on this machine."));
        }
        match (&context.session_id, &context.workspace_path) {
            (Some(session), None) => self.resolve(session, requester, access).await,
            (None, Some(path)) if !path.trim().is_empty() => self.resolve_path(path, requester, access).await,
            _ => Err(StudioError::recoverable("WORKSPACE_REQUIRED", "Name exactly one session or project directory.")),
        }
    }

    async fn resolve_path(&self, cwd: &str, requester: &FsRequester, access: FsAccess) -> StudioResult<Workspace> {
        let Some(role) = self.fs.role_of(requester) else {
            return Err(StudioError::denied("no-role", "You have no role on this machine."));
        };
        match self.fs.authorize(requester, cwd, access).await {
            FsDecision::Allowed { path, .. } => Ok(Workspace { root: path, role }),
            FsDecision::Denied { reason, .. } => {
                use cadre_fs::FsDenialReason;
                let (denial, message) = match reason {
                    FsDenialReason::NoRole => ("no-role", "You have no role on this machine."),
                    FsDenialReason::ReadOnlyRole => (
                        "read-only-role",
                        "Your role on this machine is read-only.",
                    ),
                    FsDenialReason::OutsideRoots | FsDenialReason::SymlinkEscape => (
                        "no-workspace",
                        "That directory is not a workspace granted to you.",
                    ),
                    _ => ("no-policy", "This daemon has no plugin policy for that directory."),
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
        fn cwd_of(&self, _: &str) -> Option<String> { None }
    }

    #[tokio::test]
    async fn projects_without_sessions_use_the_existing_grants_and_write_roles() {
        let root = std::env::temp_dir().join(format!("cadre-project-plugin-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.to_string_lossy().to_string();
        let context = PluginContextRef { machine_id: "m1".into(), session_id: None, workspace_path: Some(path.clone()) };
        for role in [Some(Role::Owner), Some(Role::Observer), None] {
            let grant = path.clone();
            let roots = FsRootSources::new().projects(move || vec![RootSource::new("p1", grant.clone())]).build();
            let auth = StudioAuthorizer::new(Arc::new(NoSessions), Arc::new(FsAuthorizer::new(roots, Arc::new(move |_| role))));
            let caller = FsRequester::local("connection");
            assert_eq!(auth.resolve_context(&context, &caller, FsAccess::Read).await.is_ok(), role.is_some());
            assert_eq!(auth.resolve_context(&context, &caller, FsAccess::Write).await.is_ok(), role == Some(Role::Owner));
            let mut forged = context.clone();
            forged.workspace_path = Some(root.join("../outside-plugin-root").to_string_lossy().into_owned());
            assert!(auth.resolve_context(&forged, &caller, FsAccess::Read).await.is_err());
            forged = context.clone();
            forged.session_id = Some("also-a-session".into());
            assert!(auth.resolve_context(&forged, &caller, FsAccess::Read).await.is_err());
            #[cfg(unix)] {
                let link = root.join("escape");
                let _ = std::os::unix::fs::symlink(std::env::temp_dir(), &link);
                forged.session_id = None;
                forged.workspace_path = Some(link.to_string_lossy().into_owned());
                assert!(auth.resolve_context(&forged, &caller, FsAccess::Read).await.is_err());
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
