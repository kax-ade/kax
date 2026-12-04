//! The one way a provider worker is registered today: three environment variables.
//!
//! Least invasive by design. Nothing is registered unless [`WORKER_ENV`] names an executable, so a
//! daemon without it registers exactly the built-in drivers it always has. Provider *packages*
//! (install, platform selection, generations) are later stages; this is the switch a developer
//! uses to run a worker against a real daemon now.

use std::path::PathBuf;

use cadre_protocol::generated::Vendor;

use crate::adapter::WorkerAdapter;
use crate::process::{Limits, WorkerSpec};

/// The worker executable. Absent or empty: no worker is registered.
pub const WORKER_ENV: &str = "CADRE_PROVIDER_WORKER";
/// The wire vendor the worker's sessions are recorded under — `claude`, `codex` or `gemini`.
/// Required: the wire `Vendor` enum is closed, so a worker has to borrow one (see the README).
pub const WORKER_VENDOR_ENV: &str = "CADRE_PROVIDER_WORKER_VENDOR";
/// The adapter id a spawn selects the worker with (`adapterId`). Default [`DEFAULT_WORKER_ID`].
pub const WORKER_ID_ENV: &str = "CADRE_PROVIDER_WORKER_ID";
pub const DEFAULT_WORKER_ID: &str = "provider-worker";

/// What the three variables ask for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerConfig {
    pub executable: PathBuf,
    pub vendor: Vendor,
    pub id: String,
}

/// Read the variables. `Ok(None)` when no worker is configured.
///
/// # Errors
///
/// A worker is named but the vendor is missing or unknown, or the id is reserved.
pub fn classify(
    executable: Option<&std::ffi::OsStr>,
    vendor: Option<&str>,
    id: Option<&str>,
) -> Result<Option<WorkerConfig>, String> {
    let Some(executable) = executable.filter(|e| !e.is_empty()) else {
        return Ok(None);
    };
    let vendor = match vendor.map(str::trim) {
        Some("claude") => Vendor::Claude,
        Some("codex") => Vendor::Codex,
        Some("gemini") => Vendor::Gemini,
        Some(other) if !other.is_empty() => {
            return Err(format!(
                "{WORKER_VENDOR_ENV}={other:?} is not a vendor this protocol has; use claude, \
                 codex or gemini (a new provider cannot add one — see cadre-provider-host's README)"
            ))
        }
        _ => {
            return Err(format!(
                "{WORKER_ENV} is set but {WORKER_VENDOR_ENV} is not; name the vendor the worker's \
                 sessions are recorded under"
            ))
        }
    };
    let id = id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(DEFAULT_WORKER_ID)
        .to_owned();
    if crate::adapter::is_reserved_id(&id) {
        return Err(format!(
            "{WORKER_ID_ENV}={id:?} is a built-in adapter's id; a worker cannot replace one"
        ));
    }
    Ok(Some(WorkerConfig {
        executable: PathBuf::from(executable),
        vendor,
        id,
    }))
}

/// The worker this process's environment configures, if any.
///
/// # Errors
///
/// As [`classify`].
pub fn from_env() -> Result<Option<WorkerAdapter>, String> {
    let executable = std::env::var_os(WORKER_ENV);
    let vendor = std::env::var(WORKER_VENDOR_ENV).ok();
    let id = std::env::var(WORKER_ID_ENV).ok();
    let Some(config) = classify(executable.as_deref(), vendor.as_deref(), id.as_deref())? else {
        return Ok(None);
    };
    build(config).map(Some)
}

/// An adapter for `config`. The id is leaked once: `AgentAdapter::id` is `&'static str`, and a
/// registration lives as long as the daemon.
///
/// # Errors
///
/// As [`WorkerAdapter::new`].
pub fn build(config: WorkerConfig) -> Result<WorkerAdapter, String> {
    let id: &'static str = Box::leak(config.id.into_boxed_str());
    WorkerAdapter::new(
        id,
        config.vendor,
        WorkerSpec {
            executable: config.executable,
            args: Vec::new(),
            limits: Limits::default(),
            env_policy: crate::process::WorkerEnvPolicy::Isolated,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn nothing_is_configured_without_the_executable_variable() {
        assert_eq!(classify(None, Some("claude"), None), Ok(None));
        assert_eq!(
            classify(Some(OsStr::new("")), Some("claude"), None),
            Ok(None)
        );
    }

    #[test]
    fn a_worker_needs_a_known_vendor_and_a_free_id() {
        let ok = classify(Some(OsStr::new("/w")), Some("codex"), None)
            .expect("ok")
            .expect("configured");
        assert_eq!(ok.vendor, Vendor::Codex);
        assert_eq!(ok.id, DEFAULT_WORKER_ID);
        assert!(classify(Some(OsStr::new("/w")), None, None).is_err());
        assert!(classify(Some(OsStr::new("/w")), Some("acme"), None).is_err());
        assert!(classify(Some(OsStr::new("/w")), Some("claude"), Some("claude")).is_err());
        for builtin in [
            "codex-app-server",
            "gemini-acp",
            "claude-pty",
            "claude-tail",
            "codex-tail",
        ] {
            assert!(
                classify(Some(OsStr::new("/w")), Some("claude"), Some(builtin)).is_err(),
                "{builtin}"
            );
        }
    }
}
