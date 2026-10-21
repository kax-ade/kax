//! The closed set of daemon start/stop failures, their exit codes and their hint copy — a port of
//! `packages/cli/src/daemon-control/errors.ts` (§7.9, §8.4).
//!
//! **The strings are a contract, not copy.** `packages/client/src/daemon/status.ts` parses this
//! CLI's `--json` stderr and renders `kind` (`DaemonControls.tsx` special-cases `port-in-use`), and
//! `daemon.error.json` written by one build is read by another. So the wire spellings are the
//! TypeScript's, kebab-case and all, and the exit codes are §7.9's table rather than a fresh one.
//!
//! # Two kinds are unreachable here, and are kept anyway
//!
//! `node-missing` and `node-too-old` classify a failure to locate a **Node interpreter to spawn the
//! engine with**, which a static binary does not have — `crates/cadred/src/lib.rs` records that
//! `runtime.json` and the whole of `daemon-control/engine.ts` are replaced rather than translated.
//! They stay in the enum because the desktop app's failure rendering and every `daemon.error.json`
//! already on disk were written against the full set: dropping a variant would turn an old report
//! into an unparseable one, which is the one thing a diagnostic file must not become.

use std::fmt;

/// §7.9: `0` ok · `1` other · `2` usage · `3` already-running · `4` port-in-use ·
/// `5` runtime-unsupported (`node-missing`/`node-too-old`) · `9` state-dir-locked.
pub const EXIT_OK: u8 = 0;
pub const EXIT_OTHER: u8 = 1;
pub const EXIT_USAGE: u8 = 2;
pub const EXIT_ALREADY_RUNNING: u8 = 3;
pub const EXIT_PORT_IN_USE: u8 = 4;
pub const EXIT_RUNTIME_UNSUPPORTED: u8 = 5;
pub const EXIT_STATE_DIR_LOCKED: u8 = 9;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum DaemonErrorKind {
    #[serde(rename = "node-missing")]
    NodeMissing,
    #[serde(rename = "node-too-old")]
    NodeTooOld,
    #[serde(rename = "port-in-use")]
    PortInUse,
    #[serde(rename = "already-running")]
    AlreadyRunning,
    #[serde(rename = "state-dir-locked")]
    StateDirLocked,
    #[serde(rename = "engine-missing")]
    EngineMissing,
    #[serde(rename = "config-unreadable")]
    ConfigUnreadable,
    #[serde(rename = "crash-on-start")]
    CrashOnStart,
    #[serde(rename = "version-skew")]
    VersionSkew,
    /// A CADRE daemon holds the port but does not answer `daemon.info` (#1368): wedged, not a
    /// stranger. Unlike [`Self::PortInUse`] this one is ours to stop, and `daemon stop`/`restart`
    /// do.
    #[serde(rename = "unresponsive")]
    Unresponsive,
}

impl DaemonErrorKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NodeMissing => "node-missing",
            Self::NodeTooOld => "node-too-old",
            Self::PortInUse => "port-in-use",
            Self::AlreadyRunning => "already-running",
            Self::StateDirLocked => "state-dir-locked",
            Self::EngineMissing => "engine-missing",
            Self::ConfigUnreadable => "config-unreadable",
            Self::CrashOnStart => "crash-on-start",
            Self::VersionSkew => "version-skew",
            Self::Unresponsive => "unresponsive",
        }
    }

    #[must_use]
    pub fn exit_code(self) -> u8 {
        match self {
            Self::NodeMissing | Self::NodeTooOld => EXIT_RUNTIME_UNSUPPORTED,
            // The port is held either way; a script that branches on 4 still reads it right.
            Self::PortInUse | Self::Unresponsive => EXIT_PORT_IN_USE,
            Self::AlreadyRunning => EXIT_ALREADY_RUNNING,
            Self::StateDirLocked => EXIT_STATE_DIR_LOCKED,
            Self::EngineMissing
            | Self::ConfigUnreadable
            | Self::CrashOnStart
            | Self::VersionSkew => EXIT_OTHER,
        }
    }

    #[must_use]
    pub fn hint(self) -> &'static str {
        match self {
            Self::NodeMissing => {
                "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable."
            }
            Self::NodeTooOld => {
                "Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable."
            }
            Self::PortInUse => {
                "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it."
            }
            Self::AlreadyRunning => {
                "Connect to the running daemon, or stop it with `cadre daemon stop`."
            }
            Self::StateDirLocked => "Stop it first (`cadre daemon stop`), or connect to it.",
            Self::EngineMissing => "Reinstall CADRE.",
            Self::ConfigUnreadable => {
                "Fix or remove the offending file, then start the daemon again."
            }
            Self::CrashOnStart => {
                "Check the daemon log for the failure that follows the last start banner."
            }
            Self::VersionSkew => "Restart the daemon so its protocol version matches the app's.",
            Self::Unresponsive => {
                "Restart it (`cadre daemon restart`, or Restart engine in the app). The sessions it \
                 is running will be interrupted."
            }
        }
    }
}

impl fmt::Display for DaemonErrorKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Who holds a port that is not a CADRE daemon (§7.7). Copy for the user, never a decision input.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PortConflict {
    pub pid: i64,
    #[serde(rename = "processName")]
    pub process_name: String,
    pub port: u16,
}

/// Failures of the *control verbs* rather than of a start.
///
/// Deliberately **outside** [`DaemonErrorKind`]: that enum is the closed set §10.1 hands to the
/// client for rendering a daemon's *state*, and "you may not stop this one" is not a state a daemon
/// can be in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DaemonControlErrorKind {
    NotStoppable,
    NotRunning,
}

impl DaemonControlErrorKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotStoppable => "not-stoppable",
            Self::NotRunning => "not-running",
        }
    }
}

/// One shape for the `{ "error": { kind, message, hint } }` contract every verb owes (§7.9).
///
/// The TypeScript reaches this shape through `describeFailure` over three exception classes plus a
/// duck-typed fourth. Rust has one enum instead, which removes the duck-typing branch
/// (`isClassifiedDaemonError`) entirely: there is no way to construct a failure here that carries a
/// `kind` and is not one of these.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub kind: String,
    pub message: String,
    pub hint: String,
    pub exit_code: u8,
    pub conflict: Option<PortConflict>,
    pub log_tail: Option<Vec<String>>,
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Failure {}

impl Failure {
    #[must_use]
    pub fn start(kind: DaemonErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind: kind.as_str().to_string(),
            message: message.into(),
            hint: kind.hint().to_string(),
            exit_code: kind.exit_code(),
            conflict: None,
            log_tail: None,
        }
    }

    #[must_use]
    pub fn control(
        kind: DaemonControlErrorKind,
        message: impl Into<String>,
        hint: impl Into<String>,
    ) -> Self {
        Self {
            kind: kind.as_str().to_string(),
            message: message.into(),
            hint: hint.into(),
            exit_code: EXIT_OTHER,
            conflict: None,
            log_tail: None,
        }
    }

    /// Anything with no classification at all — the `unknown` arm of `describeFailure`.
    #[must_use]
    pub fn unknown(message: impl Into<String>) -> Self {
        Self {
            kind: "unknown".to_string(),
            message: message.into(),
            hint: String::new(),
            exit_code: EXIT_OTHER,
            conflict: None,
            log_tail: None,
        }
    }

    #[must_use]
    pub fn with_conflict(mut self, conflict: Option<PortConflict>) -> Self {
        self.conflict = conflict;
        self
    }

    #[must_use]
    pub fn with_log_tail(mut self, log_tail: Vec<String>) -> Self {
        self.log_tail = Some(log_tail);
        self
    }

    /// The `--json` payload (§7.9, §10.1): the structured escapes stay out of the message so no
    /// caller ever has to parse one.
    #[must_use]
    pub fn to_json(&self) -> serde_json::Value {
        let mut error = serde_json::Map::new();
        error.insert("kind".into(), serde_json::Value::String(self.kind.clone()));
        error.insert(
            "message".into(),
            serde_json::Value::String(self.message.clone()),
        );
        error.insert("hint".into(), serde_json::Value::String(self.hint.clone()));
        if let Some(conflict) = &self.conflict {
            error.insert(
                "conflict".into(),
                serde_json::to_value(conflict).unwrap_or_default(),
            );
        }
        if let Some(tail) = &self.log_tail {
            error.insert(
                "logTail".into(),
                serde_json::to_value(tail).unwrap_or_default(),
            );
        }
        serde_json::json!({ "error": serde_json::Value::Object(error) })
    }
}

/// Map a `cadred::daemon::StartError` onto the closed enum — `classifyStartFailure`'s job.
///
/// The TypeScript sniffs `err.code === "EADDRINUSE"` off an arbitrary exception. Here the two
/// classified cases are variants, so the mapping is total: a held lock is `state-dir-locked`
/// (`DaemonLockHeldError` carries that kind in the TypeScript), a bind that failed with
/// `AddrInUse` is `port-in-use`, and everything else is `crash-on-start` — the same default.
#[must_use]
pub fn classify_start_failure(err: &cadred::daemon::StartError) -> Failure {
    let message = err.to_string();
    match err {
        cadred::daemon::StartError::Lock(_) => {
            Failure::start(DaemonErrorKind::StateDirLocked, message)
        }
        cadred::daemon::StartError::Bind(cadre_transport::ServerError::Bind { source, .. })
            if source.kind() == std::io::ErrorKind::AddrInUse =>
        {
            Failure::start(DaemonErrorKind::PortInUse, message)
        }
        _ => Failure::start(DaemonErrorKind::CrashOnStart, message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_engine_missing_hint_speaks_to_end_users() {
        // #750: an end user has no development checkout, so a `cargo` instruction is noise.
        let hint = DaemonErrorKind::EngineMissing.hint();
        assert_eq!(hint, "Reinstall CADRE.");
        assert!(!hint.contains("cargo"), "{hint}");
    }

    #[test]
    fn the_exit_codes_are_the_documented_table() {
        // §7.9's table, asserted rather than described: a GUI and a shell script both branch on
        // these, and the two that share a code (`node-missing`/`node-too-old`) share it on purpose.
        assert_eq!(DaemonErrorKind::AlreadyRunning.exit_code(), 3);
        assert_eq!(DaemonErrorKind::PortInUse.exit_code(), 4);
        assert_eq!(DaemonErrorKind::NodeMissing.exit_code(), 5);
        assert_eq!(DaemonErrorKind::NodeTooOld.exit_code(), 5);
        assert_eq!(DaemonErrorKind::StateDirLocked.exit_code(), 9);
        assert_eq!(DaemonErrorKind::CrashOnStart.exit_code(), 1);
    }

    #[test]
    fn the_wire_spellings_are_the_typescripts_kebab_case() {
        let json = serde_json::to_string(&DaemonErrorKind::StateDirLocked).expect("serialize");
        assert_eq!(json, "\"state-dir-locked\"");
        assert_eq!(
            DaemonErrorKind::StateDirLocked.to_string(),
            "state-dir-locked"
        );
    }

    #[test]
    fn the_json_failure_shape_carries_the_structured_escapes_beside_the_message() {
        let failure = Failure::start(DaemonErrorKind::PortInUse, "port 7878 is in use")
            .with_conflict(Some(PortConflict {
                pid: 42,
                process_name: "node".into(),
                port: 7878,
            }))
            .with_log_tail(vec!["a".into()]);
        let json = failure.to_json();
        assert_eq!(json["error"]["kind"], "port-in-use");
        assert_eq!(json["error"]["conflict"]["pid"], 42);
        assert_eq!(json["error"]["conflict"]["processName"], "node");
        assert_eq!(json["error"]["logTail"][0], "a");
        // Absent rather than null when there is nothing to report, as the TypeScript spreads.
        let plain = Failure::start(DaemonErrorKind::CrashOnStart, "boom").to_json();
        assert!(plain["error"].get("conflict").is_none());
        assert!(plain["error"].get("logTail").is_none());
    }

    #[test]
    fn a_bind_failure_that_is_not_addr_in_use_is_not_reported_as_port_in_use() {
        // The whole point of classifying rather than string-matching: `EACCES` on a privileged
        // port is a bind failure that "change the port or stop what holds it" does not describe.
        let denied = cadred::daemon::StartError::Bind(cadre_transport::ServerError::Bind {
            port: 80,
            source: std::io::Error::from(std::io::ErrorKind::PermissionDenied),
        });
        assert_eq!(classify_start_failure(&denied).kind, "crash-on-start");
        let taken = cadred::daemon::StartError::Bind(cadre_transport::ServerError::Bind {
            port: 7878,
            source: std::io::Error::from(std::io::ErrorKind::AddrInUse),
        });
        assert_eq!(classify_start_failure(&taken).kind, "port-in-use");
        assert_eq!(classify_start_failure(&taken).exit_code, 4);
    }
}
