//! Read-only app-index readers for Codex Desktop and Claude Desktop session titles (#998 §4).
//!
//! Both desktop apps maintain their own session title indexes beside the vendor transcripts:
//!
//! * **Codex Desktop**:
//!   - `~/.codex/session_index.jsonl` — append-only JSONL (`{"id","thread_name","updated_at"}`),
//!     last valid line per thread id wins.
//!   - `~/.codex/state_5.sqlite` — `threads.name` column (WAL mode, opened strictly read-only).
//! * **Claude Desktop**:
//!   - `%APPDATA%\Claude\claude-code-sessions\<accountId>\<orgId>\local_<uuid>.json` (Windows),
//!     `~/Library/Application Support/Claude/claude-code-sessions/...` (macOS), or
//!     `~/.config/Claude/claude-code-sessions/...` (Linux).
//!   - Keyed by `cliSessionId` (the transcript stem — *not* `sessionId`, which is the app's own
//!     `local_...` id). Prefers `titleSource: "user"` over `"auto"`. Entries carrying
//!     `transcriptUnavailable: true` mark sessions the app deleted so CADRE does not surface them
//!     as live.
//!
//! Absence or unreadability of any index file is always silent.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::{Connection, OpenFlags};

/// Maximum rows loaded from Codex's `state_5.sqlite` `threads` table.
const MAX_CODEX_SQLITE_ROWS: usize = 50_000;
/// Maximum `local_*.json` files walked under Claude Desktop's `claude-code-sessions` directory.
const MAX_CLAUDE_DESKTOP_FILES: usize = 10_000;
/// Maximum byte length of one Claude Desktop `local_*.json` file.
const MAX_CLAUDE_DESKTOP_FILE_BYTES: u64 = 1024 * 1024;
/// Maximum directory depth walked beneath `claude-code-sessions` (`<accountId>/<orgId>/local_*.json`).
const MAX_CLAUDE_DESKTOP_DEPTH: usize = 3;

/// File stamp covering both a SQLite database file and its optional `-wal` sidecar.
pub type SqliteWalStamp = (Option<(SystemTime, u64)>, Option<(SystemTime, u64)>);

/// One title record from either Codex index source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexTitleRecord {
    pub title: String,
    pub updated_at_ms: Option<i64>,
}

/// Snapshot produced from Claude Desktop's `claude-code-sessions` directory.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClaudeDesktopSnapshot {
    /// Preferred app titles keyed by `cliSessionId` (transcript stem).
    pub titles: HashMap<String, String>,
    /// `cliSessionId`s whose Claude Desktop index entry has `transcriptUnavailable: true` (and no
    /// live entry for the same `cliSessionId`).
    pub unavailable: HashSet<String>,
}

/// Incremental per-file cache for Claude Desktop `local_*.json` index files.
#[derive(Debug, Default)]
pub struct ClaudeDesktopIndexCache {
    files: HashMap<PathBuf, ((SystemTime, u64), Option<ParsedClaudeEntry>)>,
}

impl ClaudeDesktopIndexCache {
    /// Drop cached file entries so the next read re-parses every file even if `(mtime, len)` did
    /// not move (e.g. a same-size rename inside the same filesystem timestamp tick).
    pub fn clear(&mut self) {
        self.files.clear();
    }
}

#[derive(Clone, Debug)]
struct ParsedClaudeEntry {
    cli_session_id: String,
    title: Option<String>,
    is_user_title: bool,
    transcript_unavailable: bool,
    activity_ms: i64,
}

fn normalize_app_title(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    for word in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    (!out.is_empty()).then_some(out)
}

fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn wal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

/// Current `(db, wal)` stamp for a SQLite file, or `None` when the main file is absent.
#[must_use]
pub fn sqlite_wal_stamp(db_path: &Path) -> Option<SqliteWalStamp> {
    let main = file_stamp(db_path)?;
    Some((Some(main), file_stamp(&wal_path(db_path))))
}

fn parse_iso_ms(raw: Option<&str>) -> Option<i64> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let dt =
        time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339).ok()?;
    let ms = dt.unix_timestamp_nanos() / 1_000_000;
    i64::try_from(ms).ok()
}

/// Parse `~/.codex/session_index.jsonl` into per-thread title records (last valid line wins).
#[must_use]
pub fn parse_codex_session_index(text: &str) -> HashMap<String, CodexTitleRecord> {
    #[derive(serde::Deserialize)]
    struct Entry {
        id: String,
        thread_name: String,
        #[serde(default)]
        updated_at: Option<String>,
    }
    let mut out = HashMap::new();
    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<Entry>(line.trim_start_matches('\u{feff}')) else {
            continue;
        };
        let id = entry.id.trim();
        let Some(title) = normalize_app_title(&entry.thread_name) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        out.insert(
            id.to_owned(),
            CodexTitleRecord {
                title,
                updated_at_ms: parse_iso_ms(entry.updated_at.as_deref()),
            },
        );
    }
    out
}

/// Read named threads from Codex Desktop's `state_5.sqlite` (`threads.name`) strictly read-only.
///
/// Returns `None` silently if the file is absent, unreadable, or lacks a `threads.name` column.
#[must_use]
pub fn read_codex_state_titles(db_path: &Path) -> Option<HashMap<String, CodexTitleRecord>> {
    let main_meta = std::fs::metadata(db_path).ok()?;
    if !main_meta.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(200));

    let limit = MAX_CODEX_SQLITE_ROWS as i64;
    let queries = [
        (
            "SELECT SUBSTR(COALESCE(id, ''), 1, 256), \
                    SUBSTR(COALESCE(name, ''), 1, 1024), \
                    COALESCE(NULLIF(updated_at_ms, 0), updated_at * 1000, 0) \
             FROM threads \
             WHERE name IS NOT NULL AND TRIM(name) != '' \
             LIMIT ?1",
            true,
        ),
        (
            "SELECT SUBSTR(COALESCE(id, ''), 1, 256), \
                    SUBSTR(COALESCE(name, ''), 1, 1024), \
                    COALESCE(updated_at * 1000, 0) \
             FROM threads \
             WHERE name IS NOT NULL AND TRIM(name) != '' \
             LIMIT ?1",
            true,
        ),
        (
            "SELECT SUBSTR(COALESCE(id, ''), 1, 256), \
                    SUBSTR(COALESCE(name, ''), 1, 1024) \
             FROM threads \
             WHERE name IS NOT NULL AND TRIM(name) != '' \
             LIMIT ?1",
            false,
        ),
    ];

    for (sql, has_ts) in queries {
        let Ok(mut stmt) = conn.prepare(sql) else {
            continue;
        };
        let mut out = HashMap::new();
        if has_ts {
            let Ok(rows) = stmt.query_map([limit], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let ts: i64 = row.get(2)?;
                Ok((id, name, ts))
            }) else {
                continue;
            };
            for (id, name, ts) in rows.flatten().take(MAX_CODEX_SQLITE_ROWS) {
                let id = id.trim();
                let Some(title) = normalize_app_title(&name) else {
                    continue;
                };
                if !id.is_empty() {
                    out.insert(
                        id.to_owned(),
                        CodexTitleRecord {
                            title,
                            updated_at_ms: (ts > 0).then_some(ts),
                        },
                    );
                }
            }
        } else {
            let Ok(rows) = stmt.query_map([limit], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                Ok((id, name))
            }) else {
                continue;
            };
            for (id, name) in rows.flatten().take(MAX_CODEX_SQLITE_ROWS) {
                let id = id.trim();
                let Some(title) = normalize_app_title(&name) else {
                    continue;
                };
                if !id.is_empty() {
                    out.insert(
                        id.to_owned(),
                        CodexTitleRecord {
                            title,
                            updated_at_ms: None,
                        },
                    );
                }
            }
        }
        return Some(out);
    }
    None
}

/// Merge titles from Codex `state_5.sqlite` and `session_index.jsonl`.
///
/// When both sources name the same thread and both carry timestamps, the newer timestamp wins;
/// otherwise `session_index.jsonl` takes precedence.
#[must_use]
pub fn merge_codex_titles(
    sqlite_rows: Option<&HashMap<String, CodexTitleRecord>>,
    jsonl_rows: Option<&HashMap<String, CodexTitleRecord>>,
) -> HashMap<String, String> {
    let mut merged: HashMap<String, CodexTitleRecord> = HashMap::new();
    if let Some(rows) = sqlite_rows {
        for (id, rec) in rows {
            merged.insert(id.clone(), rec.clone());
        }
    }
    if let Some(rows) = jsonl_rows {
        for (id, rec) in rows {
            let replace = match merged.get(id) {
                None => true,
                Some(existing) => match (rec.updated_at_ms, existing.updated_at_ms) {
                    (Some(jsonl_ts), Some(sqlite_ts)) => jsonl_ts >= sqlite_ts,
                    _ => true,
                },
            };
            if replace {
                merged.insert(id.clone(), rec.clone());
            }
        }
    }
    merged
        .into_iter()
        .map(|(id, rec)| (id, rec.title))
        .collect()
}

/// Default location of Claude Desktop's `claude-code-sessions` index directory on this OS.
#[must_use]
pub fn default_claude_desktop_sessions_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA")
            .filter(|v| !v.is_empty())
            .map(|appdata| {
                PathBuf::from(appdata)
                    .join("Claude")
                    .join("claude-code-sessions")
            })
    }
    #[cfg(target_os = "macos")]
    {
        Some(
            crate::home::home_dir()
                .join("Library")
                .join("Application Support")
                .join("Claude")
                .join("claude-code-sessions"),
        )
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| crate::home::home_dir().join(".config"));
        Some(base.join("Claude").join("claude-code-sessions"))
    }
}

/// Whether `path` looks like a Claude Desktop session index file (`local_*.json`).
#[must_use]
pub fn is_claude_desktop_session_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("local_") && name.ends_with(".json"))
}

/// Whether `path` is one of Codex Desktop's title index files.
#[must_use]
pub fn is_codex_title_index_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            matches!(
                name,
                "session_index.jsonl" | "state_5.sqlite" | "state_5.sqlite-wal"
            )
        })
}

fn parse_claude_desktop_file(path: &Path) -> Option<ParsedClaudeEntry> {
    #[derive(serde::Deserialize)]
    struct Raw {
        #[serde(rename = "cliSessionId", default)]
        cli_session_id: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "titleSource", default)]
        title_source: Option<String>,
        #[serde(rename = "transcriptUnavailable", default)]
        transcript_unavailable: Option<bool>,
        #[serde(rename = "lastActivityAt", default)]
        last_activity_at: Option<i64>,
        #[serde(rename = "createdAt", default)]
        created_at: Option<i64>,
    }

    let bytes = std::fs::read(path).ok()?;
    if bytes.len() as u64 > MAX_CLAUDE_DESKTOP_FILE_BYTES {
        return None;
    }
    let raw: Raw = serde_json::from_slice(&bytes).ok()?;
    let cli_session_id = raw.cli_session_id?.trim().to_owned();
    if cli_session_id.is_empty() {
        return None;
    }
    let title = raw.title.as_deref().and_then(normalize_app_title);
    let is_user_title = raw
        .title_source
        .as_deref()
        .is_some_and(|src| src.eq_ignore_ascii_case("user"));
    let transcript_unavailable = raw.transcript_unavailable == Some(true);
    let activity_ms = raw.last_activity_at.or(raw.created_at).unwrap_or(0);
    Some(ParsedClaudeEntry {
        cli_session_id,
        title,
        is_user_title,
        transcript_unavailable,
        activity_ms,
    })
}

fn collect_claude_desktop_files(
    dir: &Path,
    depth: usize,
    out: &mut Vec<(PathBuf, (SystemTime, u64))>,
) {
    if depth > MAX_CLAUDE_DESKTOP_DEPTH || out.len() >= MAX_CLAUDE_DESKTOP_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_CLAUDE_DESKTOP_FILES {
            break;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            collect_claude_desktop_files(&path, depth + 1, out);
        } else if ft.is_file() && is_claude_desktop_session_file(&path) {
            if let Ok(meta) = entry.metadata() {
                if meta.len() <= MAX_CLAUDE_DESKTOP_FILE_BYTES {
                    if let Ok(modified) = meta.modified() {
                        out.push((path, (modified, meta.len())));
                    }
                }
            }
        }
    }
}

/// Read Claude Desktop's `claude-code-sessions` directory using an incremental per-file cache.
///
/// Returns `None` silently when `root` does not exist or is not a directory.
#[must_use]
pub fn read_claude_desktop_index(
    root: &Path,
    cache: &mut ClaudeDesktopIndexCache,
) -> Option<ClaudeDesktopSnapshot> {
    if !root.is_dir() {
        cache.files.clear();
        return None;
    }
    let mut found = Vec::new();
    collect_claude_desktop_files(root, 0, &mut found);

    let mut seen_paths = HashSet::with_capacity(found.len());
    for (path, stamp) in found {
        seen_paths.insert(path.clone());
        let needs_read = cache
            .files
            .get(&path)
            .is_none_or(|(cached_stamp, _)| *cached_stamp != stamp);
        if needs_read {
            let parsed = parse_claude_desktop_file(&path);
            cache.files.insert(path, (stamp, parsed));
        }
    }
    cache.files.retain(|path, _| seen_paths.contains(path));

    // Aggregate per `cliSessionId`: live entries beat `transcriptUnavailable` entries,
    // `titleSource: "user"` beats `"auto"`, and newer `activity_ms` breaks ties.
    let mut best_live: HashMap<&str, (bool, i64, Option<&str>)> = HashMap::new();
    let mut saw_unavailable: HashSet<&str> = HashSet::new();
    for (_, parsed) in cache.files.values() {
        let Some(entry) = parsed.as_ref() else {
            continue;
        };
        if entry.transcript_unavailable {
            saw_unavailable.insert(entry.cli_session_id.as_str());
            continue;
        }
        let candidate = (
            entry.is_user_title,
            entry.activity_ms,
            entry.title.as_deref(),
        );
        match best_live.get(entry.cli_session_id.as_str()) {
            None => {
                best_live.insert(entry.cli_session_id.as_str(), candidate);
            }
            Some(&(prev_user, prev_ms, prev_title)) => {
                let candidate_has_title = candidate.2.is_some();
                let prev_has_title = prev_title.is_some();
                let rank_new = (candidate_has_title, candidate.0, candidate.1);
                let rank_old = (prev_has_title, prev_user, prev_ms);
                if rank_new > rank_old {
                    best_live.insert(entry.cli_session_id.as_str(), candidate);
                }
            }
        }
    }

    let mut snapshot = ClaudeDesktopSnapshot::default();
    for (id, (_, _, title)) in &best_live {
        if let Some(title) = title {
            snapshot
                .titles
                .insert((*id).to_owned(), (*title).to_owned());
        }
    }
    for id in saw_unavailable {
        if !best_live.contains_key(id) {
            snapshot.unavailable.insert(id.to_owned());
        }
    }
    Some(snapshot)
}

/// Test helper for seeding a Codex `state_5.sqlite` `threads` table without requiring downstream
/// crates to depend directly on `rusqlite`.
#[doc(hidden)]
pub fn seed_codex_state_titles_for_test(
    db_path: &Path,
    rows: &[(&str, Option<&str>, i64)],
) -> Result<(), String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE IF NOT EXISTS threads (
             id TEXT PRIMARY KEY,
             name TEXT,
             updated_at INTEGER NOT NULL DEFAULT 0,
             updated_at_ms INTEGER NOT NULL DEFAULT 0
         );",
    )
    .map_err(|e| e.to_string())?;
    for &(id, name, updated_at_ms) in rows {
        conn.execute(
            "INSERT OR REPLACE INTO threads (id, name, updated_at, updated_at_ms) \
             VALUES (?1, ?2, ?3, ?4)",
            (id, name, updated_at_ms / 1000, updated_at_ms),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_session_index_uses_last_valid_record_and_parses_updated_at() {
        let parsed = parse_codex_session_index(concat!(
            "{\"id\":\"t1\",\"thread_name\":\"First\",\"updated_at\":\"2026-10-01T10:00:00Z\"}\n",
            "{\"id\":\"t2\",\"thread_name\":\"Second\"}\n",
            "{\"id\":\"t1\",\"thread_name\":\"Renamed\\nTitle\",\"updated_at\":\"2026-10-02T10:00:00Z\"}\n",
            "{\"id\":\"t1\",\"thread_name\":\"   \"}\n",
            "{\"id\":\"t1\",\"thread_name\":",
        ));
        assert_eq!(parsed["t1"].title, "Renamed Title");
        assert!(parsed["t1"].updated_at_ms.is_some());
        assert_eq!(parsed["t2"].title, "Second");
        assert_eq!(parsed["t2"].updated_at_ms, None);
    }

    #[test]
    fn codex_state_sqlite_reads_wal_threads_name_and_merges_with_jsonl() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("state_5.sqlite");
        let writer = Connection::open(&db_path).expect("open");
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE threads (
                     id TEXT PRIMARY KEY,
                     name TEXT,
                     updated_at INTEGER NOT NULL DEFAULT 0,
                     updated_at_ms INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .expect("schema");
        writer
            .execute(
                "INSERT INTO threads (id, name, updated_at, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                (
                    "t-sqlite-only",
                    "SQLite Thread Name",
                    1_700_000_000i64,
                    1_700_000_000_000i64,
                ),
            )
            .expect("insert 1");
        writer
            .execute(
                "INSERT INTO threads (id, name, updated_at, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                (
                    "t-both",
                    "Newer In SQLite",
                    1_800_000_000i64,
                    1_800_000_000_000i64,
                ),
            )
            .expect("insert 2");
        writer
            .execute(
                "INSERT INTO threads (id, name, updated_at, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                ("t-unnamed", "", 1_800_000_000i64, 1_800_000_000_000i64),
            )
            .expect("insert 3");

        let stamp_before = sqlite_wal_stamp(&db_path).expect("stamp before");
        let sqlite_titles = read_codex_state_titles(&db_path).expect("read sqlite");
        assert_eq!(sqlite_titles.len(), 2);
        assert_eq!(sqlite_titles["t-sqlite-only"].title, "SQLite Thread Name");
        assert!(!sqlite_titles.contains_key("t-unnamed"));

        // Uncheckpointed WAL update advances the stamp and becomes immediately visible.
        writer
            .execute(
                "INSERT INTO threads (id, name, updated_at, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                (
                    "t-wal",
                    "Fresh WAL Title",
                    1_800_000_100i64,
                    1_800_000_100_000i64,
                ),
            )
            .expect("insert wal");
        let stamp_after = sqlite_wal_stamp(&db_path).expect("stamp after");
        assert_ne!(stamp_before, stamp_after);
        let sqlite_titles = read_codex_state_titles(&db_path).expect("read sqlite 2");
        assert_eq!(sqlite_titles["t-wal"].title, "Fresh WAL Title");

        let jsonl = parse_codex_session_index(concat!(
            "{\"id\":\"t-both\",\"thread_name\":\"Older In JSONL\",\"updated_at\":\"2023-01-01T00:00:00Z\"}\n",
            "{\"id\":\"t-jsonl-only\",\"thread_name\":\"JSONL Only\",\"updated_at\":\"2026-10-01T00:00:00Z\"}\n",
        ));
        let merged = merge_codex_titles(Some(&sqlite_titles), Some(&jsonl));
        assert_eq!(merged["t-sqlite-only"], "SQLite Thread Name");
        assert_eq!(merged["t-wal"], "Fresh WAL Title");
        assert_eq!(merged["t-both"], "Newer In SQLite");
        assert_eq!(merged["t-jsonl-only"], "JSONL Only");
    }

    #[test]
    fn codex_state_sqlite_falls_back_to_updated_at_when_updated_at_ms_is_zero() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("state_5.sqlite");
        let writer = Connection::open(&db_path).expect("open");
        writer
            .execute_batch(
                "CREATE TABLE threads (
                     id TEXT PRIMARY KEY,
                     name TEXT,
                     updated_at INTEGER NOT NULL DEFAULT 0,
                     updated_at_ms INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .expect("schema");
        writer
            .execute(
                "INSERT INTO threads (id, name, updated_at, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                ("t-zero-ms", "Newer Seconds Only", 1_800_000_000i64, 0i64),
            )
            .expect("insert");
        let sqlite_titles = read_codex_state_titles(&db_path).expect("read");
        assert_eq!(
            sqlite_titles["t-zero-ms"].updated_at_ms,
            Some(1_800_000_000_000)
        );
        let jsonl = parse_codex_session_index(
            "{\"id\":\"t-zero-ms\",\"thread_name\":\"Older JSONL\",\"updated_at\":\"2023-01-01T00:00:00Z\"}\n",
        );
        let merged = merge_codex_titles(Some(&sqlite_titles), Some(&jsonl));
        assert_eq!(merged["t-zero-ms"], "Newer Seconds Only");
    }

    #[test]
    fn missing_or_corrupt_indexes_fail_silently() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing_db = dir.path().join("state_5.sqlite");
        assert!(read_codex_state_titles(&missing_db).is_none());
        assert!(!missing_db.exists());

        let corrupt_db = dir.path().join("corrupt.sqlite");
        std::fs::write(&corrupt_db, b"not a database").expect("write");
        assert!(read_codex_state_titles(&corrupt_db).is_none());

        let mut cache = ClaudeDesktopIndexCache::default();
        assert!(
            read_claude_desktop_index(&dir.path().join("missing-claude"), &mut cache).is_none()
        );
    }

    #[test]
    fn claude_desktop_index_keys_by_cli_session_id_prefers_user_title_and_flags_unavailable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let nested = dir.path().join("acct-1").join("org-1");
        std::fs::create_dir_all(&nested).expect("mkdir");

        // Auto title with newer activity timestamp
        std::fs::write(
            nested.join("local_1111.json"),
            r#"{
                "sessionId": "local_1111",
                "cliSessionId": "transcript-aaa",
                "title": "Auto title",
                "titleSource": "auto",
                "lastActivityAt": 2000
            }"#,
        )
        .expect("write 1");
        // User title for the same cliSessionId must beat auto even with older timestamp
        std::fs::write(
            nested.join("local_2222.json"),
            r#"{
                "sessionId": "local_2222",
                "cliSessionId": "transcript-aaa",
                "title": "User renamed title",
                "titleSource": "user",
                "lastActivityAt": 1000
            }"#,
        )
        .expect("write 2");
        // Deleted session leaves transcriptUnavailable: true
        std::fs::write(
            nested.join("local_3333.json"),
            r#"{
                "sessionId": "local_3333",
                "cliSessionId": "transcript-deleted",
                "title": "Deleted chat",
                "titleSource": "auto",
                "transcriptUnavailable": true,
                "lastActivityAt": 3000
            }"#,
        )
        .expect("write 3");
        // Non-matching filename and corrupt JSON are silently skipped
        std::fs::write(
            nested.join("other.json"),
            r#"{"cliSessionId":"ignored","title":"Nope"}"#,
        )
        .expect("write 4");
        std::fs::write(nested.join("local_corrupt.json"), b"{bad json").expect("write 5");

        let mut cache = ClaudeDesktopIndexCache::default();
        let snap = read_claude_desktop_index(dir.path(), &mut cache).expect("snapshot");
        assert_eq!(
            snap.titles.get("transcript-aaa").map(String::as_str),
            Some("User renamed title")
        );
        assert!(!snap.titles.contains_key("local_2222"));
        assert!(!snap.titles.contains_key("transcript-deleted"));
        assert!(!snap.titles.contains_key("ignored"));
        assert!(snap.unavailable.contains("transcript-deleted"));
        assert!(!snap.unavailable.contains("transcript-aaa"));
    }
}
