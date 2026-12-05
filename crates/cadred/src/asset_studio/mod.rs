//! Generic plugin service authorization, supervision, and reply helpers shared by `cadred`'s
//! plugin runtime. Domain-specific 2D Asset Studio logic lives in the native `cadre.asset-studio`
//! plugin package.

use serde::Serialize;

mod activity;
pub mod authz;
pub(crate) mod native_files;
pub mod router;
pub mod supervisor;

pub use authz::{ManagerSessions, SessionWorkspaces, StudioAuthorizer, Workspace};
pub use supervisor::{filtered_service_env, Launcher, NodeLauncher, Supervisor};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioError {
    pub code: String,
    pub message: String,
    pub recoverable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub denial: Option<String>,
}

pub type StudioResult<T> = Result<T, StudioError>;

impl StudioError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recoverable: false,
            denial: None,
        }
    }

    pub fn recoverable(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            recoverable: true,
            ..Self::new(code, message)
        }
    }

    pub fn denied(reason: &str, message: &str) -> Self {
        Self {
            denial: Some(reason.to_owned()),
            ..Self::new("FORBIDDEN", message)
        }
    }
}

impl From<cadre_plugin_ipc::ServiceError> for StudioError {
    fn from(error: cadre_plugin_ipc::ServiceError) -> Self {
        Self {
            code: error.code,
            message: error.message,
            recoverable: error.recoverable,
            denial: error.denial,
        }
    }
}
