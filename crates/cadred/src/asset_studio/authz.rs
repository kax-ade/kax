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
        let Some(role) = self.fs.role_of(requester) else {
            return Err(StudioError::denied("no-role", "You have no role on this machine."));
        };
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
        match self.fs.authorize(requester, &cwd, access).await {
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
                        "That session directory is not a workspace granted to you.",
                    ),
                    _ => ("no-policy", "This daemon has no plugin policy for that session."),
                };
                Err(StudioError::denied(denial, message))
            }
        }
    }
}
