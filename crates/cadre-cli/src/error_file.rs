//! `<stateDir>/daemon.error.json` — a port of `daemon-control/error-file.ts` (§8.4).
//!
//! The **only** channel a detached daemon has back to whoever tried to start it. One-shot: written
//! when a start fails or the process dies fatally, deleted by the next successful start.
//!
//! Read by a *different build* than the one that wrote it (that is the point — the writer is dead),
//! so the field names are the TypeScript's and an unparseable record reads as absent rather than as
//! an error.
//!
//! # `kind` is a `String`, and that is the whole reason this header is long
//!
//! `DaemonErrorFileSchema` declares `kind: z.string().min(1)` — **not** the `DaemonErrorKind`
//! enum — and then *casts* the parse result to a type that claims it is one
//! (`error-file.ts:13,25,75`). The TypeScript type is a lie the compiler cannot catch, and a Rust
//! `enum` here would be strictly stricter than the original. Measured in
//! `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §1: `kind: "brand-new-kind"` parses,
//! keeps its spelling, and reaches the user in the `--json` payload with the daemon's real message
//! and hint; the exit code falls through `EXIT_CODE_FOR_KIND[kind] ?? 1` to **1**.
//!
//! That matters because of *who writes this file*: a daemon, which may be a **newer build than the
//! CLI reading it** — the single-binary port makes that less likely and not impossible, since a
//! daemon keeps running its old image until restarted. A closed enum would turn the one moment this
//! file exists for into `None`, and the caller would then replace the daemon's actual diagnosis with
//! a generic `crash-on-start` plus a log tail. This repository has already shipped that class of
//! defect once (`pathStyle`'s `.catch(undefined)` in #112).
//!
//! `#[serde(other)]` would not do: it satisfies "still parses" and loses the name, which is exactly
//! the half the TypeScript keeps.
//!
//! # The rest of the schema, field by field
//!
//! - `at` and `kind` are `min(1)`, so an empty string is a **rejection** — enforced below, since
//!   `serde` has no such notion.
//! - `message` and `hint` are plain `z.string()`: empty is fine.
//! - `logTail` is required and **not defaulted**. Measured: omitting it fails the parse, the read
//!   returns `null`, and the caller reports `crash-on-start` from the log instead. Adding
//!   `#[serde(default)]` here would be a silent behaviour change.
//! - `exitCode` is `z.number().int()`, unbounded, and measured to accept negatives. `i64` rather
//!   than `i32` so the JS integer range is not narrowed at the edges.
//! - Unknown keys are ignored, which is `serde`'s default and `zod`'s `.strip()`.

use std::path::{Path, PathBuf};

use cadre_daemon_support::timestamps::format_utc_millis;
use time::UtcDateTime;

use crate::errors::DaemonErrorKind;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DaemonErrorFile {
    pub at: String,
    #[serde(rename = "exitCode")]
    pub exit_code: i64,
    /// The failure's classification **as the writer spelled it**. Usually a [`DaemonErrorKind`];
    /// see [`DaemonErrorFile::known_kind`] for the cases that need one, and this module's header
    /// for why it is not typed as one.
    pub kind: String,
    pub message: String,
    pub hint: String,
    #[serde(rename = "logTail")]
    pub log_tail: Vec<String>,
}

impl DaemonErrorFile {
    /// The kind as a member of the closed set, when it is one.
    ///
    /// `None` is not an error: it is a report from a build that knows a classification this one
    /// does not, and the caller renders it by name.
    #[must_use]
    pub fn known_kind(&self) -> Option<DaemonErrorKind> {
        serde_json::from_value(serde_json::Value::String(self.kind.clone())).ok()
    }

    /// `EXIT_CODE_FOR_KIND[kind] ?? 1` — an unknown kind exits 1, as the TypeScript does.
    #[must_use]
    pub fn exit_code_for_kind(&self) -> u8 {
        self.known_kind()
            .map_or(crate::errors::EXIT_OTHER, DaemonErrorKind::exit_code)
    }
}

#[must_use]
pub fn error_path(state_dir: &Path) -> PathBuf {
    state_dir.join("daemon.error.json")
}

/// Write the report atomically.
///
/// # Errors
///
/// Propagates the write or rename failure. The caller is already reporting a failure, so this one
/// is logged rather than allowed to mask it — see `up`'s failure arm.
pub fn write_daemon_error_file(
    state_dir: &Path,
    kind: DaemonErrorKind,
    message: &str,
    hint: &str,
    log_tail: Vec<String>,
) -> std::io::Result<DaemonErrorFile> {
    let record = DaemonErrorFile {
        at: format_utc_millis(UtcDateTime::now()),
        exit_code: i64::from(kind.exit_code()),
        kind: kind.as_str().to_string(),
        message: message.to_string(),
        hint: hint.to_string(),
        log_tail,
    };
    cadred::paths::ensure_state_dir(state_dir)?;
    // Temp-write + rename: a reader must never see a half-written record.
    let temp = state_dir.join(format!(
        ".daemon.error.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(&record).expect("a struct of scalars")
    );
    if let Err(err) =
        write_private(&temp, &body).and_then(|()| std::fs::rename(&temp, error_path(state_dir)))
    {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    Ok(record)
}

fn write_private(path: &Path, body: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(body.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, body)
}

/// The last failure report, or `None` when there is none this build can read.
///
/// Every failure mode collapses to `None`, as `readDaemonErrorFile`'s `try/catch` does: absent
/// file, unreadable file, bad JSON, a missing required field. What is **not** a failure mode is an
/// unrecognised `kind` — see this module's header.
#[must_use]
pub fn read_daemon_error_file(state_dir: &Path) -> Option<DaemonErrorFile> {
    let raw = std::fs::read_to_string(error_path(state_dir)).ok()?;
    let record: DaemonErrorFile = serde_json::from_str(&raw).ok()?;
    // `zod`'s `.min(1)`, which `serde` has no spelling for. Both fields are identity: a report with
    // no kind and no timestamp cannot be attributed to an attempt, and the log-tail fallback the
    // caller drops to is the better answer.
    (!record.at.is_empty() && !record.kind.is_empty()).then_some(record)
}

/// Delete it. A report from an earlier failure must never be mistaken for this attempt's (§8.4).
pub fn clear_daemon_error_file(state_dir: &Path) {
    // Absent is the normal case.
    let _ = std::fs::remove_file(error_path(state_dir));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadre-cli-errfile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn a_report_round_trips_with_the_typescripts_field_names() {
        let dir = temp_dir("roundtrip");
        let written = write_daemon_error_file(
            &dir,
            DaemonErrorKind::CrashOnStart,
            "the engine started and then exited",
            DaemonErrorKind::CrashOnStart.hint(),
            vec!["last line".into()],
        )
        .expect("write");
        let raw = std::fs::read_to_string(error_path(&dir)).expect("read");
        // The names, not the struct: this file crosses a build boundary, so a rename here is a
        // report the *other* implementation silently stops being able to read.
        assert!(raw.contains("\"exitCode\""), "{raw}");
        assert!(raw.contains("\"logTail\""), "{raw}");
        assert!(raw.contains("\"kind\": \"crash-on-start\""), "{raw}");
        assert_eq!(written.at.len(), 24, "{}", written.at);
        assert!(written.at.ends_with('Z'), "{}", written.at);
        assert!(cadre_daemon_support::timestamps::parse_rfc3339(&written.at).is_some());
        assert_eq!(read_daemon_error_file(&dir), Some(written));
    }

    #[test]
    fn a_kind_this_build_has_never_heard_of_survives_with_its_own_name_and_its_own_diagnosis() {
        // The defect this asserts against: typing `kind` as the closed enum makes this record
        // unparseable, `read` returns `None`, and the caller replaces the daemon's real message
        // with a generic `crash-on-start`. Measured TypeScript behaviour is that it parses.
        let dir = temp_dir("unknown-kind");
        std::fs::write(
            error_path(&dir),
            r#"{"at":"2026-08-16T00:00:00.000Z","exitCode":7,"kind":"brand-new-kind","message":"the relay refused this machine","hint":"re-enrol it","logTail":["one"]}"#,
        )
        .expect("write");
        let report = read_daemon_error_file(&dir).expect("an unknown kind must still parse");
        assert_eq!(
            report.kind, "brand-new-kind",
            "the spelling has to round trip, not collapse"
        );
        assert_eq!(report.message, "the relay refused this machine");
        assert_eq!(report.hint, "re-enrol it");
        assert_eq!(report.log_tail, vec!["one".to_string()]);
        assert_eq!(report.known_kind(), None);
        // `EXIT_CODE_FOR_KIND[kind] ?? 1`, which is 1 — and specifically *not* the record's own
        // `exitCode`, which `diagnoseDeadChild` drops.
        assert_eq!(report.exit_code_for_kind(), 1);
        // …and a kind this build does know keeps its mapped code.
        assert_eq!(
            DaemonErrorFile {
                at: "t".into(),
                exit_code: 0,
                kind: "port-in-use".into(),
                message: String::new(),
                hint: String::new(),
                log_tail: vec![],
            }
            .exit_code_for_kind(),
            4
        );
    }

    #[test]
    fn an_absent_or_corrupt_report_reads_as_none_rather_than_failing() {
        let dir = temp_dir("corrupt");
        assert_eq!(read_daemon_error_file(&dir), None);
        std::fs::write(error_path(&dir), "{ not json").expect("write");
        assert_eq!(read_daemon_error_file(&dir), None);
        // A record missing a required field is the same answer: half a diagnosis is worse than
        // falling back to the log tail, which is what the caller does with `None`.
        std::fs::write(error_path(&dir), r#"{"at":"now","kind":"crash-on-start"}"#).expect("write");
        assert_eq!(read_daemon_error_file(&dir), None);
        // `logTail` is required and **not** defaulted — measured: omitting it fails the parse.
        std::fs::write(
            error_path(&dir),
            r#"{"at":"t","exitCode":1,"kind":"crash-on-start","message":"m","hint":"h"}"#,
        )
        .expect("write");
        assert_eq!(
            read_daemon_error_file(&dir),
            None,
            "logTail must not acquire a default"
        );
        // `zod`'s `min(1)` on the two identity fields.
        std::fs::write(
            error_path(&dir),
            r#"{"at":"t","exitCode":1,"kind":"","message":"m","hint":"h","logTail":[]}"#,
        )
        .expect("write");
        assert_eq!(read_daemon_error_file(&dir), None);
    }

    #[test]
    fn a_negative_or_large_exit_code_is_accepted_because_the_schema_is_an_unbounded_int() {
        // Measured: `exitCode: z.number().int()` accepts negatives and anything inside the JS
        // integer range. `i32` would have rejected the upper half of it.
        let dir = temp_dir("exitcode");
        std::fs::write(
            error_path(&dir),
            r#"{"at":"t","exitCode":-3,"kind":"crash-on-start","message":"m","hint":"h","logTail":[]}"#,
        )
        .expect("write");
        assert_eq!(read_daemon_error_file(&dir).expect("parse").exit_code, -3);
        std::fs::write(
            error_path(&dir),
            r#"{"at":"t","exitCode":4000000000,"kind":"crash-on-start","message":"m","hint":"h","logTail":[]}"#,
        )
        .expect("write");
        assert_eq!(
            read_daemon_error_file(&dir).expect("parse").exit_code,
            4_000_000_000
        );
        // A fractional one is refused by both implementations.
        std::fs::write(
            error_path(&dir),
            r#"{"at":"t","exitCode":1.5,"kind":"crash-on-start","message":"m","hint":"h","logTail":[]}"#,
        )
        .expect("write");
        assert_eq!(read_daemon_error_file(&dir), None);
    }

    #[test]
    fn clearing_is_idempotent_because_the_common_case_is_that_there_is_nothing_to_clear() {
        let dir = temp_dir("clear");
        clear_daemon_error_file(&dir);
        write_daemon_error_file(&dir, DaemonErrorKind::PortInUse, "m", "h", vec![]).expect("write");
        clear_daemon_error_file(&dir);
        clear_daemon_error_file(&dir);
        assert_eq!(read_daemon_error_file(&dir), None);
    }

    #[test]
    fn no_temp_file_is_left_behind_by_a_successful_write() {
        let dir = temp_dir("temps");
        write_daemon_error_file(&dir, DaemonErrorKind::CrashOnStart, "m", "h", vec![])
            .expect("write");
        let strays: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(strays.is_empty(), "{strays:?}");
    }
}
