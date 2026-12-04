//! The daemon's own log file (§8) — a port of `daemon-control/log-sink.ts`.
//!
//! A detached daemon has no inheritable stdio — D5 forbids piping to the parent, because the parent
//! may die at any moment — so the daemon opens its own log instead. Writes are synchronous by
//! design: a record queued behind an async runtime is a record lost exactly when it matters most.
//!
//! # What is ported, and the one half that is not
//!
//! Ported: the `<ISO8601> <LEVEL> <scope> <message>` line format, the indent-continuation rule that
//! keeps a multi-line record unambiguous to `--follow`, 5 MiB × 5 generations of rotation, the
//! start banner with the loopback token stripped, and `tail()` for the §8.4 failure report.
//!
//! **Not ported: `patchConsole()`.** The TypeScript replaces the five `console` methods so that
//! everything the daemon already emits — relay-forwarder failures, key-rotation failures, the
//! orphan-reaping warnings — lands in the file. Rust has no such seam: the daemon crates print with
//! `eprintln!`/`println!` directly, and capturing those would mean either redirecting the process's
//! own file descriptors (which would also swallow the foreground `cadre up` banner this file
//! deliberately still prints to the terminal) or moving every crate onto a logging facade. Both are
//! real changes to code outside this PR's scope, so the gap is stated rather than half-closed: a
//! Rust daemon's log file today carries **this file's own records** — the banner, the lifecycle
//! lines and the fatal report — and not the ambient warnings its crates write to stderr. That is a
//! smaller log than the TypeScript's, and `cadre daemon logs` says exactly as much as it holds.

use std::io::Write as _;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
    Fatal,
}

impl LogLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
            Self::Fatal => "FATAL",
        }
    }

    fn to_stderr(self) -> bool {
        matches!(self, Self::Warn | Self::Error | Self::Fatal)
    }
}

/// 5 MiB × 5 generations = a 25 MiB ceiling (§8.1).
pub const DEFAULT_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const DEFAULT_GENERATIONS: u32 = 5;
/// How much of the log a failure report carries (§8.4).
pub const ERROR_LOG_TAIL_LINES: usize = 20;

pub struct FileLogSink {
    path: PathBuf,
    file: Option<std::fs::File>,
    bytes: u64,
    max_bytes: u64,
    generations: u32,
    mirror_to_console: bool,
}

impl FileLogSink {
    /// Open (or create) the log under `state_dir`.
    ///
    /// # Errors
    ///
    /// The log directory could not be created, or the file could not be opened for append.
    pub fn open(state_dir: &Path) -> std::io::Result<Self> {
        Self::open_at(
            cadred::paths::log_path(state_dir),
            DEFAULT_MAX_BYTES,
            DEFAULT_GENERATIONS,
            true,
        )
    }

    /// # Errors
    ///
    /// As [`FileLogSink::open`].
    pub fn open_at(
        path: PathBuf,
        max_bytes: u64,
        generations: u32,
        mirror_to_console: bool,
    ) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        let file = open_append(&path)?;
        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            file: Some(file),
            bytes,
            max_bytes,
            generations,
            mirror_to_console,
        })
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `<ISO8601> <LEVEL> <scope> <message>`, one line per record, continuation lines indented so a
    /// tail or a `--follow` never splits a record ambiguously.
    pub fn write(&mut self, level: LogLevel, scope: &str, message: &str) {
        let stamp = cadre_daemon_support::timestamps::format_utc_millis(time::UtcDateTime::now());
        let mut lines = message.split('\n');
        let head = lines.next().unwrap_or("");
        let mut payload = format!("{stamp} {} {scope} {head}", level.as_str());
        for line in lines {
            payload.push('\n');
            payload.push_str("  ");
            payload.push_str(line.trim());
        }
        payload.push('\n');
        self.rotate_if_needed(payload.len() as u64);
        if let Some(file) = self.file.as_mut() {
            if file.write_all(payload.as_bytes()).is_ok() {
                self.bytes += payload.len() as u64;
            }
        }
        if !self.mirror_to_console {
            return;
        }
        if level.to_stderr() {
            eprint!("{payload}");
        } else {
            print!("{payload}");
        }
    }

    /// The `daemon.info` payload, minus the loopback token (§8.2).
    ///
    /// One line, because every record is one line: a pretty-printed object would be re-indented
    /// into invalid JSON by [`FileLogSink::write`]. The token is not in `daemon.info` at all in
    /// this port — the type has no such field — so the strip the TypeScript performs is structural
    /// here rather than a filter that can be forgotten.
    pub fn banner(&mut self, info: &cadre_protocol::generated::DaemonInfoResult) {
        let body = serde_json::to_string(info).unwrap_or_else(|_| "{}".to_string());
        self.write(LogLevel::Info, "cadred", &format!("=== start === {body}"));
    }

    /// The last `lines` records, for the §8.4 failure report.
    #[must_use]
    pub fn tail(&self, lines: usize) -> Vec<String> {
        let Ok(text) = std::fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        let all: Vec<String> = text
            .lines()
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect();
        all[all.len().saturating_sub(lines)..].to_vec()
    }

    fn rotate_if_needed(&mut self, pending: u64) {
        if self.bytes == 0 || self.bytes + pending <= self.max_bytes {
            return;
        }
        // Dropped rather than closed explicitly: on Windows the rename below fails while the handle
        // is open, which would silently turn rotation into unbounded growth.
        self.file = None;
        let generation_path = |n: u32| {
            self.path.with_file_name(format!(
                "{}.{n}",
                self.path.file_name().unwrap_or_default().to_string_lossy()
            ))
        };
        let _ = std::fs::remove_file(generation_path(self.generations));
        for generation in (0..self.generations).rev() {
            let from = if generation == 0 {
                self.path.clone()
            } else {
                generation_path(generation)
            };
            if from.exists() {
                let _ = std::fs::rename(&from, generation_path(generation + 1));
            }
        }
        self.file = open_append(&self.path).ok();
        self.bytes = 0;
    }
}

fn open_append(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadre-cli-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn sink(dir: &Path, max_bytes: u64) -> FileLogSink {
        FileLogSink::open_at(dir.join("daemon.log"), max_bytes, 3, false).expect("open")
    }

    #[test]
    fn a_record_is_one_line_beginning_with_a_timestamp_a_level_and_a_scope() {
        let dir = temp_dir("format");
        let mut sink = sink(&dir, DEFAULT_MAX_BYTES);
        sink.write(LogLevel::Info, "cadred", "listening");
        let text = std::fs::read_to_string(sink.path()).expect("read");
        assert_eq!(text.lines().count(), 1, "{text}");
        let line = text.lines().next().expect("a line");
        let mut fields = line.splitn(4, ' ');
        let stamp = fields.next().expect("stamp");
        assert_eq!(stamp.len(), 24, "{line}");
        assert!(stamp.ends_with('Z'), "{line}");
        assert!(
            cadre_daemon_support::timestamps::parse_rfc3339(stamp).is_some(),
            "{line}"
        );
        assert_eq!(fields.next(), Some("INFO"));
        assert_eq!(fields.next(), Some("cadred"));
        assert_eq!(fields.next(), Some("listening"));
    }

    #[test]
    fn a_multi_line_record_indents_its_continuations_so_a_tail_cannot_split_it_ambiguously() {
        // §8.2's rule, and the reason it exists: `--follow` emits whole lines, so a stack frame at
        // column zero would read as a separate record with no timestamp.
        let dir = temp_dir("multiline");
        let mut sink = sink(&dir, DEFAULT_MAX_BYTES);
        sink.write(LogLevel::Fatal, "daemon", "boom\n    at one\n    at two");
        let text = std::fs::read_to_string(sink.path()).expect("read");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("FATAL daemon boom"), "{text}");
        assert_eq!(lines[1], "  at one");
        assert_eq!(lines[2], "  at two");
    }

    #[test]
    fn the_log_rotates_at_its_ceiling_and_keeps_a_bounded_number_of_generations() {
        let dir = temp_dir("rotate");
        let mut sink = sink(&dir, 200);
        for i in 0..40 {
            sink.write(
                LogLevel::Info,
                "cadred",
                &format!("record {i} padded out to force rotation"),
            );
        }
        drop(sink);
        let generations: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            generations.contains(&"daemon.log".to_string()),
            "{generations:?}"
        );
        assert!(
            generations.contains(&"daemon.log.1".to_string()),
            "{generations:?}"
        );
        // 3 generations means nothing beyond `.3` survives — the whole point of a ceiling.
        assert!(
            !generations.contains(&"daemon.log.4".to_string()),
            "{generations:?}"
        );
        assert!(generations.len() <= 4, "{generations:?}");
    }

    #[test]
    fn the_tail_is_the_last_records_and_an_absent_file_is_empty_rather_than_an_error() {
        let dir = temp_dir("tail");
        let mut sink = sink(&dir, DEFAULT_MAX_BYTES);
        for i in 0..5 {
            sink.write(LogLevel::Info, "cadred", &format!("line {i}"));
        }
        let tail = sink.tail(2);
        assert_eq!(tail.len(), 2);
        assert!(tail[1].ends_with("line 4"), "{tail:?}");
        let empty =
            FileLogSink::open_at(dir.join("never-written.log"), DEFAULT_MAX_BYTES, 3, false)
                .expect("open");
        assert!(empty.tail(20).is_empty());
    }
}
